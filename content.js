// Peeky — content script.
// Detects the trigger (text selection, press-and-hold, hotkey, or context menu),
// grabs the text + page context, and renders a streaming explanation bubble.
// All UI lives in a shadow root so the host page's CSS can't break it.

(() => {
  const DEFAULTS = {
    style: "concept",
    enableSelectionBubble: true,
    enableHoldToExplain: true,
    holdKey: "Alt",
    holdMs: 600
  };

  let cfg = { ...DEFAULTS };
  chrome.storage.sync.get(DEFAULTS).then((c) => (cfg = { ...DEFAULTS, ...c }));
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "sync") return;
    for (const [k, { newValue }] of Object.entries(changes)) {
      if (k in cfg) cfg[k] = newValue;
    }
  });

  const MAX_TEXT = 4000; // don't ship an entire article to the model
  let lastMouse = { x: 0, y: 0 };
  document.addEventListener(
    "mousemove",
    (e) => {
      lastMouse = { x: e.clientX, y: e.clientY };
    },
    { passive: true, capture: true }
  );

  // ---- Text extraction --------------------------------------------------

  function getSelectionText() {
    const sel = window.getSelection();
    const text = sel ? sel.toString().trim() : "";
    return text.length ? text : "";
  }

  function wordAtPoint(x, y) {
    const range =
      document.caretRangeFromPoint?.(x, y) ||
      (document.caretPositionFromPoint
        ? (() => {
            const p = document.caretPositionFromPoint(x, y);
            if (!p) return null;
            const r = document.createRange();
            r.setStart(p.offsetNode, p.offset);
            r.setEnd(p.offsetNode, p.offset);
            return r;
          })()
        : null);
    if (!range || range.startContainer.nodeType !== Node.TEXT_NODE) return "";

    const text = range.startContainer.textContent || "";
    let start = range.startOffset;
    let end = range.startOffset;
    const isWord = (ch) => ch && /[\p{L}\p{N}_'-]/u.test(ch);
    while (start > 0 && isWord(text[start - 1])) start--;
    while (end < text.length && isWord(text[end])) end++;
    return text.slice(start, end).trim();
  }

  // ---- Bubble UI (shadow DOM) ------------------------------------------

  let host = null;
  let shadow = null;
  let bodyEl = null;
  let activePort = null;

  function ensureBubble() {
    if (host) return;
    host = document.createElement("div");
    host.style.cssText = "all: initial; position: fixed; z-index: 2147483647;";
    shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = `
      <style>
        :host { all: initial; }
        .card {
          font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
          color: #1a1a1a;
          background: #fff;
          width: 340px;
          max-width: 90vw;
          max-height: 50vh;
          overflow: auto;
          border: 1px solid rgba(0,0,0,.08);
          border-radius: 12px;
          box-shadow: 0 8px 30px rgba(0,0,0,.18);
          padding: 12px 14px;
          box-sizing: border-box;
        }
        .head {
          display: flex; align-items: center; justify-content: space-between;
          margin: 0 0 8px; gap: 8px;
        }
        .brand { font-size: 12px; font-weight: 600; color: #6b46c1; letter-spacing: .02em; }
        .term { font-size: 12px; color: #888; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
        .close { cursor: pointer; border: 0; background: transparent; color: #999; font-size: 16px; line-height: 1; padding: 2px 4px; border-radius: 6px; }
        .close:hover { background: rgba(0,0,0,.06); color: #333; }
        .body { white-space: pre-wrap; word-wrap: break-word; }
        .body.err { color: #b91c1c; }
        .dots::after { content: "…"; animation: blink 1.2s steps(4,end) infinite; }
        @keyframes blink { 0%,100%{opacity:.3} 50%{opacity:1} }
        @media (prefers-color-scheme: dark) {
          .card { color: #e8e8e8; background: #1e1e22; border-color: rgba(255,255,255,.1); }
          .close:hover { background: rgba(255,255,255,.1); color: #fff; }
          .term { color: #999; }
        }
      </style>
      <div class="card">
        <div class="head">
          <span class="brand">Peeky</span>
          <span class="term" id="term"></span>
          <button class="close" id="close" title="Close">✕</button>
        </div>
        <div class="body" id="body"></div>
      </div>`;
    bodyEl = shadow.getElementById("body");
    shadow.getElementById("close").addEventListener("click", dismissBubble);
    (document.body || document.documentElement).appendChild(host);

    // Dismiss on outside click or Escape.
    document.addEventListener("mousedown", onOutsideClick, true);
    document.addEventListener("keydown", onEscape, true);
  }

  function onOutsideClick(e) {
    if (host && !e.composedPath().includes(host)) dismissBubble();
  }
  function onEscape(e) {
    if (e.key === "Escape") dismissBubble();
  }

  function dismissBubble() {
    if (activePort) {
      try {
        activePort.disconnect();
      } catch {}
      activePort = null;
    }
    if (host) {
      document.removeEventListener("mousedown", onOutsideClick, true);
      document.removeEventListener("keydown", onEscape, true);
      host.remove();
      host = shadow = bodyEl = null;
    }
  }

  function positionBubble(x, y) {
    const W = 340;
    const margin = 12;
    let left = x + 14;
    let top = y + 14;
    if (left + W + margin > window.innerWidth) left = window.innerWidth - W - margin;
    if (left < margin) left = margin;
    if (top + 80 > window.innerHeight) top = Math.max(margin, y - 200);
    host.style.left = `${left}px`;
    host.style.top = `${top}px`;
  }

  // ---- Orchestration ----------------------------------------------------

  function explain(text, anchor) {
    ensureBubble();
    positionBubble(anchor.x, anchor.y);

    shadow.getElementById("term").textContent =
      text.length > 60 ? text.slice(0, 57) + "…" : text;
    bodyEl.className = "body";
    bodyEl.innerHTML = '<span class="dots">Thinking</span>';

    let firstDelta = true;
    activePort = chrome.runtime.connect({ name: "peeky" });
    activePort.onMessage.addListener((msg) => {
      if (msg.type === "delta") {
        if (firstDelta) {
          bodyEl.textContent = "";
          firstDelta = false;
        }
        bodyEl.textContent += msg.text;
      } else if (msg.type === "error") {
        bodyEl.className = "body err";
        bodyEl.textContent = msg.message;
      } else if (msg.type === "done") {
        if (firstDelta) bodyEl.textContent = "(no response)";
      }
    });
    activePort.onDisconnect.addListener(() => (activePort = null));

    activePort.postMessage({
      type: "explain",
      text: text.slice(0, MAX_TEXT),
      title: document.title,
      url: location.href
    });
  }

  // Triggered by selection, hold, hotkey, or context menu.
  function triggerFromContext() {
    const selected = getSelectionText();
    if (selected) {
      const rect = window.getSelection().getRangeAt(0).getBoundingClientRect();
      explain(selected, { x: rect.right, y: rect.bottom });
      return true;
    }
    const word = wordAtPoint(lastMouse.x, lastMouse.y);
    if (word) {
      explain(word, lastMouse);
      return true;
    }
    return false;
  }

  // ---- Selection bubble (auto pill on highlight) -----------------------

  let pill = null;
  function removePill() {
    pill?.remove();
    pill = null;
  }

  document.addEventListener("mouseup", () => {
    if (!cfg.enableSelectionBubble) return;
    // let the selection settle
    setTimeout(() => {
      const text = getSelectionText();
      removePill();
      if (!text || text.length < 2) return;
      const rect = window.getSelection().getRangeAt(0).getBoundingClientRect();
      pill = document.createElement("div");
      pill.textContent = "Peeky · explain";
      pill.style.cssText =
        "all: initial; position: fixed; z-index: 2147483647; cursor: pointer;" +
        "font: 600 12px/1 -apple-system, BlinkMacSystemFont, sans-serif;" +
        "color: #fff; background: #6b46c1; padding: 6px 10px; border-radius: 8px;" +
        "box-shadow: 0 4px 14px rgba(0,0,0,.25);";
      pill.style.left = `${Math.min(rect.left, window.innerWidth - 120)}px`;
      pill.style.top = `${Math.max(8, rect.top - 34)}px`;
      pill.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const sel = getSelectionText();
        removePill();
        if (sel) explain(sel, { x: rect.right, y: rect.bottom });
      });
      document.body.appendChild(pill);
    }, 10);
  });
  document.addEventListener("mousedown", (e) => {
    if (pill && !e.composedPath().includes(pill)) removePill();
  });

  // ---- Press-and-hold trigger ------------------------------------------

  const KEY_MATCH = {
    Alt: (e) => e.key === "Alt",
    Control: (e) => e.key === "Control",
    Meta: (e) => e.key === "Meta",
    Shift: (e) => e.key === "Shift"
  };
  let holdTimer = null;
  let holding = false;

  document.addEventListener(
    "keydown",
    (e) => {
      if (!cfg.enableHoldToExplain || holding) return;
      const match = KEY_MATCH[cfg.holdKey];
      if (!match || !match(e)) return;
      holding = true;
      holdTimer = setTimeout(() => {
        triggerFromContext();
        holdTimer = null;
      }, cfg.holdMs);
    },
    true
  );
  document.addEventListener(
    "keyup",
    (e) => {
      const match = KEY_MATCH[cfg.holdKey];
      if (match && match(e)) {
        holding = false;
        if (holdTimer) {
          clearTimeout(holdTimer);
          holdTimer = null;
        }
      }
    },
    true
  );
  // If focus is lost mid-hold, cancel.
  window.addEventListener("blur", () => {
    holding = false;
    if (holdTimer) {
      clearTimeout(holdTimer);
      holdTimer = null;
    }
  });

  // ---- Messages from background (hotkey / context menu) -----------------

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === "peeky-trigger") triggerFromContext();
  });
})();
