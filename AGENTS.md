# Setup guide for AI agents

You are here because a user gave you this repository's link and wants **My Chrome** installed. It lets an AI app control the user's own, logged-in Chrome on Windows through MCP.

There are two parts:

| Part | What it is for | Who can use Chrome afterwards |
| --- | --- | --- |
| **1. This computer** | Always | AI apps installed on this computer: Antigravity, Claude Code, Codex, Cursor |
| **2. Remote access** | If the user wants it | Also AIs that run in the cloud: claude.ai, Gemini, ChatGPT, or a phone |

**Do not stop halfway.** Some steps need the user (a click in Chrome, a sign-in). At each of those, tell the user exactly what to do, wait for their answer, then go on with the next step. You are finished only when the checklist at the end is complete.

## Before you start

Tell the user, in their language, what will happen:

- The AI app you connect will be able to read and click in every site they are logged in to.
- Setup adds: a small bridge program that starts with Windows, a Native Messaging entry for Chrome, Edge and Brave (`HKCU`), a settings folder `~/.gemini/agy-chrome-bridge`, and, if they use Gemini / Antigravity, an MCP entry, a skill and a rule in `~/.gemini/config`.

Then ask this one question, unless their message already answers it:

> Should only the AI apps on this computer use your Chrome (Part 1), or also cloud AIs such as claude.ai and Gemini, or your phone (Part 1 and Part 2)? For Part 2 your Chrome gets a private internet link. Whoever has that link controls your logged-in Chrome, so it must be kept secret like a password.

Do Part 2 only if they say yes to it.

## Part 1: this computer (Windows)

Run these in PowerShell. Use `node scripts/...` as written: `npm run ...` is blocked by default on many new Windows computers.

1. Check the tools: `node -v` must be 18 or newer, and `git --version` must work. If one is missing, ask before installing it (`winget install --id OpenJS.NodeJS.LTS -e`, `winget install --id Git.Git -e`), then open a new terminal.
2. Clone into a **permanent** folder. Chrome ties the extension to its path, so it must not be moved later.
   ```powershell
   git clone https://github.com/anasakbarai/my-chrome.git "$HOME\my-chrome"
   cd "$HOME\my-chrome"
   ```
   If the folder already exists from an earlier try, run `git pull` in it instead.
3. Run setup. It installs dependencies, registers everything above and starts the bridge. It is safe to run again.
   ```powershell
   node scripts/setup.js
   ```
   Gemini / Antigravity is configured automatically when `~/.gemini` exists. Force it with `--client antigravity`, skip it with `--client none`. Leave out Windows auto-start with `--no-startup`.
4. If you are a different AI app, register the MCP server with yourself. Setup prints the exact commands:
   - Claude Code: `claude mcp add --scope user my-chrome -- node "<repo>\mcp-server\index.js"`
   - Codex: `codex mcp add my-chrome -- node "<repo>\mcp-server\index.js"`
   - Cursor, Claude Desktop and others: add the printed JSON to the app's MCP config, keeping the entries already there.
5. **Ask the user to load the extension**, and wait until they say it is done. Chrome does not let programs do this:
   1. Open `chrome://extensions`
   2. Turn on **Developer mode** (top right)
   3. Click **Load unpacked** and choose the `extension` folder. Give them the full path that setup printed.
6. Check the result, fix whatever it lists, and repeat until it ends with **Everything is ready.**
   ```powershell
   node scripts/doctor.js
   ```

If the user chose Part 2, go on with it now, before anyone restarts the AI app.

## Part 2: remote access with Tailscale

Tailscale gives this computer a permanent private address. It is free for personal use. Each computer gets its own link.

1. **Install Tailscale**, after asking the user. Windows may show a permission window that they must accept.
   ```powershell
   winget install --id Tailscale.Tailscale -e
   ```
   No winget? The user can install it from https://tailscale.com/download.
