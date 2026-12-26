# My Chrome

Let your AI use **your own Chrome**, with the accounts you are already logged in to. Works with Gemini / Antigravity, Claude Code, Codex, Cursor and any other app that supports MCP.

## Install: give your AI this message

```
Set this up on my computer: https://github.com/anasakbarai/my-chrome
Follow AGENTS.md in that repository to the end: Part 1 (this computer) and Part 2 (remote access with Tailscale).
Don't ask me setup questions, the answers are in that file.
When you need me to click or sign in, tell me what to do, wait for me, then continue.
```

This sets up the AI apps on this computer, and also cloud AIs (claude.ai, Gemini, your phone) through a private Tailscale link. Don't want remote access? Add this line: `Local only, skip Part 2.`

Your AI does the setup, including installing Node.js, Git and Tailscale if they are missing. A few things only you can do:

1. In Chrome, open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and choose the `extension` folder your AI shows you.
2. Sign in to Tailscale (free), allow Funnel when it asks, then copy the link from the My Chrome popup into your cloud AI's connector settings.

> **AI agents:** follow [AGENTS.md](AGENTS.md) step by step.

**You need:** Windows 10 or 11, Google Chrome, [Node.js](https://nodejs.org) 18 or newer, [Git](https://git-scm.com). macOS and Linux are not tested.

## Install by hand

```powershell
git clone https://github.com/anasakbarai/my-chrome.git "$HOME\my-chrome"
cd "$HOME\my-chrome"
node scripts/setup.js
```

Load the `extension` folder in Chrome as described above, then check everything with `node scripts/doctor.js`. For remote access, follow [Part 2 of AGENTS.md](AGENTS.md#part-2-remote-access-with-tailscale).

## What it can do

- Open pages, click, type, fill forms, upload files, read pages and take screenshots in your real Chrome
- Do several steps in one command, so the AI spends less time waiting
- Work in several tabs at once, and let several AI apps use Chrome at the same time
- Show a live cursor and a **Stop** button on the page while the AI is working
- Turn everything on or off with one switch in the toolbar popup

## Read this before you use it

- **Your AI gets the same access you have.** It can read and click in every site you are logged in to. Use it only with an AI app you trust, and switch it off in the popup when you don't need it.
- **The AI setup above also turns on remote access** through Tailscale, unless you say local only. Turn it off any time in the popup or with `node scripts/remote.js local`. Installing by hand leaves it off.
- **Treat the remote link like a password.** Whoever has it controls your Chrome. Screenshot links open without a password for about 30 minutes, so don't share those either.
- Web pages can contain text that tries to trick an AI. Keep an eye on what it does on important accounts.

## Commands

| Command | What it does |
| --- | --- |
| `node scripts/setup.js` | Install or repair |
| `node scripts/doctor.js` | Check everything and say what to fix |
| `node scripts/remote.js tailscale` | Turn on remote access (`local` turns it off) |
| `node scripts/uninstall.js` | Remove what setup added to Windows |
| `npm test` and `npm run test:reliability` | Run the tests |

## How it works

```
AI app  --MCP-->  mcp-server  -->  bridge (127.0.0.1)  -->  Chrome extension  -->  your tabs
```

The bridge accepts only your extension and programs that know a random key created on your computer.

## License

[MIT](LICENSE). This is an independent project, not made or endorsed by Google, Anthropic or OpenAI.
