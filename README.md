# ChatGPT Browser Extension

ChatGPT in a sidebar on every page, powered by **your own ChatGPT account**. Ask about the page you're on, or tell it what to do and it clicks, types and fills things in for you.

[Install from the Chrome Web Store](https://chromewebstore.google.com/detail/chatgpt-browser-extension/nhddlbkakdlmkogdnmbadepphblklknl) · [ChatGPT Browser Extension website](https://chatgptbrowserextension.com/) · [Guides](https://chatgptbrowserextension.com/guides/)

## What it does

- **Ask about any page.** Summaries, explanations, "what's the catch in these terms?", or compare several open tabs.
- **Does things for you.** "Add the cheapest blue tee in M to my cart", "unsubscribe me from this", "make my reply in this box more professional". It works in your tab step by step and shows what it's doing.
- **Asks before anything final.** Sending, buying, deleting and submitting need your OK. It never types passwords or card numbers, and it hands "verify you're human" checks back to you.
- **Answers or acts on its own.** Just type; it works out whether you want an answer or an action (`/ask` and `/do` force one or the other).

## Your account, your data

Works with **any ChatGPT account, including free**. Plus and Pro accounts connect with **Sign in with ChatGPT** (OpenAI's OAuth for apps). Free accounts connect through ChatGPT's own sign-in for apps (OpenAI's page says "Codex") and use the free plan's monthly allowance. You can also paste an OpenAI API key in Settings. Your browser talks to OpenAI directly: there is no server in the middle, and nothing you ask or read is sent to us.

## Guides

- [How to add ChatGPT to Chrome](https://chatgptbrowserextension.com/guides/add-chatgpt-to-chrome/)
- [How to make ChatGPT summarize a web page](https://chatgptbrowserextension.com/guides/chatgpt-summarize-web-page/)
- [Can ChatGPT fill out forms for you?](https://chatgptbrowserextension.com/guides/chatgpt-fill-out-forms/)
- [ChatGPT agent Chrome extension](https://chatgptbrowserextension.com/chatgpt-agent-chrome-extension/)
- [ChatGPT sidebar extension](https://chatgptbrowserextension.com/chatgpt-sidebar/)
- [ChatGPT Atlas on Windows: what works today](https://chatgptbrowserextension.com/guides/chatgpt-atlas-windows/)
- [The best ChatGPT Chrome extensions](https://chatgptbrowserextension.com/compare/best-chatgpt-chrome-extensions/)
- [ChatGPT Atlas alternatives](https://chatgptbrowserextension.com/compare/chatgpt-atlas-alternatives/)

## Install from source

1. Clone this repo.
2. Go to `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and pick the `extension/` folder.
3. A sign-in page opens: pick your ChatGPT plan (Free, or Plus/Pro) and follow the steps.

No build step: it's plain JavaScript (Manifest V3).

## How it works

| File | Role |
|---|---|
| `extension/auth.js` | Sign in with ChatGPT: OAuth 2.0 + PKCE, token refresh, ID-token check |
| `extension/llm.js` | Calls the OpenAI Responses API (streaming) with the user's token or API key |
| `extension/sidepanel.*` | The sidebar: chat, page context, task cards, approvals |
| `extension/agent.js` | The "do it" loop: observe the page → model decides → act, with safety gates |
| `extension/pagetools.js` | Reads the page (text, interactive elements) and performs actions in the tab |
| `extension/prompts.js` | System prompts for chat and the agent |

## Tests

- `tests/test_functional.py` — the whole extension end-to-end against a local mock of OpenAI (no account needed): sign-in, chat, routing, the agent, safety gates, errors.
- `tests/agent_suite.py` — real-model task suite: practical tasks on local test sites, answer-or-act routing, and a sample of the [WebVoyager](https://github.com/MinorJerry/WebVoyager) benchmark on live sites. Results are tracked in [AGENT_TASKS.md](AGENT_TASKS.md).

```bash
pip install playwright && playwright install chromium
xvfb-run -a python3 tests/test_functional.py
```

## License

MIT. Originally based on [wong2/chat-gpt-google-extension](https://github.com/wong2/chat-gpt-google-extension); version 3 is a rewrite.

ChatGPT is a trademark of OpenAI. This project is independent and not affiliated with OpenAI or Google.
