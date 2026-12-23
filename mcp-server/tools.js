import fs from "node:fs";
import path from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { getCurrentPublicBaseUrl, saveScreenshot } from "./screenshot-store.js";

export const TOOLS = [
  {
    name: "tabs_context",
    description:
      "Get controllable browser tabs in the user's real Chrome profile (already logged into Gmail/accounts), including paused status, the My Chrome tab group, and any Side Panel shared/focused tabs. Call this only when you need a tab that is ALREADY open. Do NOT call it before opening a URL: call tabs_create directly.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        createIfEmpty: {
          type: "boolean",
          description: "If true and no controllable tab exists, opens a new tab in the My Chrome tab group.",
        },
        includeAll: {
          type: "boolean",
          description: "If true, returns metadata for all open Chrome tabs regardless of scope.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "tabs_create",
    description:
      "Open a URL in a new Chrome tab. When the user just wants a site opened, this ONE call is the whole job: it opens the tab, selects it and brings the Chrome window to the front, without waiting for the page to load. No tabs_context before it, no tabs_activate after it. Also opens several tabs at once inside the My Chrome tab group (inheriting all logged-in Chrome sessions). Pass optional 'find' or 'readPage: true' to open AND inspect elements in ONE single round trip! For opening a URL and immediately clicking/typing, prefer 1-call batch_actions({ openUrl, actions }).",
    inputSchema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "URL to open (defaults to about:blank if omitted).",
        },
        urls: {
          type: "array",
          items: { type: "string" },
          description: "Open multiple URLs in parallel in one call and return all created tabIds.",
        },
        count: {
          type: "integer",
          minimum: 1,
          maximum: 20,
          description: "If urls is omitted, open this many parallel tabs using url (default about:blank).",
        },
        active: {
          type: "boolean",
          description: "Whether to select the created tab (default true for single tab, false for batch). Pass false to work in the background.",
        },
        focusWindow: {
          type: "boolean",
          description: "Bring the Chrome window to the front (default true for a single active tab, false for batch).",
        },
        waitForLoad: {
          type: "boolean",
          description: "Wait for the page to load before returning (default false, or true when find/readPage is used). Not needed before other tools: the next call on this tab waits for loading itself.",
        },
        find: {
          type: "string",
          description: "Optional CSS selector or text query to immediately find after load (returns matches[] in the same call).",
        },
        readPage: {
          type: "boolean",
          description: "If true, immediately returns interactive read_page refs in the same call after load.",
        },
        agentName: {
          type: "string",
          description: "Optional label (e.g. 'Agent 1') displayed on the live cursor overlay for that tab.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "tabs_activate",
    description: "Focus/bring an already open Chrome tab (and optionally its window) to the foreground. Not needed after tabs_create, which already does this.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer", description: "Target Chrome tab ID." },
        focusWindow: { type: "boolean", description: "Also focus the Chrome window (default true)." },
      },
      required: ["tabId"],
      additionalProperties: false,
    },
  },
  {
    name: "tabs_close",
    description:
      "Close a specific tab, a list of tabs, or all tabs created in the My Chrome tab group once tasks finish.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer", description: "Single tab ID to close." },
        tabIds: {
          type: "array",
          items: { type: "integer" },
          description: "Multiple tab IDs to close.",
        },
        closeAllAgentTabs: {
          type: "boolean",
          description: "If true, closes all tabs inside the My Chrome tab group.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "navigate",
    description:
      "Navigate a tab to a URL or use 'back' / 'forward' / 'reload'. Supports optional 'find' or 'readPage: true' to navigate and inspect in ONE call.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer", description: "Target tab ID (optional if client already has a tab)." },
        url: {
          type: "string",
          description: "Destination URL (auto-adds https:// if missing) or 'back' / 'forward' / 'reload'.",
        },
        waitForLoad: {
          type: "boolean",
          description: "Wait until page finishes loading (default true).",
        },
        find: {
          type: "string",
          description: "Optional CSS selector or text query to find right after navigation completes.",
        },
        readPage: {
          type: "boolean",
          description: "If true, returns interactive read_page refs right after navigation completes.",
        },
        agentName: { type: "string", description: "Optional agent badge label." },
      },
      required: ["url"],
      additionalProperties: false,
    },
  },
  {
    name: "read_page",
    description:
      "Text-first page inspection: returns a compact tree of interactive elements with ref IDs (ref_1, ref_2, ...) to pass to computer/form_input/batch_actions. Call it once per page; prefer 'find' when you only need 1-2 elements.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer", description: "Target tab ID." },
        filter: {
          type: "string",
          enum: ["interactive", "all"],
          description: "'interactive' (default, compact clickable/form elements) or 'all' (includes headings and text).",
        },
        depth: { type: "integer", minimum: 1, maximum: 60, description: "Max DOM depth (default 30)." },
        refId: { type: "string", description: "Optional ref_N to inspect only a specific subtree." },
        maxChars: {
          type: "integer",
          description: "Max output characters (default 10000).",
        },
        visibleOnly: {
          type: "boolean",
          description: "Only include elements visible in the viewport (default false). Set true on long pages.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "find",
    description:
      "Ultra-fast CSS selector or semantic element finder on the page. Matches buttons, links, inputs, headings, or text and returns ref IDs + viewport coordinates while moving the cursor to the top match.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer", description: "Target tab ID." },
        query: { type: "string", description: "CSS selector, text, aria-label, placeholder, or role to find." },
        maxResults: { type: "integer", minimum: 1, maximum: 50, description: "Max matches to return (default 12)." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "get_page_text",
    description:
      "Fast plain-text extraction of a page or specific CSS selector (articles, emails, search results, tables) without screenshot overhead.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer", description: "Target tab ID." },
        selector: { type: "string", description: "Optional CSS selector to extract text from." },
        maxChars: { type: "integer", description: "Max characters to return (default 30000)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "computer",
    description:
      "Mouse, keyboard, scroll, wait/wait_for, or cropped screenshot action on a tab (works on background tabs via CDP). Accepts 'ref', CSS 'selector', OR semantic 'query' directly! double_click selects a word, triple_click a whole paragraph; the result's selectedText says what got selected. To read page text use get_page_text, not copy/paste. For 2+ steps, ALWAYS use batch_actions instead.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer", description: "Target tab ID." },
        action: {
          type: "string",
          enum: [
            "left_click",
            "right_click",
            "double_click",
            "triple_click",
            "middle_click",
            "hover",
            "left_click_drag",
            "type",
            "key",
            "scroll",
            "scroll_to",
            "screenshot",
            "wait",
            "wait_for",
            "upload_file",
          ],
          description: "Action to perform.",
        },
        files: {
          type: "array",
          items: { type: "string" },
          description: "Local file paths to attach when action is 'upload_file'.",
        },
        filePath: {
          type: "string",
          description: "Single local file path to attach when action is 'upload_file'.",
        },
        ref: {
          type: "string",
          description: "Element ref ID (from read_page/find). For screenshot, crops strictly to this element's box!",
        },
        selector: {
          type: "string",
          description: "CSS selector to target directly without calling find/read_page first.",
        },
        query: {
          type: "string",
          description: "Semantic text/aria-label/placeholder query to target directly without calling find first.",
        },
        coordinate: {
          type: "array",
          items: { type: "number" },
          minItems: 2,
          maxItems: 2,
          description: "Viewport [x, y] coordinate when ref/selector/query is not used.",
        },
        startRef: { type: "string", description: "Drag start element ref ID (for left_click_drag)." },
        startCoordinate: {
          type: "array",
          items: { type: "number" },
          minItems: 2,
          maxItems: 2,
          description: "Drag start [x, y] coordinate.",
        },
        region: {
          type: "array",
          items: { type: "number" },
          minItems: 4,
          maxItems: 4,
          description: "For screenshot only: [x, y, width, height] viewport rectangle to clip.",
        },
        padding: {
          type: "number",
          description: "Extra pixels around ref when taking a cropped element screenshot (default 8).",
        },
        format: {
          type: "string",
          enum: ["jpeg", "png"],
          description: "Screenshot format (default 'jpeg' for speed and low token cost).",
        },
        quality: {
          type: "integer",
          minimum: 10,
          maximum: 100,
          description: "JPEG quality 10-100 (default 78).",
        },
        hideOverlay: {
          type: "boolean",
          description: "Hide My Chrome cursor overlay during screenshot (default true).",
        },
        text: {
          type: "string",
          description: "Text to type ('type'), key/chord like 'Enter' ('key'), or text to await ('wait_for').",
        },
        modifiers: {
          type: "array",
          items: { type: "string" },
          description: "Optional modifier keys: ['Control', 'Shift', 'Alt', 'Meta'].",
        },
        scrollDirection: {
          type: "string",
          enum: ["up", "down", "left", "right"],
          description: "Scroll direction (for 'scroll').",
        },
        scrollAmount: {
          type: "number",
          description: "Scroll wheel ticks (each ~120px, default 5).",
        },
        duration: {
          type: "number",
          description: "Seconds to wait (for 'wait', default 1, max 20).",
        },
        timeoutMs: {
          type: "integer",
          description: "Max ms to wait for 'wait_for' (default 8000).",
        },
        state: {
          type: "string",
          enum: ["visible", "hidden"],
          description: "Target state for 'wait_for' (default 'visible').",
        },
        repeat: {
          type: "integer",
          minimum: 1,
          maximum: 20,
          description: "Repeat count for 'key'.",
        },
        skipPageEffect: {
          type: "boolean",
          description: "Skip post-action page diff settle when maximum raw speed is needed.",
        },
        agentName: { type: "string", description: "Optional agent label shown on cursor." },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "form_input",
    description:
      "Fast single or multi-field form filling using ref, CSS selector, OR query (inputs, textareas, checkboxes, radios, selects, contenteditable). Dispatches full keydown/input/keyup/change events.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer", description: "Target tab ID." },
        ref: { type: "string", description: "Single field ref ID." },
        selector: { type: "string", description: "Single field CSS selector." },
        query: { type: "string", description: "Single field semantic label/placeholder query." },
        value: {
          type: "string",
          description: "Value for single field (string, number as string, or 'true'/'false' for checkboxes).",
        },
        fields: {
          type: "array",
          description: "Batch of { ref?, selector?, query?, value } fields to fill in a single round trip.",
          items: {
            type: "object",
            properties: {
              ref: { type: "string" },
              selector: { type: "string" },
              query: { type: "string" },
              value: { type: "string", description: "Field value (string, number as string, or 'true'/'false')." },
            },
            required: ["value"],
            additionalProperties: false,
          },
        },
        submit: {
          type: "boolean",
          description: "If true, submits the closest form or presses Enter after filling.",
        },
        skipPageEffect: {
          type: "boolean",
          description: "Skip post-submit page state settle.",
        },
        agentName: { type: "string", description: "Optional agent label shown on cursor." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "javascript_tool",
    description:
      "Execute JavaScript inside the target page context (supports expressions, IIFEs, multi-statement blocks with return, and top-level await; bypasses CSP via Chrome Debugger). Programmatic clicks/focus automatically move the live My Chrome cursor!",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer", description: "Target tab ID." },
        code: {
          type: "string",
          description: "JavaScript expression, IIFE, or async function body to evaluate in the page.",
        },
        agentName: { type: "string", description: "Optional agent label shown on overlay." },
      },
      required: ["code"],
      additionalProperties: false,
    },
  },
  {
    name: "read_console_messages",
    description: "Read browser console messages/errors captured on a tab (with optional regex filter).",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer", description: "Target tab ID." },
        pattern: { type: "string", description: "Optional regex filter pattern." },
        onlyErrors: { type: "boolean", description: "Only return errors/exceptions." },
        clear: { type: "boolean", description: "Clear buffer after reading." },
        limit: { type: "integer", description: "Max entries to return (default 100)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "read_network_requests",
    description: "Read captured XHR/fetch/document network requests on a tab (with optional URL regex filter).",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer", description: "Target tab ID." },
        urlPattern: { type: "string", description: "Optional regex pattern for request URLs." },
        clear: { type: "boolean", description: "Clear buffer after reading." },
        limit: { type: "integer", description: "Max entries to return (default 100)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "resize_window",
    description: "Resize the Chrome window hosting the target tab.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer", description: "Target tab ID." },
        width: { type: "integer", minimum: 320, maximum: 7680 },
        height: { type: "integer", minimum: 240, maximum: 4320 },
      },
      required: ["width", "height"],
      additionalProperties: false,
    },
  },
  {
    name: "batch_actions",
    description:
      "FASTEST PRIMARY TOOL: Run an entire multi-step browser flow in ONE single call (optionally opening a new tab via 'openUrl' first, then running wait_for, click, type, key, form_input, scroll, navigate, and js steps!). Every action accepts 'ref', CSS 'selector', OR semantic 'query' directly — so you can open a site, wait for an input, type, and press Enter in 1 call instead of 4!",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer", description: "Target tab ID (omit when passing openUrl to open a new tab)." },
        openUrl: {
          type: "string",
          description: "Optional URL to open in a new My Chrome tab (or navigate tabId if tabId is also passed) before running actions.",
        },
        active: {
          type: "boolean",
          description: "When openUrl opens a new tab, whether to focus it (default true).",
        },
        skipPageEffect: {
          type: "boolean",
          description: "Skip final post-batch page state diff when not needed.",
        },
        agentName: { type: "string", description: "Optional agent label shown on cursor." },
        actions: {
          type: "array",
          minItems: 1,
          maxItems: 50,
          items: {
            type: "object",
            properties: {
              type: {
                type: "string",
                enum: [
                  "left_click",
                  "right_click",
                  "double_click",
                  "triple_click",
                  "hover",
                  "type",
                  "key",
                  "form_input",
                  "scroll",
                  "scroll_to",
                  "wait",
                  "wait_for",
                  "navigate",
                  "js",
                  "upload_file",
                ],
              },
              ref: { type: "string" },
              selector: { type: "string", description: "CSS selector target (no prior find needed)." },
              query: { type: "string", description: "Semantic text/label/placeholder target." },
              coordinate: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 },
              text: { type: "string" },
              value: { type: "string", description: "Field value (string, number as string, or 'true'/'false')." },
              files: {
                type: "array",
                items: { type: "string" },
                description: "Local file paths for type: 'upload_file'.",
              },
              filePath: {
                type: "string",
                description: "Single local file path for type: 'upload_file'.",
              },
              submit: { type: "boolean" },
              url: { type: "string" },
              code: { type: "string", description: "JavaScript code for type: 'js'." },
              state: { type: "string", enum: ["visible", "hidden"] },
              timeoutMs: { type: "integer" },
              optional: { type: "boolean", description: "For wait_for: continue batch instead of throwing on timeout." },
              modifiers: { type: "array", items: { type: "string" } },
              scrollDirection: { type: "string", enum: ["up", "down", "left", "right"] },
              scrollAmount: { type: "number" },
              duration: { type: "number" },
            },
            required: ["type"],
            additionalProperties: false,
          },
        },
      },
      required: ["actions"],
      additionalProperties: false,
    },
  },
  {
    name: "upload_file",
    description:
      "Attach one or more local files to an <input type='file'> element (including hidden or Shadow DOM inputs like YouTube Studio) via Chrome Debugger DOM.setFileInputFiles — bypasses OS file picker dialogs completely. Pass local Windows/POSIX paths in 'files' or single 'filePath'.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer", description: "Target tab ID." },
        files: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          description: "Array of absolute local file paths to attach to the <input type='file'>.",
        },
        filePath: {
          type: "string",
          description: "Convenience single local file path (alternative to 'files').",
        },
        ref: {
          type: "string",
          description: "Optional element ref ID (from read_page/find) pointing to the file input or its container.",
        },
        selector: {
          type: "string",
          description: "Optional CSS selector for the <input type='file'> (pierces open Shadow DOM and same-origin iframes).",
        },
        query: {
          type: "string",
          description: "Optional semantic label/aria-label/accept query to pick a specific file input.",
        },
        agentName: { type: "string", description: "Optional agent label shown on cursor." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bulk_screenshots",
    description:
      "Capture lightweight screenshots of ALL open Chrome tabs (or a specified list of tabIds) sequentially without stealing focus, safely skipping sleeping/restricted tabs and returning a viewable imageUrl for every captured tab.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        tabIds: {
          type: "array",
          items: { type: "integer" },
          description: "Optional specific tab IDs to capture. If omitted, captures all open controllable tabs.",
        },
        maxTabs: {
          type: "integer",
          minimum: 1,
          maximum: 20,
          description: "Maximum number of tabs to capture in one call (default 10).",
        },
        quality: {
          type: "integer",
          minimum: 10,
          maximum: 100,
          description: "JPEG quality 10-100 (default 35 for lightweight tunnel-safe bulk delivery).",
        },
        maxWidth: {
          type: "integer",
          minimum: 240,
          maximum: 1920,
          description: "Auto-scale each screenshot down to this max width in pixels (default 640).",
        },
        format: {
          type: "string",
          enum: ["jpeg", "png"],
          description: "Image format (default 'jpeg').",
        },
      },
      additionalProperties: false,
    },
  },
];

