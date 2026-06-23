const DEFAULTS = {
  provider: "anthropic",
  key_anthropic: "",
  key_openai: "",
  key_gemini: "",
  key_custom: "",
  model_anthropic: "claude-opus-4-8",
  model_openai: "gpt-4o-mini",
  model_gemini: "gemini-2.5-flash",
  model_custom: "",
  customBaseUrl: "",
  style: "concept",
  maxTokens: 600,
  enableSelectionBubble: true,
  enableHoldToExplain: true,
  holdKey: "Alt",
  holdMs: 600
};

// Per-provider presentation: key placeholder/help, suggested models, default model.
const META = {
  anthropic: {
    keyPlaceholder: "sk-ant-…",
    keyHelp:
      'Get one at <a href="https://console.anthropic.com/settings/keys" target="_blank">console.anthropic.com</a>.',
    models: ["claude-opus-4-8", "claude-sonnet-4-6", "claude-haiku-4-5"],
    modelHint: "Haiku is the snappiest for quick lookups; Opus is the most capable."
  },
  openai: {
    keyPlaceholder: "sk-…",
    keyHelp:
      'Get one at <a href="https://platform.openai.com/api-keys" target="_blank">platform.openai.com</a>.',
    models: ["gpt-4o-mini", "gpt-4o", "gpt-4.1-mini", "gpt-4.1"],
    modelHint: "mini models are faster and cheaper."
  },
  gemini: {
    keyPlaceholder: "AIza…",
    keyHelp:
      'Get one at <a href="https://aistudio.google.com/apikey" target="_blank">aistudio.google.com</a>.',
    models: ["gemini-2.5-flash", "gemini-2.5-pro", "gemini-2.0-flash"],
    modelHint: "flash models are fast; pro is more capable."
  },
  custom: {
    keyPlaceholder: "your API key",
    keyHelp: "The key your OpenAI-compatible endpoint expects (sent as a Bearer token).",
    models: [],
    modelHint: "Type the exact model id your endpoint uses."
  }
};

const PROVIDERS = ["anthropic", "openai", "gemini", "custom"];
const el = (id) => document.getElementById(id);

// In-memory per-provider key + model so switching tabs doesn't lose edits.
const state = { keys: {}, models: {}, customBaseUrl: "" };
let current = "anthropic";

function syncFromInputs(p) {
  state.keys[p] = el("apiKey").value.trim();
  state.models[p] = el("model").value.trim();
  if (p === "custom") state.customBaseUrl = el("customBaseUrl").value.trim();
}

function showProvider(p) {
  const m = META[p];
  el("apiKey").value = state.keys[p] || "";
  el("apiKey").placeholder = m.keyPlaceholder;
  el("keyHint").innerHTML = m.keyHelp;
  el("model").value = state.models[p] || "";
  el("model").placeholder = m.models[0] || "model id";
  el("modelHint").textContent = m.modelHint;
  el("modelList").innerHTML = m.models
    .map((id) => `<option value="${id}"></option>`)
    .join("");
  el("baseUrlRow").classList.toggle("hidden", p !== "custom");
  el("customBaseUrl").value = state.customBaseUrl || "";
}

async function load() {
  const cfg = await chrome.storage.sync.get(DEFAULTS);
  for (const p of PROVIDERS) {
    state.keys[p] = cfg[`key_${p}`] || "";
    state.models[p] = cfg[`model_${p}`] || DEFAULTS[`model_${p}`] || "";
  }
  state.customBaseUrl = cfg.customBaseUrl || "";
  current = cfg.provider || "anthropic";
  el("provider").value = current;
  el("style").value = cfg.style;
  el("holdKey").value = cfg.holdKey;
  el("holdMs").value = cfg.holdMs;
  el("enableSelectionBubble").checked = !!cfg.enableSelectionBubble;
  el("enableHoldToExplain").checked = !!cfg.enableHoldToExplain;
  showProvider(current);
}

el("provider").addEventListener("change", (e) => {
  syncFromInputs(current);
  current = e.target.value;
  showProvider(current);
});

async function save() {
  syncFromInputs(current);
  const status = el("status");

  // Custom provider needs runtime permission for its origin (not in the
  // static host_permissions list).
  if (current === "custom") {
    const base = state.customBaseUrl;
    if (!base) {
      status.className = "err";
      status.textContent = "Enter a base URL.";
      return;
    }
    let origin;
    try {
      origin = new URL(base).origin + "/*";
    } catch {
      status.className = "err";
      status.textContent = "Base URL is not a valid URL.";
      return;
    }
    const granted = await chrome.permissions.request({ origins: [origin] });
    if (!granted) {
      status.className = "err";
      status.textContent = "Permission for that host was denied.";
      return;
    }
  }

  const update = {
    provider: current,
    customBaseUrl: state.customBaseUrl,
    style: el("style").value,
    holdKey: el("holdKey").value,
    holdMs: Number(el("holdMs").value),
    enableSelectionBubble: el("enableSelectionBubble").checked,
    enableHoldToExplain: el("enableHoldToExplain").checked
  };
  for (const p of PROVIDERS) {
    update[`key_${p}`] = state.keys[p] || "";
    update[`model_${p}`] = state.models[p] || "";
  }
  await chrome.storage.sync.set(update);
  status.className = "ok";
  status.textContent = "Saved ✓";
  setTimeout(() => (status.textContent = ""), 1500);
}

el("save").addEventListener("click", save);
el("shortcutsLink").addEventListener("click", (e) => {
  e.preventDefault();
  chrome.tabs.create({ url: "chrome://extensions/shortcuts" });
});
load();
