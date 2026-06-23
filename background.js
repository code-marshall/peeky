// Peeky — background service worker.
// Holds the API key(s), talks to the chosen LLM provider, and streams the
// explanation back to the content script over a long-lived port. Keys never
// touch the page, so no website can read them.

const DEFAULTS = {
  provider: "anthropic", // anthropic | openai | gemini | custom

  // Per-provider keys + models, so switching providers doesn't lose settings.
  key_anthropic: "",
  key_openai: "",
  key_gemini: "",
  key_custom: "",
  model_anthropic: "claude-opus-4-8",
  model_openai: "gpt-4o-mini",
  model_gemini: "gemini-2.5-flash",
  model_custom: "",
  customBaseUrl: "", // OpenAI-compatible base URL, e.g. https://openrouter.ai/api/v1

  // "concept" = explain the idea; "define" = quick definition; "eli5" = explain simply
  style: "concept",
  maxTokens: 600,

  // trigger toggles, read by the content script
  enableSelectionBubble: true,
  enableHoldToExplain: true,
  holdKey: "Alt", // one of: Alt, Control, Meta, Shift
  holdMs: 600
};

// Seed defaults on first install so the options page and content script
// always read a complete config.
chrome.runtime.onInstalled.addListener(async () => {
  const stored = await chrome.storage.sync.get(DEFAULTS);
  await chrome.storage.sync.set({ ...DEFAULTS, ...stored });

  chrome.contextMenus.create({
    id: "peeky-explain",
    title: 'Explain "%s" with Peeky',
    contexts: ["selection"]
  });
});

// Right-click → "Explain … with Peeky"
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === "peeky-explain" && tab?.id) {
    chrome.tabs.sendMessage(tab.id, { type: "peeky-trigger" }).catch(() => {});
  }
});

// Keyboard command (Ctrl/Cmd+Shift+E by default) → tell the active tab to explain.
chrome.commands.onCommand.addListener((command) => {
  if (command !== "explain-selection") return;
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const tab = tabs[0];
    if (tab?.id) {
      chrome.tabs.sendMessage(tab.id, { type: "peeky-trigger" }).catch(() => {});
    }
  });
});

const STYLE_INSTRUCTIONS = {
  concept:
    "You explain concepts to a curious reader who is browsing and wants to understand what they're looking at. " +
    "Given a snippet of text (plus the page title and URL for context), explain the key concept the snippet refers to in 2–4 clear sentences. " +
    "Assume no prior expertise, avoid jargon unless you define it, and get straight to the point — no preamble, no 'this text is about'.",
  define:
    "You give crisp dictionary-style definitions. Given a snippet of text with page context, define the main term or phrase in 1–2 sentences, then optionally one sentence of why it matters. No preamble.",
  eli5:
    "You explain things as simply as possible, as if to a smart 12-year-old, using plain words and a short everyday analogy when it helps. Given a snippet of text with page context, explain the core idea in 2–4 sentences. No preamble."
};

function buildUserMessage({ text, title, url }) {
  const ctx = [];
  if (title) ctx.push(`Page title: ${title}`);
  if (url) ctx.push(`Page URL: ${url}`);
  const context = ctx.length ? `\n\nContext:\n${ctx.join("\n")}` : "";
  return `Explain the concept in this text:\n\n"""${text}"""${context}`;
}

// ---- Provider registry -------------------------------------------------
// Each provider supplies how to build the request and how to pull a text
// delta (or an error) out of a parsed SSE event. The streaming loop below
// is shared across all of them.

function openAICompatible(baseUrl) {
  return {
    doneSentinel: "[DONE]",
    buildRequest({ key, model, system, userMessage, maxTokens }) {
      return {
        url: baseUrl.replace(/\/+$/, "") + "/chat/completions",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${key}`
        },
        body: {
          model,
          max_tokens: maxTokens,
          stream: true,
          messages: [
            { role: "system", content: system },
            { role: "user", content: userMessage }
          ]
        }
      };
    },
    extractDelta: (evt) => evt.choices?.[0]?.delta?.content ?? null,
    extractError: (evt) => evt.error?.message ?? null
  };
}

const PROVIDERS = {
  anthropic: {
    buildRequest({ key, model, system, userMessage, maxTokens }) {
      return {
        url: "https://api.anthropic.com/v1/messages",
        headers: {
          "content-type": "application/json",
          "x-api-key": key,
          "anthropic-version": "2023-06-01",
          // Required to call the API directly from an extension origin.
          "anthropic-dangerous-direct-browser-access": "true"
        },
        body: {
          model,
          max_tokens: maxTokens,
          system,
          stream: true,
          messages: [{ role: "user", content: userMessage }]
        }
      };
    },
    extractDelta: (evt) =>
      evt.type === "content_block_delta" && evt.delta?.type === "text_delta"
        ? evt.delta.text
        : null,
    extractError: (evt) => {
      if (evt.type === "error") return evt.error?.message || "Stream error";
      if (evt.type === "message_delta" && evt.delta?.stop_reason === "refusal")
        return "The model declined to answer this one.";
      return null;
    }
  },

  openai: openAICompatible("https://api.openai.com/v1"),

  gemini: {
    buildRequest({ key, model, system, userMessage, maxTokens }) {
      return {
        url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
          model
        )}:streamGenerateContent?alt=sse`,
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": key
        },
        body: {
          systemInstruction: { parts: [{ text: system }] },
          contents: [{ role: "user", parts: [{ text: userMessage }] }],
          generationConfig: { maxOutputTokens: maxTokens }
        }
      };
    },
    extractDelta: (evt) => {
      const parts = evt.candidates?.[0]?.content?.parts;
      if (!parts) return null;
      const text = parts.map((p) => p.text || "").join("");
      return text || null;
    },
    extractError: (evt) => evt.error?.message ?? null
  }
};

