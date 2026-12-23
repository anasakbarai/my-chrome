# Setup guide for AI agents

You are here because a user gave you this repository's link and wants **My Chrome** installed. It lets an AI app control the user's own, logged-in Chrome on Windows through MCP.

## Before you start

Tell the user, in their language, what will happen, and get their OK:

- The AI app you connect will be able to read and click in every site they are logged in to.
- Setup adds: a small bridge program that starts with Windows, a Native Messaging entry for Chrome, Edge and Brave (`HKCU`), a settings folder `~/.gemini/agy-chrome-bridge`, and, if they use Gemini / Antigravity, an MCP entry, a skill and a rule in `~/.gemini/config`.
- Nothing is reachable from the internet unless they turn on remote access themselves.

## Install (Windows)

1. Check the tools: `node -v` must be 18 or newer, and `git --version` must work. If one is missing, ask before installing it (`winget install OpenJS.NodeJS.LTS`, `winget install Git.Git`).
2. Clone into a **permanent** folder. Chrome ties the extension to its path, so it must not be moved later.
   ```powershell
   git clone https://github.com/anasakbarai/my-chrome.git "$HOME\my-chrome"
   cd "$HOME\my-chrome"
   ```
3. Run setup. It installs dependencies, registers everything above and starts the bridge. It is safe to run again.
   ```powershell
   node scripts/setup.js
   ```
   Gemini / Antigravity is configured automatically when `~/.gemini` exists. Force it with `--client antigravity`, skip it with `--client none`. Leave out Windows auto-start with `--no-startup`.
4. If you are a different AI app, register the MCP server with yourself. Setup prints the exact commands:
   - Claude Code: `claude mcp add --scope user my-chrome -- node "<repo>\mcp-server\index.js"`
   - Codex: `codex mcp add my-chrome -- node "<repo>\mcp-server\index.js"`
   - Cursor, Claude Desktop and others: add the printed JSON to the app's MCP config, keeping the entries already there.
5. **Ask the user to load the extension.** Chrome does not let programs do this:
   1. Open `chrome://extensions`
   2. Turn on **Developer mode** (top right)
   3. Click **Load unpacked** and choose the `extension` folder. Give them the full path that setup printed.
6. Check the result, and fix whatever it lists:
   ```powershell
   npm run doctor
   ```
7. Ask the user to restart their AI app so it picks up the new tools. Then test with `tabs_create({ "url": "https://example.com" })`.

You are done when `npm run doctor` ends with **Everything is ready.**

## Remote access (only if the user asks for it)

This is for AI apps that run in the cloud and cannot reach the user's computer. Explain first: **whoever has the link controls the user's logged-in Chrome.**

- Recommended, permanent address: install [Tailscale](https://tailscale.com/download), let the user sign in and allow Funnel, then `npm run remote -- tailscale`.
- Temporary address: `winget install Cloudflare.cloudflared`, then `npm run remote -- cloudflare`.
- Turn it off: `npm run remote -- local`.

The user copies the link from the extension's popup. Do not print it, store it, or put it in a file or commit.

## Using the tools fast

- Opening a page: call `tabs_create` directly. No `tabs_context` before it, no `tabs_activate` after it.
- Open and act in one call: `batch_actions` with `openUrl` and `actions`, targeting by `selector` or `query`.
- Results already include the page's URL, title and changes, so no screenshot is needed to confirm a click.
- Several AI apps can use Chrome at the same time. Open your own tab and pass its `tabId`, so you never act on another AI's page.

More detail: [gemini/SKILL.md](gemini/SKILL.md). Never enter passwords or payment details for the user.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| "locked to an extension from another folder" | The project was moved or cloned again: `npm run setup -- --repin` |
| Extension version differs from the folder | Press the reload arrow on My Chrome in `chrome://extensions` |
| Popup says "Bridge offline" | `npm run setup` |
| Update to the newest version | `git pull`, `npm ci`, restart Windows, reload the extension |
| Remove everything | `npm run uninstall-bridge`, then remove the extension in Chrome |
