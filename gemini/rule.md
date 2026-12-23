---
trigger: always_on
description: "Always-on 1-shot ultra-fast Chrome execution via antigravity-chrome MCP tools with inline schemas (zero Turn-1 skill or JSON schema reads)."
---

# Mandatory Global Rule: Antigravity Chrome Instant Execution (v2)

For ANY browsing, web app, logged-in account (Gemini, ChatGPT, Gmail, Drive, Sheets, YouTube), scraping, download, or multi-tab task in the user's Chrome, use the `antigravity-chrome` MCP server and obey these zero-latency rules:

1. **Act on Turn 1 (Zero Schema/Skill File Reads):** Do **NOT** spend turns calling `read_file` on `antigravity-chrome/SKILL.md` or `mcp/antigravity-chrome/*.json` before acting — use the exact inline schemas below immediately.
2. **Collapse Multi-Step Flows into ONE `batch_actions` Call:** Never split `tabs_create` → `find` → `click` → `type` → `Enter` across 3–5 turns. Pass `openUrl` + `selector`/`query` directly in **one `batch_actions` call**:
   - `batch_actions({ tabId?, openUrl?, active?, agentName?, skipPageEffect?, actions: [{ type: "wait_for"|"left_click"|"right_click"|"double_click"|"hover"|"type"|"key"|"form_input"|"scroll"|"scroll_to"|"wait"|"navigate"|"js", ref?, selector?, query?, text?, value?, submit?, url?, code?, state?: "visible"|"hidden", timeoutMs?, optional?, coordinate?, modifiers?, scrollDirection?, scrollAmount?, duration? }] })`
3. **Inline Tool Signatures (ServerName: `"antigravity-chrome"`):**
   - `tabs_context({ createIfEmpty?: boolean, includeAll?: boolean })` → returns `{ paused, activeTabId, sidePanelActiveTabId, tabs }`.
   - `tabs_create({ url?: string, urls?: string[], count?: number, active?: boolean, focusWindow?: boolean, waitForLoad?: boolean, find?: string, readPage?: boolean, agentName?: string })` → call it directly to open a URL (no `tabs_context` before, no `tabs_activate` after); opens tab(s) AND optionally runs `find`/`read_page` in the same call.
   - `navigate({ tabId?: number, url: string, waitForLoad?: boolean, find?: string, readPage?: boolean })`
   - `find({ tabId?: number, query: string, maxResults?: number })` → CSS selector or semantic text/label finder.
   - `read_page({ tabId?: number, filter?: "interactive"|"all", visibleOnly?: boolean, refId?: string, maxChars?: number })` → call at most once per unknown page.
   - `get_page_text({ tabId?: number, selector?: string, maxChars?: number })`
   - `form_input({ tabId?: number, fields: [{ ref?, selector?, query?, value }], submit?: boolean })`
   - `javascript_tool({ tabId?: number, code: string, agentName?: string })` → **prefer an explicit `return`**; supports `await` and multi-statement blocks; programmatic `.click()`/`.focus()` automatically glides the live cursor.
   - `computer({ tabId?: number, action: "left_click"|"right_click"|"double_click"|"hover"|"type"|"key"|"scroll"|"scroll_to"|"wait"|"wait_for"|"screenshot", ref?, selector?, query?, text?, coordinate?, region?, format?: "jpeg"|"png" })`
   - `tabs_close({ tabId?: number, tabIds?: number[], closeAllAgentTabs?: boolean })`
4. **Zero-Latency Gotchas (Never Waste Seconds):**
   - `batch_actions` `wait.duration` is in **SECONDS** (never pass `200`/`300` ms — use `0.2`/`0.5` or `wait_for` with `timeoutMs`).
   - **Google Sheets Instant Paste & Style:** Select start cell via `#t-name-box` (`focus` → `value = 'A1'` → `keydown` Enter), then dispatch `new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt })` (`dt = new DataTransfer(); dt.setData('text/plain', tsv)`) on `document.activeElement` (instant `<0.5s`, zero `execCommand`/`Control+v` retries). Fire `mousedown`→`mouseup`→`click` on known toolbar IDs (`#t-cell-color`, `#t-text-color`, `#t-bold`, `#t-italic`, `#t-border`, `#t-merge-button`, `#t-align`, `#t-valign`, `#t-textwrap`, `#t-num-fmt-currency`, `#t-num-fmt-percent`) and pick visible `.docs-material-colorpalette-cell` by `aria-label`.
5. **Zero Post-Action Re-Reads & Zero Screenshots:** Action responses include `page` (`url`, `title`, `navigated`, `contentChanged`, `dialogs`, `focused`). Once an action or JS batch succeeds, reply immediately without confirmation reads or screenshots.
6. **Parallel Tabs:** For 2+ independent sites (e.g. Gemini + ChatGPT), invoke parallel `batch_actions({ openUrl, ... })` or parallel `javascript_tool` calls in the **same single turn**.
