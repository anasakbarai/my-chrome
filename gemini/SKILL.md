---
name: antigravity-chrome
description: Ultra-fast 1-call control of the user's real, logged-in Chrome through antigravity-chrome MCP tools (batch_actions with openUrl/wait_for/selector/js, tabs_context, tabs_create, find, form_input, computer, javascript_tool, get_page_text, read_page, tabs_close).
---

# Antigravity Chrome v2 — Zero-Turn Ultra-Fast Browser Control

Goal: Finish in **1–2 MCP calls total**. Every extra tool call costs a full LLM round trip (seconds) and an extra approval prompt if not auto-allowed.

## Hard Speed Rules
1. **Zero Startup Reads:** Tool signatures are preloaded in your always-on rule. Call `call_mcp_tool` on `antigravity-chrome` **immediately on Turn 1** — do NOT read `SKILL.md` or `.json` tool schema files first.
2. **1-Call Open + Act (`batch_actions`):** To open a site and interact with it (Gemini, ChatGPT, Google, YouTube, Gmail, forms), send **ONE `batch_actions` call** with `openUrl` + `wait_for` + `type`/`left_click`/`key` using `selector` or `query` directly (instead of 3–4 separate `tabs_create` → `find` → `computer` calls):
   ```json
   {
     "openUrl": "https://gemini.google.com/app",
     "actions": [
       { "type": "wait_for", "selector": "[contenteditable='true'], textarea", "timeoutMs": 8000 },
       { "type": "type", "selector": "[contenteditable='true'], textarea", "text": "Your prompt" },
       { "type": "key", "text": "Enter" }
     ]
   }
   ```
3. **Direct `selector` / `query` Targeting:** `batch_actions`, `computer`, and `form_input` accept `ref`, CSS `selector`, OR semantic `query` directly — skip `read_page`/`find` whenever the selector/label is obvious.
4. **Combo Open + Inspect:** When you do need to inspect an unknown page after opening/navigating, pass `find: "..."` or `readPage: true` directly inside `tabs_create` or `navigate` (1 call instead of 2).
5. **Zero Verification Screenshots / Re-Reads:** Action results already include `page` (`url`, `title`, `navigated`, `contentChanged`, `dialogs`, `focused`, `newTabOpened`). Never call `read_page`, `get_page_text`, or `screenshot` just to confirm a click/type worked.
6. **Targeted JS Extraction:** For scraping, downloads, or bulk DOM checks, run 1 `javascript_tool` returning compact JSON. Prefer an explicit `return` statement. Programmatic `.click()`/`.focus()` inside JS automatically moves the live Gemini cursor.
7. **`batch_actions` `wait.duration` Is in SECONDS:** Never pass millisecond values like `duration: 200` (gets capped to 20s and wastes huge time). Use fractional seconds (e.g., `0.2`, `0.5`) or prefer `wait_for` with `timeoutMs`.
8. **Google Sheets Instant 1-Call Paste & Formatting:**
   - **Zero-Retry TSV Paste:** Never waste turns on `execCommand('copy')` or OS `Control+v`. Focus `#t-name-box`, set `value = 'A1'`, dispatch `keydown` `Enter`, then dispatch `new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt })` (with `dt = new DataTransfer(); dt.setData('text/plain', tsv)`) on `document.activeElement` — pastes entire sheets in `<0.5s`.
   - **Known Toolbar IDs (Zero Probing):** `#t-name-box`, `#t-cell-color`, `#t-text-color`, `#t-bold`, `#t-italic`, `#t-border`, `#t-merge-button`, `#t-align`, `#t-valign`, `#t-textwrap`, `#t-num-fmt-currency`, `#t-num-fmt-percent`. Fire `mousedown` → `mouseup` → `click` on Closure buttons and pick visible `.docs-material-colorpalette-cell` by `aria-label`.
9. **Parallel Multi-Tab Tasks:** For N independent sites/tasks, either fire parallel `batch_actions({ openUrl, agentName, actions })` calls in the same turn, or open tabs via `tabs_create({ urls: [...] })` and delegate one `tabId` per worker.

## Safety
- Never click actions that trigger native `alert()`/`confirm()`/`prompt()`.
- Never enter passwords, payment details, or secrets; ask the user.
- Stop and report after 2 failed attempts on any selector, login wall, CAPTCHA, or paused extension.