function validateAndResolveUploadTarget(target) {
  const rawList = [];
  if (Array.isArray(target?.files)) {
    for (const f of target.files) {
      if (typeof f === "string" && f.trim()) rawList.push(f.trim());
    }
  } else if (typeof target?.files === "string" && target.files.trim()) {
    rawList.push(target.files.trim());
  }
  if (typeof target?.filePath === "string" && target.filePath.trim()) {
    rawList.push(target.filePath.trim());
  }
  if (rawList.length === 0) {
    throw new Error("upload_file requires 'files' (array of local file paths) or 'filePath'.");
  }
  const resolved = rawList.map((p) => {
    const abs = path.resolve(p);
    if (!fs.existsSync(abs)) {
      throw new Error(`upload_file path does not exist on disk: ${abs}`);
    }
    const stat = fs.statSync(abs);
    if (!stat.isFile()) {
      throw new Error(`upload_file path is not a regular file: ${abs}`);
    }
    return abs;
  });
  return { ...target, files: resolved };
}

function normalizeToolArgs(name, rawArgs) {
  const args = rawArgs && typeof rawArgs === "object" ? { ...rawArgs } : {};
  if (name === "upload_file" || (name === "computer" && args.action === "upload_file")) {
    return validateAndResolveUploadTarget(args);
  }
  if (name === "batch_actions" && Array.isArray(args.actions)) {
    args.actions = args.actions.map((act) =>
      act && act.type === "upload_file" ? validateAndResolveUploadTarget(act) : act
    );
  }
  return args;
}

