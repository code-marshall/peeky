# Peeky

A "clicky"-style browser extension: highlight text or hold a key on any page and
get a plain-language explanation of the concept under your cursor — streamed in a
floating bubble that never steals focus.

Built on Manifest V3, so the same code runs on Chrome, Edge, Brave, Arc, and Opera.

## How it works

Five-stage pipeline, but in the browser three of the stages are free (no
screenshots, no OCR):

1. **Trigger** — a selection pill, a press-and-hold key, the `Ctrl/Cmd+Shift+E`
   command, or the right-click menu.
2. **Grab text** — `window.getSelection()` or the word under the cursor via
   `caretRangeFromPoint`, plus the page title and URL for context.
3. **Explain** — the background service worker calls your chosen LLM provider
   (the API key lives there, never in the page) and streams the answer back.
4. **Show** — a borderless bubble rendered inside a shadow root so the host
   page's CSS can't break it.

## Install (unpacked)

1. Open `chrome://extensions`, enable **Developer mode**.
2. **Load unpacked** → select this folder.
3. Click the Peeky toolbar icon → **Settings** → paste your Anthropic API key
   (get one at <https://console.anthropic.com/settings/keys>).

## Providers

Peeky isn't tied to one vendor. Pick a provider in Settings and paste that
provider's key (each provider's key + model is remembered separately):

| Provider | Endpoint | Get a key |
|---|---|---|
| **Anthropic (Claude)** | `api.anthropic.com/v1/messages` | console.anthropic.com |
| **OpenAI (GPT)** | `api.openai.com/v1/chat/completions` | platform.openai.com |
| **Google (Gemini)** | `generativelanguage.googleapis.com` | aistudio.google.com |
| **Custom** | any OpenAI-compatible `/chat/completions` base URL | OpenRouter, Groq, Together, a local server, … |

The **Custom** option covers anything that speaks the OpenAI chat-completions
format — set the base URL (e.g. `https://openrouter.ai/api/v1`) and Peeky will
ask for permission to reach that host the first time you save.

Internally each provider is just an entry in a registry in `background.js`
(endpoint + auth + a one-line delta extractor over a shared SSE loop), so adding
another is a few lines.

## Settings

- **Model** — a free-text field with suggestions per provider, so you can type
  any model id the provider supports. Anthropic defaults to Opus 4.8; OpenAI to
  gpt-4o-mini; Gemini to gemini-2.5-flash. Smaller/flash/mini models feel
  snappiest for quick lookups.
- **Style** — explain the concept / quick definition / ELI5.
- **Triggers** — toggle the selection pill and press-and-hold; pick the hold key
  (Alt/Ctrl/Cmd/Shift) and duration. The `Ctrl/Cmd+Shift+E` shortcut is editable
  at `chrome://extensions/shortcuts`.

## Files

| File | Role |
|---|---|
| `manifest.json` | MV3 manifest, permissions, command, content-script registration |
| `background.js` | Service worker — holds the key, calls Claude, streams over a port |
| `content.js` | Trigger detection, text extraction, shadow-DOM bubble |
| `options.html/js` | API key, model, style, trigger settings |
| `popup.html/js` | Toolbar popup — status + Settings shortcut |
| `icons/` | Generated PNG icons |

## Notes & limits

- **Browser-only.** PDFs in a native viewer, your IDE, Preview, etc. are out of
  scope — that's the tradeoff vs. a system-wide app.
- **Restricted pages.** `chrome://` pages, the extension store, and sites with a
  strict CSP block content scripts. In-browser PDF.js selection is flaky.
- **Privacy.** Selected text + page title/URL are sent to your chosen provider
  when you trigger an explanation. Keys are stored in `chrome.storage.sync` and
  sent only to that provider's endpoint. Anthropic is called with
  `anthropic-dangerous-direct-browser-access: true`, which permits calling it from
  an extension origin — fine for personal use; for a published extension you'd
  proxy through your own backend so keys aren't on each client.
- **Safari** would need wrapping in an Xcode project (separate work).