2. **Ask the user to sign in**, and wait: click the Tailscale icon near the clock (it may be behind the small arrow), choose **Log in**, and finish in the browser. Check it. This must list the computer and not say "Logged out":
   ```powershell
   & "$env:ProgramFiles\Tailscale\tailscale.exe" status
   ```
3. **Turn on remote access:**
   ```powershell
   node scripts/remote.js tailscale
   ```
   On a new Tailscale account this first answers "NOT on yet" with a `https://login.tailscale.com/...` link. That is normal. Ask the user to open the link and allow **Funnel** (and HTTPS, if it asks), wait for them, then run the same command again. Repeat until it says **Remote access is ON**.
4. **Ask the user to copy their link:** click the My Chrome icon in Chrome's toolbar (behind the puzzle icon if it is not pinned) and press **Copy**. Do not print the link, store it, or put it in a file or commit.
5. **Ask the user to add it to the cloud AI.** In claude.ai: Settings, Connectors, Add custom connector, name it `My Chrome`, paste the link, leave the sign-in (OAuth) fields empty. In other AIs look for "custom connector" or "remote MCP server"; the type is Streamable HTTP, without authentication. Not every AI or plan offers this.
6. Check again. It must now also say **Remote access is ON**:
   ```powershell
   node scripts/doctor.js
   ```

Good to know: the computer must be on, awake and signed in to Windows, with Chrome open and a stable internet connection. Ask the user to keep a laptop on its charger and set Windows Settings, System, Power, **Sleep** to **Never** while plugged in; a sleeping computer cannot be reached. Remote access comes back by itself after a restart. Turn it off with `node scripts/remote.js local`.

Without a Tailscale account, there is a temporary address that changes at every start: `winget install --id Cloudflare.cloudflared -e`, open a new terminal, then `node scripts/remote.js cloudflare`.

## Finish: tell the user how each point went

- [ ] `node scripts/doctor.js` ends with **Everything is ready.**
- [ ] The user restarted their AI app, so it picks up the new tools
- [ ] Test on this computer: `tabs_create({ "url": "https://example.com" })` opens the page
- [ ] Part 2 only: the user asked their cloud AI to open example.com with My Chrome, and it opened on this computer
- [ ] The user knows the popup switch turns everything off, and that the link is secret

## Using the tools fast

- Opening a page: call `tabs_create` directly. No `tabs_context` before it, no `tabs_activate` after it.
- Open and act in one call: `batch_actions` with `openUrl` and `actions`, targeting by `selector` or `query`.
- Results already include the page's URL, title and changes, so no screenshot is needed to confirm a click.
- Several AI apps can use Chrome at the same time. Open your own tab and pass its `tabId`, so you never act on another AI's page.

More detail: [gemini/SKILL.md](gemini/SKILL.md). Never enter passwords or payment details for the user.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| "locked to an extension from another folder" | The project was moved or cloned again: `node scripts/setup.js --repin` |
| Extension version differs from the folder | Press the reload arrow on My Chrome in `chrome://extensions` |
| Popup says "Bridge offline" | `node scripts/setup.js` |
| "running scripts is disabled on this system" | Use the `node scripts/...` commands instead of `npm run ...` |
| "Tailscale is not signed in" or "switched off" | The user clicks the Tailscale icon near the clock and chooses Log in or Connect |
| "Remote access is NOT on yet" with a link | The user opens the link and allows Funnel, then run the command again |
| Remote access is ON, but the cloud AI cannot connect | A new address can take about 10 minutes. Then check the computer is awake, Chrome is open, and the whole link was pasted |
| "The link is slow or drops out", or a cloud AI connects but shows no tools | The internet connection of this computer. Restart the router or try a phone hotspot, then `node scripts/doctor.js` |
| "The page has not started to load yet" | Slow internet or a slow site: `wait`, then try again |
| Update to the newest version | `git pull`, `npm.cmd ci`, restart Windows, reload the extension |
| Remove everything | `node scripts/uninstall.js`, then remove the extension in Chrome |