// Strict outer per-tool timeout ceiling (< 20s) so MCP calls NEVER hang with DEADLINE_EXCEEDED.
const MCP_OUTER_TIMEOUTS_MS = {
  // The extension gets ~1.9s less than this (bridge + hub margins), i.e. ~8s: Chrome can be slow just after sleep.
  tabs_context: 10000,
  tabs_activate: 5000,
  tabs_close: 5000,
  resize_window: 5000,
  find: 8500,
  read_page: 8500,
  get_page_text: 8500,
  read_console_messages: 6500,
  read_network_requests: 6500,
  form_input: 12000,
  upload_file: 12000,
  navigate: 14000,
  tabs_create: 14500,
  computer: 15000,
  javascript_tool: 15000,
  bulk_screenshots: 17000,
  batch_actions: 17500,
};

function runWithOuterTimeout(toolName, promise, limitMs) {
  const capMs = Math.max(1500, Math.min(Number(limitMs) || 15000, 17800));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const structured = {
        ok: false,
        error: "TOOL_TIMEOUT",
        timedOut: true,
        retryable: true,
        tool: toolName,
        timeoutMs: capMs,
        message: `Tool "${toolName}" exceeded ${capMs}ms safety limit and returned early to prevent DEADLINE_EXCEEDED.`,
      };
      const err = new Error(structured.message);
      err.structured = structured;
      reject(err);
    }, capMs);
    timer.unref?.();
    Promise.resolve(promise).then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

