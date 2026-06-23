const DEFAULTS = {
  provider: "anthropic",
  key_anthropic: "",
  key_openai: "",
  key_gemini: "",
  key_custom: "",
  model_anthropic: "",
  model_openai: "",
  model_gemini: "",
  model_custom: ""
};

const LABEL = {
  anthropic: "Claude",
  openai: "OpenAI",
  gemini: "Gemini",
  custom: "Custom"
};

chrome.storage.sync.get(DEFAULTS).then((cfg) => {
  const el = document.getElementById("status");
  const p = cfg.provider;
  const key = cfg[`key_${p}`];
  const model = cfg[`model_${p}`];
  if (key) {
    el.className = "status ok";
    el.textContent = `Ready · ${LABEL[p] || p} · ${model || "?"}`;
  } else {
    el.className = "status warn";
    el.textContent = `No ${LABEL[p] || p} key set — open Settings.`;
  }
});

document.getElementById("open").addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
  window.close();
});