function resolveProvider(cfg) {
  if (cfg.provider === "custom") {
    const base = (cfg.customBaseUrl || "").trim();
    return base ? openAICompatible(base) : null;
  }
  return PROVIDERS[cfg.provider] || PROVIDERS.anthropic;
}

// Stream a response, parsing the SSE body and forwarding text deltas.
async function streamExplanation(port, payload) {
  const cfg = await chrome.storage.sync.get(DEFAULTS);
  const providerId = cfg.provider;
  const key = (cfg[`key_${providerId}`] || "").trim();
  const model = (cfg[`model_${providerId}`] || "").trim();
  const provider = resolveProvider(cfg);

  if (providerId === "custom" && !cfg.customBaseUrl.trim()) {
    port.postMessage({
      type: "error",
      message: "Custom provider needs a base URL. Open Peeky → Settings."
    });
    return;
  }
  if (!key) {
    port.postMessage({
      type: "error",
      message: "No API key set for this provider. Click the Peeky icon → Settings."
    });
    return;
  }
  if (!model) {
    port.postMessage({ type: "error", message: "No model set. Open Peeky → Settings." });
    return;
  }

  const system = STYLE_INSTRUCTIONS[cfg.style] || STYLE_INSTRUCTIONS.concept;
  const { url, headers, body } = provider.buildRequest({
    key,
    model,
    system,
    userMessage: buildUserMessage(payload),
    maxTokens: cfg.maxTokens
  });

  const controller = new AbortController();
  // If the content script disconnects (bubble dismissed), abort the request.
  port.onDisconnect.addListener(() => controller.abort());

  let resp;
  try {
    resp = await fetch(url, {
      method: "POST",
      headers,
      signal: controller.signal,
      body: JSON.stringify(body)
    });
  } catch (err) {
    if (err.name !== "AbortError") {
      port.postMessage({ type: "error", message: `Network error: ${err.message}` });
    }
    return;
  }

  if (!resp.ok || !resp.body) {
    let detail = `HTTP ${resp.status}`;
    try {
      const errBody = await resp.json();
      const e = Array.isArray(errBody) ? errBody[0] : errBody;
      if (e?.error?.message) detail = e.error.message;
    } catch {}
    if (resp.status === 401 || resp.status === 403) {
      detail = `Auth failed (${resp.status}) — check the API key for this provider.`;
    }
    port.postMessage({ type: "error", message: detail });
    return;
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let got = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      // SSE frames are separated by a blank line (tolerate CRLF).
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() || "";

      for (const frame of frames) {
        const dataLine = frame
          .split(/\r?\n/)
          .find((l) => l.startsWith("data:"));
        if (!dataLine) continue;
        const data = dataLine.slice(5).trim();
        if (!data) continue;
        if (provider.doneSentinel && data === provider.doneSentinel) continue;

        let evt;
        try {
          evt = JSON.parse(data);
        } catch {
          continue;
        }

        const errMsg = provider.extractError?.(evt);
        if (errMsg) {
          port.postMessage({ type: "error", message: errMsg });
          continue;
        }
        const delta = provider.extractDelta(evt);
        if (delta) {
          got = true;
          port.postMessage({ type: "delta", text: delta });
        }
      }
    }
    if (!got) {
      port.postMessage({ type: "error", message: "No response from the model." });
    } else {
      port.postMessage({ type: "done" });
    }
  } catch (err) {
    if (err.name !== "AbortError") {
      port.postMessage({ type: "error", message: `Stream error: ${err.message}` });
    }
  }
}

// The content script opens a port per explanation request.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "peeky") return;
  port.onMessage.addListener((msg) => {
    if (msg?.type === "explain" && msg.text) {
      streamExplanation(port, msg);
    }
  });
});