export function createMcpServer(bridge) {
  const server = new Server(
    {
      name: "my-chrome",
      version: "1.2.2",
    },
    {
      capabilities: {
        tools: {},
      },
    }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return { tools: TOOLS };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    try {
      if (!bridge.clientName) {
        const info = server.getClientVersion?.();
        bridge.clientName = `local:${info?.name || "unknown"}`;
      }
      const normalizedArgs = normalizeToolArgs(name, args);
      const outerMs = MCP_OUTER_TIMEOUTS_MS[name] || 15000;
      const result = await runWithOuterTimeout(
        name,
        bridge.call(name, normalizedArgs, Math.max(1200, outerMs - 400)),
        outerMs
      );

      const baseUrl = getCurrentPublicBaseUrl();

      if (name === "bulk_screenshots" && result && Array.isArray(result.screenshots)) {
        const imageBlocks = [];
        const tabsOutput = [];

        for (const s of result.screenshots) {
          if (typeof s.base64 === "string" && s.base64.length > 0) {
            let imageUrl = null;
            try {
              const saved = saveScreenshot({
                tabId: s.tabId,
                base64: s.base64,
                mimeType: s.mimeType || "image/jpeg",
              });
              imageUrl = `${baseUrl}/screenshots/${saved.filename}`;
            } catch {
              // continue even if disk write fails
            }

            imageBlocks.push({
              type: "image",
              data: s.base64,
              mimeType: s.mimeType || "image/jpeg",
            });

            tabsOutput.push({
              imageIndex: imageBlocks.length,
              tabId: s.tabId,
              title: s.title || "",
              url: s.url || "",
              bytesApprox: s.bytesApprox,
              imageUrl,
            });
          } else {
            tabsOutput.push({
              tabId: s.tabId,
              title: s.title || "",
              url: s.url || "",
              skipped: Boolean(s.skipped),
              reason: s.reason || undefined,
              error: s.error || undefined,
            });
          }
        }

        const skippedList = Array.isArray(result.skipped) ? result.skipped : [];
        for (const sk of skippedList) {
          tabsOutput.push({
            tabId: sk.tabId,
            title: sk.title || "",
            url: sk.url || "",
            skipped: true,
            reason: sk.reason || "Skipped",
          });
        }

        const summary = {
          ok: true,
          count: imageBlocks.length,
          skippedCount: skippedList.length,
          failedCount: result.screenshots.filter((s) => !s.base64 && !s.skipped).length,
          totalBytes: result.totalBytes || 0,
          skipped: skippedList,
          tabs: tabsOutput,
        };

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(summary, null, 2),
            },
            ...imageBlocks,
          ],
        };
      }

      if (name === "computer" && args?.action === "screenshot" && result) {
        if (typeof result.base64 === "string" && result.base64.length > 0) {
          const { base64, mimeType, ...meta } = result;
          let imageUrl = null;
          try {
            const saved = saveScreenshot({
              tabId: meta.tabId,
              base64,
              mimeType: mimeType || "image/jpeg",
            });
            imageUrl = `${baseUrl}/screenshots/${saved.filename}`;
          } catch {
            // ignore
          }
          return {
            content: [
              {
                type: "image",
                data: base64,
                mimeType: mimeType || "image/jpeg",
              },
              {
                type: "text",
                text: JSON.stringify({ ...meta, imageUrl }, null, 2),
              },
            ],
          };
        }

        // Cleanly return skipped or per-tab error metadata without crashing
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      }

      return {
        content: [
          {
            type: "text",
            text: typeof result === "string" ? result : JSON.stringify(result),
          },
        ],
      };
    } catch (err) {
      const text =
        err && typeof err === "object" && err.structured
          ? JSON.stringify(err.structured)
          : err instanceof Error
            ? err.message
            : String(err);
      return {
        isError: true,
        content: [
          {
            type: "text",
            text,
          },
        ],
      };
    }
  });

  return server;
}
