const DEFAULT_SETTINGS = {
  enabled: true,
  tunnelProvider: "local", // "local" (this computer only) | "tailscale" (permanent HTTPS Funnel) | "cloudflare" | "serveo"
  port: 18923,
  controlMode: "all", // "all" = full seamless Chrome access; "smart" = Gemini group + shared tabs only
  autoShareOnSidePanel: true,
  trustedCdpMode: true,
  cursorSpeed: "turbo", // "turbo" (Float-speed non-blocking) | "fast" | "instant" | "normal"
  showOverlay: true,
  _turboV2: true,
};

let settings = { ...DEFAULT_SETTINGS };
let ws = null;
let wsConnected = false;
let reconnectTimer = null;
let reconnectAttempt = 0;
let pingTimer = null;
let sidePanelBroadcastTimer = null;
let mcpClientsCount = 0;
let paused = false;
let agentGroupId = null;

const sharedTabIds = new Set();
const sidePanelPorts = new Set();
let sidePanelAutoSharedTabId = null;

const attachedDebuggerTabs = new Set();
const activeNativeDialogs = new Map(); // tabId -> { type, message, at }
const injectedTabs = new Set();
const consoleLogs = new Map(); // tabId -> Array
const networkLogs = new Map(); // tabId -> Array
const networkReqIndex = new Map(); // tabId -> Map<requestId, entry> (O(1) response lookup)
const tabAgentLabels = new Map(); // tabId -> string
const clientLastTabMap = new Map(); // clientId -> tabId
const tabUsers = new Map(); // tabId -> { clientId, at } (which AI used the tab last)
const TAB_IN_USE_MS = 5 * 60 * 1000;

function rememberClientTab(clientId, tabId) {
  if (!clientId) return;
  clientLastTabMap.set(clientId, tabId);
  tabUsers.set(tabId, { clientId, at: Date.now() });
}

// Several AIs may work at once: true when a different, still active AI is using this tab
function isUsedByAnotherClient(tabId, clientId) {
  const user = tabUsers.get(tabId);
  return Boolean(user && user.clientId !== clientId && Date.now() - user.at < TAB_IN_USE_MS);
}
const tabLocks = new Map(); // tabId -> Promise chain
const actionFeed = [];

const MAX_LOG_ENTRIES = 500;
const MAX_FEED_ENTRIES = 80;

const RESTRICTED_PREFIXES = [
  "chrome://",
  "chrome-extension://",
  "edge://",
  "about:",
  "devtools://",
  "view-source:",
  "https://chrome.google.com/webstore",
  "https://chromewebstore.google.com",
];

const INTERNAL_SCREENSHOT_PREFIXES = [
  "chrome://",
  "chrome-extension://",
  "edge://",
  "about:",
  "devtools://",
];

function isRestrictedUrl(url) {
  if (!url) return false;
  return RESTRICTED_PREFIXES.some((prefix) => url.startsWith(prefix));
}

function getScreenshotSkipInfo(tab, fallbackTabId = null) {
  if (!tab) {
    return {
      tabId: fallbackTabId,
      title: "",
      url: "",
      skipped: true,
      reason: "Tab no longer exists",
    };
  }
  const url = String(tab.pendingUrl || tab.url || "");
  const title = tab.title || "";
  if (
    !url ||
    INTERNAL_SCREENSHOT_PREFIXES.some((prefix) => url.startsWith(prefix)) ||
    isRestrictedUrl(url)
  ) {
    return {
      tabId: tab.id,
      title,
      url,
      skipped: true,
      reason: "Restricted Chrome internal page",
    };
  }
  if (tab.discarded === true) {
    return {
      tabId: tab.id,
      title,
      url,
      skipped: true,
      reason: "Tab is sleeping/discarded",
    };
  }
  return null;
}

function withTimeout(promise, ms, label = "Operation timed out") {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} (${ms}ms)`)), ms);
    promise.then(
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

function normalizeUrl(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "about:blank";
  if (
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ||
    trimmed.startsWith("about:") ||
    trimmed.startsWith("data:")
  ) {
    return trimmed;
  }
  return `https://${trimmed}`;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// Self-releasing per-tab lock: a hung call can NEVER poison subsequent calls on the same tab.
function withTabLock(tabId, fn, maxHoldMs = 16500) {
  const key = tabId ?? "__global__";
  const prev = tabLocks.get(key) || Promise.resolve();
  const runGuarded = () =>
    withTimeout(Promise.resolve().then(fn), maxHoldMs, "Tab action timed out");
  const next = prev.then(runGuarded, runGuarded);
  const cleanup = next.finally(() => {
    if (tabLocks.get(key) === cleanup) {
      tabLocks.delete(key);
    }
  });
  tabLocks.set(key, cleanup);
  return next;
}

let settingsReadyPromise = null;

function loadSettings() {
  if (settingsReadyPromise) return settingsReadyPromise;
  settingsReadyPromise = (async () => {
    try {
      const stored = await chrome.storage.local.get("agySettings");
      if (stored?.agySettings && typeof stored.agySettings === "object") {
        const raw = stored.agySettings;
        // One-time upgrade of legacy default "fast" to Float-speed "turbo"
        const upgradedSpeed =
          !raw._turboV2 && (!raw.cursorSpeed || raw.cursorSpeed === "fast")
            ? "turbo"
            : raw.cursorSpeed || "turbo";
        settings = { ...DEFAULT_SETTINGS, ...raw, cursorSpeed: upgradedSpeed, _turboV2: true };
        if (!raw._turboV2) {
          chrome.storage.local.set({ agySettings: settings }).catch(() => {});
        }
      }
    } catch {
      // ignore
    }
    return settings;
  })();
  return settingsReadyPromise;
}

async function saveSettings(patch) {
  settings = { ...settings, ...patch };
  try {
    await chrome.storage.local.set({ agySettings: settings });
  } catch {
    // ignore
  }
}

function pushFeed(entry) {
  const ts = Date.now();
  queueMicrotask(() => {
    actionFeed.unshift({
      id: crypto.randomUUID(),
      ts,
      ...entry,
    });
    if (actionFeed.length > MAX_FEED_ENTRIES) {
      actionFeed.length = MAX_FEED_ENTRIES;
    }
    broadcastSidePanelState(false);
  });
}

let legacyGroupsMigrated = false;

async function migrateLegacyTabGroups() {
  if (legacyGroupsMigrated) return;
  legacyGroupsMigrated = true;
  try {
    for (const oldTitle of ["Antigravity", "Gemini"]) {
      const legacyGroups = await chrome.tabGroups.query({ title: oldTitle });
      for (const grp of legacyGroups) {
        await chrome.tabGroups
          .update(grp.id, { title: "My Chrome", color: "orange" })
          .catch(() => {});
        if (agentGroupId === null) agentGroupId = grp.id;
      }
    }
  } catch {
    // ignore
  }
}

async function getAgentGroupId() {
  if (!legacyGroupsMigrated) await migrateLegacyTabGroups();
  // O(1) RAM cache invalidated via chrome.tabGroups.onRemoved — 0ms per tool call!
  if (agentGroupId !== null) {
    return agentGroupId;
  }
  try {
    const groups = await chrome.tabGroups.query({ title: "My Chrome" });
    if (groups.length > 0) {
      agentGroupId = groups[0].id;
      return agentGroupId;
    }
  } catch {
    // ignore
  }
  return null;
}

if (chrome.tabGroups?.onRemoved) {
  chrome.tabGroups.onRemoved.addListener((group) => {
    if (group && group.id === agentGroupId) {
      agentGroupId = null;
    }
  });
}

// One at a time: two AIs opening their first tab at the same moment would otherwise each create a group
let agentGroupQueue = Promise.resolve();
function addTabsToAgentGroup(tabIds) {
  agentGroupQueue = agentGroupQueue.then(() => groupAgentTabs(tabIds));
  return agentGroupQueue;
}

async function groupAgentTabs(tabIds) {
  if (!tabIds || tabIds.length === 0) return null;
  try {
    const existingGroupId = await getAgentGroupId();
    if (existingGroupId !== null) {
      const added = await chrome.tabs.group({ groupId: existingGroupId, tabIds }).then(
        () => true,
        () => false
      );
      if (added) return existingGroupId;
      // The group was closed a moment ago: start a new one
      agentGroupId = null;
    }
    const newGroupId = await chrome.tabs.group({ tabIds });
    await chrome.tabGroups.update(newGroupId, {
      title: "My Chrome",
      color: "orange",
      collapsed: false,
    });
    agentGroupId = newGroupId;
    return newGroupId;
  } catch {
    return null;
  }
}

async function getActiveTabInCurrentWindow() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab || null;
}

function isTabControllable(tab, groupId) {
  if (!tab) return false;
  if (settings.controlMode === "all") return true;
  if (groupId !== null && tab.groupId === groupId) return true;
  if (sharedTabIds.has(tab.id)) return true;
  if (
    sidePanelPorts.size > 0 &&
    settings.autoShareOnSidePanel &&
    tab.id === sidePanelAutoSharedTabId
  ) {
    return true;
  }
  return false;
}

function formatTabInfo(tab, groupId) {
  return {
    tabId: tab.id,
    windowId: tab.windowId,
    title: tab.title || "",
    url: tab.url || tab.pendingUrl || "",
    active: Boolean(tab.active),
    inAgentGroup: groupId !== null && tab.groupId === groupId,
    shared: sharedTabIds.has(tab.id) || tab.id === sidePanelAutoSharedTabId,
    autoShared: tab.id === sidePanelAutoSharedTabId,
    debuggerAttached: attachedDebuggerTabs.has(tab.id),
    agentName: tabAgentLabels.get(tab.id) || null,
    favIconUrl: tab.favIconUrl || "",
  };
}

async function buildSidePanelState() {
  const groupId = await getAgentGroupId();
  const allTabs = await chrome.tabs.query({});
  const activeTab = await getActiveTabInCurrentWindow();
  const managedTabs = allTabs
    .filter(
      (t) =>
        (groupId !== null && t.groupId === groupId) ||
        sharedTabIds.has(t.id) ||
        (sidePanelPorts.size > 0 && t.id === sidePanelAutoSharedTabId)
    )
    .map((t) => formatTabInfo(t, groupId));

  return {
    type: "SP_STATE",
    wsConnected,
    mcpClientsCount,
    paused,
    settings,
    activeTab: activeTab ? formatTabInfo(activeTab, groupId) : null,
    managedTabs,
    totalChromeTabs: allTabs.length,
    actionFeed: actionFeed.slice(0, 40),
  };
}

async function flushSidePanelState() {
  sidePanelBroadcastTimer = null;
  if (sidePanelPorts.size === 0) return;
  const state = await buildSidePanelState();
  for (const port of sidePanelPorts) {
    try {
      port.postMessage(state);
    } catch {
      sidePanelPorts.delete(port);
    }
  }
}

function broadcastSidePanelState(immediate = false) {
  if (sidePanelPorts.size === 0) return;
  if (immediate) {
    clearTimeout(sidePanelBroadcastTimer);
    flushSidePanelState();
    return;
  }
  if (sidePanelBroadcastTimer) return;
  sidePanelBroadcastTimer = setTimeout(flushSidePanelState, 80);
}

// =========================================================================
// WebSocket Hub Connection & MV3 Keepalive
// =========================================================================

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  const delays = [200, 500, 1000, 2000, 4000];
  const delay = delays[Math.min(reconnectAttempt, delays.length - 1)];
  reconnectAttempt++;
  reconnectTimer = setTimeout(() => {
    connectWebSocket();
  }, delay);
}

let lastPongAt = 0;
let wsGeneration = 0;
const activeRpcIds = new Set(); // tracks in-flight RPC IDs to prevent reconnect storms mid-task

function isSocketAliveForGen(gen) {
  return Boolean(ws && ws.readyState === WebSocket.OPEN && wsGeneration === gen);
}

function touchMv3KeepAlive() {
  try {
    chrome.runtime.getPlatformInfo(() => {});
  } catch {
    // ignore
  }
}

function stopPing() {
  clearInterval(pingTimer);
  pingTimer = null;
}

// Hardened MV3 service worker keep-alive: lightweight ping/pong every 18s + Chrome API touch
// so the MV3 service worker never sleeps mid-task, without false-positive disconnects.
function startPing() {
  stopPing();
  lastPongAt = Date.now();
  pingTimer = setInterval(() => {
    touchMv3KeepAlive();
    if (ws && ws.readyState === WebSocket.OPEN) {
      const silentMs = lastPongAt ? Date.now() - lastPongAt : 0;
      const staleLimitMs = activeRpcIds.size > 0 ? 60000 : 45000;
      if (silentMs > staleLimitMs) {
        try {
          ws.close(4001, "heartbeat-timeout");
        } catch {
          // ignore
        }
        return;
      }
      try {
        ws.send(JSON.stringify({ type: "ping", ts: Date.now() }));
      } catch {
        try {
          ws.close(4002, "send-failed");
        } catch {
          // ignore
        }
      }
    }
  }, 18000);
}

function updateActionBadge() {
  chrome.action.setBadgeText({ text: "" }).catch(() => {});
}

function disconnectWebSocket() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  stopPing();
  if (ws) {
    const old = ws;
    ws = null;
    try {
      old.close(1000, "disabled");
    } catch {
      // ignore
    }
  }
  wsConnected = false;
  mcpClientsCount = 0;
  updateActionBadge();
}

let connectInFlight = null;

function connectWebSocket(force = false) {
  // Never spawn overlapping connects or tear down an open socket while an RPC is running.
  if (ws && ws.readyState === WebSocket.OPEN) {
    if (!force || activeRpcIds.size > 0) return Promise.resolve();
  }
  if (connectInFlight && !force) return connectInFlight;
  const p = (async () => {
    try {
      await connectWebSocketInner(force);
    } finally {
      if (connectInFlight === p) connectInFlight = null;
    }
  })();
  connectInFlight = p;
  return p;
}

const NATIVE_HOST_NAME = "com.gemini.chrome_hub";
let nativeLaunchInFlight = null;
let lastNativeLaunchAt = 0;

function ensureHubViaNativeHost(force = false) {
  if (!settings.enabled || !chrome.runtime?.sendNativeMessage) {
    return Promise.resolve(false);
  }
  if (nativeLaunchInFlight) return nativeLaunchInFlight;
  const now = Date.now();
  if (!force && now - lastNativeLaunchAt < 8000) {
    return Promise.resolve(false);
  }
  lastNativeLaunchAt = now;
  nativeLaunchInFlight = new Promise((resolve) => {
    try {
      chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, { action: "ensure_hub" }, (res) => {
        if (chrome.runtime.lastError) {
          resolve(false);
          return;
        }
        resolve(Boolean(res?.ok));
      });
    } catch {
      resolve(false);
    }
  }).finally(() => {
    nativeLaunchInFlight = null;
  });
  return nativeLaunchInFlight;
}

async function probeHubHealth(timeoutMs = 1500) {
  try {
    const probe = await fetch(`http://127.0.0.1:${settings.port}/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    return probe.ok;
  } catch {
    return false;
  }
}

async function connectWebSocketInner(force = false) {
  await loadSettings();
  if (!settings.enabled) {
    disconnectWebSocket();
    return;
  }
  if (force && ws) {
    if (ws.readyState === WebSocket.OPEN && activeRpcIds.size > 0) {
      return;
    }
    try {
      ws.close();
    } catch {
      // ignore
    }
    ws = null;
  }

  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  // Silently check if local hub is reachable; if offline, auto-launch it instantly via Chrome Native Messaging!
  let hubUp = await probeHubHealth(1500);
  if (!hubUp && settings.enabled) {
    const launched = await ensureHubViaNativeHost(force);
    if (launched) {
      hubUp = await probeHubHealth(2000);
    }
  }
  if (!hubUp) {
    scheduleReconnect();
    return;
  }

  if (!settings.enabled) return;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  const url = `ws://127.0.0.1:${settings.port}/ws?role=extension`;
  let socket;
  try {
    socket = new WebSocket(url);
  } catch {
    scheduleReconnect();
    return;
  }

  ws = socket;

  socket.addEventListener("open", () => {
    if (ws !== socket) {
      // Orphaned duplicate socket — close it so the hub doesn't swap connections.
      try {
        socket.close(1000, "duplicate");
      } catch {
        // ignore
      }
      return;
    }
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    wsConnected = true;
    wsGeneration++;
    reconnectAttempt = 0;
    lastPongAt = Date.now();
    startPing();
    touchMv3KeepAlive();
    const manifest = chrome.runtime.getManifest();
    socket.send(
      JSON.stringify({
        type: "extension_hello",
        version: manifest.version,
        extensionId: chrome.runtime.id,
        browser: "Chrome",
        supportsRpcAck: true,
      })
    );
    updateActionBadge();
    broadcastSidePanelState(true);
  });

  socket.addEventListener("message", (event) => {
    lastPongAt = Date.now();
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }

    if (msg.type === "hub_status" || msg.type === "pong") {
      if (typeof msg.mcpClients === "number") {
        mcpClientsCount = msg.mcpClients;
        broadcastSidePanelState(false);
      }
      return;
    }

    if (msg.type === "ping") {
      touchMv3KeepAlive();
      try {
        socket.send(JSON.stringify({ type: "pong", ts: Date.now() }));
      } catch {
        // ignore
      }
      return;
    }

    if (msg.type === "mcp_client_closed" && msg.clientId) {
      clientLastTabMap.delete(msg.clientId);
      for (const [tid, user] of tabUsers.entries()) {
        if (user.clientId === msg.clientId || user.clientId.startsWith(`${msg.clientId}:`)) tabUsers.delete(tid);
      }
      if (activeRpcIds.size === 0 && overlayActiveTabs.size > 0) {
        scheduleOverlayFinish(OVERLAY_FINISH_IDLE_MS);
      }
      return;
    }

    if (msg.type === "rpc_request" && msg.id && msg.tool) {
      // Send immediate ACK synchronously and yield a macrotask so the ACK frame flushes
      // BEFORE batch_actions or any tool executes DOM/click/wait steps!
      const reqGen = wsGeneration;
      try {
        socket.send(JSON.stringify({ type: "rpc_ack", id: msg.id, tool: msg.tool, ts: Date.now() }));
      } catch {
        // ignore
      }
      touchMv3KeepAlive();
      queueMicrotask(() => {
        handleRpcRequest(msg, reqGen);
      });
    }
  });

  socket.addEventListener("close", (ev) => {
    if (ws === socket) {
      wsGeneration++;
      ws = null;
      wsConnected = false;
      mcpClientsCount = 0;
      stopPing();
      updateActionBadge();
      broadcastSidePanelState(true);
      if (overlayActiveTabs.size > 0) {
        finishActiveOverlays("Finished", 900);
      }
      // Hub replaced us with a newer socket from this same extension — wait briefly before checking,
      // and avoid reconnect storms if another socket already opened.
      if (ev && ev.code === 4000) {
        if (settings.enabled && !reconnectTimer) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            if (!ws && settings.enabled) connectWebSocket(false);
          }, 400);
        }
        return;
      }
      if (settings.enabled) {
        scheduleReconnect();
      }
    }
  });

  socket.addEventListener("error", () => {
    // close handler cleans up and retries
  });
}

function sendRpcResponse(id, ok, result, error) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(
    JSON.stringify({
      type: "rpc_response",
      id,
      ok,
      result,
      error,
    })
  );
}

// =========================================================================
// Content Script & Overlay Helpers
// =========================================================================

const contentScriptInjectInFlight = new Map(); // tabId -> Promise

async function ensureContentScripts(tabId) {
  if (injectedTabs.has(tabId)) return;
  if (contentScriptInjectInFlight.has(tabId)) {
    return contentScriptInjectInFlight.get(tabId);
  }
  const p = (async () => {
    const tab = await chrome.tabs.get(tabId);
    if (!tab) throw new Error(`Tab ${tabId} does not exist.`);
    if (isRestrictedUrl(tab.url)) {
      throw new Error(
        `Cannot control restricted Chrome page (${tab.url}). Navigate to a regular http(s) URL first.`
      );
    }
    try {
      await withTimeout(chrome.tabs.sendMessage(tabId, { type: "AGY_PING" }, { frameId: 0 }), 1500, "AGY_PING");
      injectedTabs.add(tabId);
      return;
    } catch {
      await withTimeout(
        chrome.scripting.executeScript({
          target: { tabId, frameIds: [0] },
          files: ["content/overlay.js", "content/dom_engine.js"],
          // Without this Chrome waits until the page has finished loading, which on a slow connection takes too long
          injectImmediately: true,
        }),
        3000,
        "The page has not started to load yet (slow internet or site). Use the wait action, then try again"
      );
      injectedTabs.add(tabId);
    }
  })();
  contentScriptInjectInFlight.set(tabId, p);
  try {
    await p;
  } finally {
    if (contentScriptInjectInFlight.get(tabId) === p) {
      contentScriptInjectInFlight.delete(tabId);
    }
  }
}

function messageTimeoutFor(message) {
  if (message?.type === "DOM_WAIT_FOR") {
    const req = Number(message.timeoutMs) || 6000;
    return Math.max(2000, Math.min(req + 1500, 11500));
  }
  return 5500;
}

async function sendTabMessage(tabId, message) {
  const dlg = activeNativeDialogs.get(tabId);
  if (dlg && Date.now() - dlg.at < 60000) {
    throw new Error(
      `Page has an open native browser dialog (${dlg.type}: "${dlg.message || ""}"). Dismiss it in Chrome first.`
    );
  }
  const msgTimeout = messageTimeoutFor(message);
  await ensureContentScripts(tabId);
  try {
    return await withTimeout(
      chrome.tabs.sendMessage(tabId, message, { frameId: 0 }),
      msgTimeout,
      `Tab message ${message?.type || ""} timed out`
    );
  } catch (err) {
    if (/timed out/i.test(String(err?.message || ""))) throw err;
    // Tab may have navigated; if currently mid-unload/loading, wait briefly for commit before re-injecting
    injectedTabs.delete(tabId);
    const curTab = await chrome.tabs.get(tabId).catch(() => null);
    if (curTab?.status === "loading") {
      await waitForTabLoad(tabId, { timeoutMs: 450, settleMs: 30, settleAfterCompleteMs: 20 }).catch(() => {});
    }
    await ensureContentScripts(tabId);
    return await withTimeout(
      chrome.tabs.sendMessage(tabId, message, { frameId: 0 }),
      msgTimeout,
      `Tab message ${message?.type || ""} timed out`
    );
  }
}

// =========================================================================
// Cross-Origin Iframe Discovery, Scoped Refs (f<frameId>_ref_N) & Offsets
// =========================================================================

function parseScopedRef(rawRef) {
  if (typeof rawRef !== "string") return { frameId: 0, localRef: rawRef || null };
  const m = /^f(\d+)_(ref_\d+)$/.exec(rawRef.trim());
  if (m) return { frameId: Number(m[1]), localRef: m[2] };
  return { frameId: 0, localRef: rawRef };
}

function formatScopedRef(frameId, localRef) {
  if (!localRef) return localRef;
  return frameId && frameId !== 0 ? `f${frameId}_${localRef}` : localRef;
}

function prefixRefsInTree(tree, frameId) {
  if (!tree || !frameId) return tree;
  return tree.replace(/^(\s*)\[(ref_\d+)\]/gm, `$1[f${frameId}_$2]`);
}

async function ensureFrameDomEngine(tabId, frameId) {
  if (frameId === 0) {
    await ensureContentScripts(tabId);
    return true;
  }
  try {
    await withTimeout(chrome.tabs.sendMessage(tabId, { type: "AGY_PING" }, { frameId }), 1200, "frame ping");
    return true;
  } catch {
    try {
      await withTimeout(
        chrome.scripting.executeScript({
          target: { tabId, frameIds: [frameId] },
          files: ["content/dom_engine.js"],
          injectImmediately: true,
        }),
        2500,
        "frame inject"
      );
      return true;
    } catch {
      return false;
    }
  }
}

async function sendFrameMessage(tabId, frameId, message) {
  if (!frameId || frameId === 0) {
    return await sendTabMessage(tabId, message);
  }
  const ok = await ensureFrameDomEngine(tabId, frameId);
  if (!ok) return null;
  const msgTimeout = Math.min(messageTimeoutFor(message), 4500);
  try {
    return await withTimeout(
      chrome.tabs.sendMessage(tabId, message, { frameId }),
      msgTimeout,
      `Frame message ${message?.type || ""} timed out`
    );
  } catch {
    const retryOk = await ensureFrameDomEngine(tabId, frameId);
    if (!retryOk) return null;
    return await withTimeout(
      chrome.tabs.sendMessage(tabId, message, { frameId }),
      msgTimeout,
      `Frame message ${message?.type || ""} timed out`
    ).catch(() => null);
  }
}

// Discover visible cross-origin (or sandboxed opaque-origin) child frames — e.g. Gmail dynamic emails.
// Fast path uses chrome.webNavigation.getAllFrames (~2ms) before falling back to executeScript!
async function getCrossOriginChildFrames(tabId) {
  try {
    if (chrome.webNavigation?.getAllFrames) {
      const frames = await withTimeout(chrome.webNavigation.getAllFrames({ tabId }), 800, "getAllFrames");
      if (Array.isArray(frames)) {
        const topFrame = frames.find((f) => f.frameId === 0);
        let topOrigin = "";
        try {
          topOrigin = topFrame?.url ? new URL(topFrame.url).origin : "";
        } catch {
          topOrigin = "";
        }
        const candidates = frames.filter((f) => {
          if (!f || f.frameId === 0 || f.errorOccurred) return false;
          const u = String(f.url || "");
          if (!u || u === "about:blank") return false;
          if (u.startsWith("about:srcdoc") || u.startsWith("data:")) return true;
          try {
            const orig = new URL(u).origin;
            return orig !== topOrigin || orig === "null";
          } catch {
            return true;
          }
        });
        if (candidates.length === 0) return [];
      }
    }
  } catch {
    // fall through to executeScript probe
  }

  try {
    const results = await withTimeout(
      chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: () => {
          if (window === window.top) return null;
          let isCrossOriginChild = false;
          try {
            void window.top.document;
          } catch {
            isCrossOriginChild = true;
          }
          if (!isCrossOriginChild) return null;
          const w = window.innerWidth || 0;
          const h = window.innerHeight || 0;
          // Ignore tiny 0x0 / tracking pixel iframes
          if (w < 20 || h < 20) return null;
          return {
            href: window.location.href || "",
            title: document.title || "",
            width: w,
            height: h,
          };
        },
      }),
      1500,
      "frame discovery"
    );
    return (results || [])
      .filter((r) => r && r.frameId && r.frameId !== 0 && r.result)
      .map((r) => ({ frameId: r.frameId, ...r.result }));
  } catch {
    return [];
  }
}

async function resolveFrameOffsetViaCdp(tabId, frameInfo) {
  const hasCdp = await ensureDebugger(tabId);
  if (!hasCdp) return null;
  try {
    const treeRes = await cdpSend(tabId, "Page.getFrameTree", {}, 2500);
    const targetHref = String(frameInfo?.href || "").split("#")[0];
    if (!targetHref) return null;

    // Build parent chain to matching CDP frame
    function findPath(node, chain = []) {
      const nextChain = [...chain, node.frame];
      const fUrl = String(node.frame?.url || "").split("#")[0];
      if (fUrl && (fUrl === targetHref || fUrl.startsWith(targetHref) || targetHref.startsWith(fUrl))) {
        return nextChain;
      }
      for (const child of node.childFrames || []) {
        const hit = findPath(child, nextChain);
        if (hit) return hit;
      }
      return null;
    }

    const pathNodes = findPath(treeRes?.frameTree);
    if (!pathNodes || pathNodes.length < 2) return null;

    let ox = 0;
    let oy = 0;
    // Sum each ancestor iframe's content box (skip index 0 which is the root frame)
    for (let i = 1; i < pathNodes.length; i++) {
      const owner = await cdpSend(tabId, "DOM.getFrameOwner", { frameId: pathNodes[i].id }, 2000).catch(
        () => null
      );
      if (!owner?.backendNodeId) return null;
      const box = await cdpSend(
        tabId,
        "DOM.getBoxModel",
        { backendNodeId: owner.backendNodeId },
        2000
      ).catch(() => null);
      const quad = box?.model?.content;
      if (!Array.isArray(quad) || quad.length < 2) return null;
      ox += quad[0];
      oy += quad[1];
    }
    return { left: Math.round(ox), top: Math.round(oy) };
  } catch {
    return null;
  }
}

async function resolveFrameViewportOffset(tabId, frameId, frameInfo) {
  if (!frameId || frameId === 0) return { left: 0, top: 0 };
  const topHit = await sendTabMessage(tabId, {
    type: "DOM_FIND_IFRAME_RECT",
    href: frameInfo?.href || "",
    width: frameInfo?.width || 0,
    height: frameInfo?.height || 0,
    title: frameInfo?.title || "",
  }).catch(() => null);
  if (topHit?.ok) {
    return { left: topHit.left, top: topHit.top };
  }
  const cdpHit = await resolveFrameOffsetViaCdp(tabId, frameInfo);
  if (cdpHit) return cdpHit;
  return null;
}

function applyOffsetToResolved(resolved, frameId, offset) {
  const ox = offset?.left || 0;
  const oy = offset?.top || 0;
  return {
    ...resolved,
    frameId,
    offsetResolved: Boolean(offset),
    ref: formatScopedRef(frameId, resolved.ref),
    localRef: resolved.ref,
    center: [Math.round(resolved.center[0] + ox), Math.round(resolved.center[1] + oy)],
    rect: resolved.rect
      ? {
          ...resolved.rect,
          left: Math.round(resolved.rect.left + ox),
          top: Math.round(resolved.rect.top + oy),
        }
      : null,
    clipRect: resolved.clipRect
      ? {
          ...resolved.clipRect,
          x: Math.max(0, Math.round(resolved.clipRect.x + ox)),
          y: Math.max(0, Math.round(resolved.clipRect.y + oy)),
        }
      : null,
  };
}

async function resolveElementAcrossFrames(
  tabId,
  { ref, selector, query, scrollIntoView = true, padding = 0, aimAtText = false } = {}
) {
  const { frameId: explicitFrameId, localRef } = parseScopedRef(ref);

  if (explicitFrameId !== 0) {
    const res = await sendFrameMessage(tabId, explicitFrameId, {
      type: "DOM_RESOLVE_REF",
      ref: localRef,
      selector,
      query,
      scrollIntoView,
      padding,
      aimAtText,
    });
    if (!res || res.error) {
      return { error: res?.error || `Element "${ref}" not found in iframe f${explicitFrameId}.` };
    }
    const offset = await resolveFrameViewportOffset(tabId, explicitFrameId, res.frameInfo);
    return applyOffsetToResolved(res, explicitFrameId, offset);
  }

  // Try top frame first
  const topRes = await sendTabMessage(tabId, {
    type: "DOM_RESOLVE_REF",
    ref: localRef,
    selector,
    query,
    scrollIntoView,
    padding,
    aimAtText,
  });
  if (topRes && !topRes.error) {
    return { ...topRes, frameId: 0, offsetResolved: true, localRef: topRes.ref };
  }

  // If locator used selector/query (not a top-frame ref), search cross-origin child frames too!
  if (!ref && (selector || query)) {
    const childFrames = await getCrossOriginChildFrames(tabId);
    for (const cf of childFrames) {
      const subRes = await sendFrameMessage(tabId, cf.frameId, {
        type: "DOM_RESOLVE_REF",
        selector,
        query,
        scrollIntoView,
        padding,
        aimAtText,
      });
      if (subRes && !subRes.error) {
        const offset = await resolveFrameViewportOffset(tabId, cf.frameId, subRes.frameInfo || cf);
        return applyOffsetToResolved(subRes, cf.frameId, offset);
      }
    }
  }

  return topRes || { error: `Element "${ref || selector || query || "target"}" not found.` };
}

async function readPageMultiFrame(tabId, opts) {
  const { frameId: refFrameId, localRef } = parseScopedRef(opts.refId);
  if (refFrameId !== 0) {
    const sub = await sendFrameMessage(tabId, refFrameId, {
      type: "DOM_READ_PAGE",
      ...opts,
      refId: localRef,
    });
    if (!sub || sub.error) throw new Error(sub?.error || `Frame f${refFrameId} unavailable.`);
    return { ...sub, tree: prefixRefsInTree(sub.tree, refFrameId) };
  }

  const topRes = await sendTabMessage(tabId, {
    type: "DOM_READ_PAGE",
    ...opts,
    refId: localRef,
  });
  if (topRes?.error) throw new Error(topRes.error);
  if (localRef || topRes?.hasCrossOriginFrames === false) return topRes;

  const childFrames = await getCrossOriginChildFrames(tabId);
  if (childFrames.length === 0) return topRes;

  const maxChars = opts.maxChars ?? 10000;
  let usedChars = (topRes.tree || "").length;
  let totalCount = topRes.elementCount || 0;
  let truncated = Boolean(topRes.truncated);
  const sections = topRes.tree ? [topRes.tree] : [];

  const subResults = await Promise.all(
    childFrames.slice(0, 8).map(async (cf) => {
      const remain = Math.max(800, maxChars - usedChars);
      const sub = await sendFrameMessage(tabId, cf.frameId, {
        type: "DOM_READ_PAGE",
        filter: opts.filter || "interactive",
        depth: opts.depth ?? 30,
        maxChars: Math.min(remain, 4000),
        visibleOnly: false,
        backgroundTab: opts.backgroundTab,
      }).catch(() => null);
      return { cf, sub };
    })
  );

  for (const { cf, sub } of subResults) {
    if (!sub || sub.error || !sub.elementCount || !sub.tree) continue;
    let hostLabel = cf.title || "";
    if (!hostLabel && cf.href) {
      try {
        hostLabel = new URL(cf.href).host || cf.href.slice(0, 50);
      } catch {
        hostLabel = cf.href.slice(0, 50);
      }
    }
    const header = `\n--- [iframe f${cf.frameId}${hostLabel ? `: ${hostLabel}` : ""}] ---\n`;
    const prefixed = prefixRefsInTree(sub.tree, cf.frameId);
    if (usedChars + header.length + prefixed.length > maxChars) {
      const avail = maxChars - usedChars - header.length - 40;
      if (avail > 120) {
        sections.push(header + prefixed.slice(0, avail) + "\n... [iframe truncated]");
        totalCount += sub.elementCount;
      }
      truncated = true;
      break;
    }
    sections.push(header + prefixed);
    usedChars += header.length + prefixed.length;
    totalCount += sub.elementCount;
    if (sub.truncated) truncated = true;
  }

  return {
    ...topRes,
    elementCount: totalCount,
    truncated,
    iframeCount: childFrames.length,
    tree: sections.join(""),
  };
}

async function findMultiFrame(tabId, opts) {
  const topRes = await sendTabMessage(tabId, {
    type: "DOM_FIND",
    ...opts,
  });
  if (topRes?.hasCrossOriginFrames === false) return topRes;
  const maxResults = opts.maxResults ?? 12;
  const childFrames = await getCrossOriginChildFrames(tabId);
  if (childFrames.length === 0) return topRes;

  const merged = [...(topRes?.matches || [])];
  const subResults = await Promise.all(
    childFrames.slice(0, 8).map(async (cf) => {
      const sub = await sendFrameMessage(tabId, cf.frameId, {
        type: "DOM_FIND",
        query: opts.query,
        maxResults,
        highlightTop: false,
        backgroundTab: opts.backgroundTab,
      }).catch(() => null);
      if (!sub?.matches?.length) return [];
      const offset = await resolveFrameViewportOffset(tabId, cf.frameId, cf);
      const ox = offset?.left || 0;
      const oy = offset?.top || 0;
      return sub.matches.map((m) => ({
        ...m,
        ref: formatScopedRef(cf.frameId, m.ref),
        frameId: cf.frameId,
        center: [Math.round(m.center[0] + ox), Math.round(m.center[1] + oy)],
        rect: m.rect
          ? { ...m.rect, left: Math.round(m.rect.left + ox), top: Math.round(m.rect.top + oy) }
          : m.rect,
      }));
    })
  );

  for (const list of subResults) merged.push(...list);
  merged.sort((a, b) => (b.score || 0) - (a.score || 0));
  return {
    url: topRes?.url || "",
    title: topRes?.title || "",
    matches: merged.slice(0, maxResults),
  };
}

async function getPageTextMultiFrame(tabId, opts) {
  const maxChars = opts.maxChars ?? 30000;
  const topRes = await sendTabMessage(tabId, {
    type: "DOM_GET_PAGE_TEXT",
    maxChars,
    selector: opts.selector || null,
  });

  // If explicit selector missed on top frame, try cross-origin child frames!
  if (topRes?.error && opts.selector) {
    if (topRes?.hasCrossOriginFrames === false) return topRes;
    const childFrames = await getCrossOriginChildFrames(tabId);
    for (const cf of childFrames.slice(0, 8)) {
      const sub = await sendFrameMessage(tabId, cf.frameId, {
        type: "DOM_GET_PAGE_TEXT",
        maxChars,
        selector: opts.selector,
      }).catch(() => null);
      if (sub && !sub.error && sub.text) {
        return { ...sub, frameId: cf.frameId };
      }
    }
    return topRes;
  }
  if (topRes?.error || opts.selector || topRes?.hasCrossOriginFrames === false) return topRes;

  const childFrames = await getCrossOriginChildFrames(tabId);
  if (childFrames.length === 0) return topRes;

  const subTexts = await Promise.all(
    childFrames.slice(0, 6).map(async (cf) => {
      const sub = await sendFrameMessage(tabId, cf.frameId, {
        type: "DOM_GET_PAGE_TEXT",
        maxChars: Math.min(12000, maxChars),
        selector: null,
      }).catch(() => null);
      return { cf, sub };
    })
  );

  let combined = topRes.text || "";
  let totalChars = topRes.charCount || combined.length;
  let truncated = Boolean(topRes.truncated);

  for (const { cf, sub } of subTexts) {
    const txt = (sub?.text || "").trim();
    if (!txt || txt.length < 4) continue;
    let hostLabel = cf.title || "";
    if (!hostLabel && cf.href) {
      try {
        hostLabel = new URL(cf.href).host || cf.href.slice(0, 40);
      } catch {
        hostLabel = cf.href.slice(0, 40);
      }
    }
    const block = `\n\n--- [iframe f${cf.frameId}${hostLabel ? `: ${hostLabel}` : ""}] ---\n${txt}`;
    totalChars += block.length;
    if (combined.length < maxChars) {
      const remain = maxChars - combined.length;
      if (block.length <= remain) {
        combined += block;
      } else {
        combined += block.slice(0, remain);
        truncated = true;
      }
    } else {
      truncated = true;
    }
  }

  return {
    ...topRes,
    charCount: totalChars,
    truncated,
    text: combined,
  };
}

async function formInputMultiFrame(tabId, fields, submit) {
  const parsed = fields.map((f) => {
    const { frameId, localRef } = parseScopedRef(f.ref);
    return { orig: f, frameId, localField: { ...f, ref: localRef } };
  });

  // Fast batched path (common 98% case): all fields target frame 0 -> ONE single IPC round-trip!
  if (parsed.every((p) => p.frameId === 0)) {
    const topBatch = await sendTabMessage(tabId, {
      type: "DOM_FORM_INPUT",
      fields: parsed.map((p) => p.localField),
      submit: Boolean(submit),
    });
    const batchItems = Array.isArray(topBatch?.results) ? topBatch.results : [];
    const needIframeFallback = parsed.some(
      (p, idx) =>
        (!batchItems[idx] || batchItems[idx].ok === false) &&
        !p.orig.ref &&
        (p.orig.selector || p.orig.query)
    );
    if (!needIframeFallback) {
      const results = parsed.map(
        (_, idx) => batchItems[idx] || { ok: false, error: "Target field not found." }
      );
      return { ok: results.every((r) => r.ok !== false), frameId: 0, results };
    }

    // Retry only missed fields across cross-origin child frames (queried at most ONCE!)
    const childFrames = await getCrossOriginChildFrames(tabId);
    let lastFrameId = 0;
    const results = [];
    for (let i = 0; i < parsed.length; i++) {
      const topItem = batchItems[i];
      if (topItem && topItem.ok !== false) {
        results.push(topItem);
        continue;
      }
      const p = parsed[i];
      const isLast = i === parsed.length - 1;
      let matched = null;
      if (!p.orig.ref && (p.orig.selector || p.orig.query)) {
        for (const cf of childFrames.slice(0, 8)) {
          const sub = await sendFrameMessage(tabId, cf.frameId, {
            type: "DOM_FORM_INPUT",
            fields: [p.localField],
            submit: Boolean(submit && isLast),
          });
          const subItem = sub?.results?.[0];
          if (subItem && subItem.ok !== false) {
            matched = { ...subItem, ref: formatScopedRef(cf.frameId, subItem.ref), frameId: cf.frameId };
            lastFrameId = cf.frameId;
            break;
          }
        }
      }
      results.push(matched || topItem || { ok: false, error: "Target field not found." });
    }
    return { ok: results.every((r) => r.ok !== false), frameId: lastFrameId, results };
  }

  // Mixed explicit scoped-iframe refs path
  const results = [];
  let lastFrameId = 0;
  let cachedChildFrames = null;

  for (let i = 0; i < parsed.length; i++) {
    const { orig: f, frameId, localField } = parsed[i];
    const isLast = i === parsed.length - 1;

    if (frameId !== 0) {
      const r = await sendFrameMessage(tabId, frameId, {
        type: "DOM_FORM_INPUT",
        fields: [localField],
        submit: Boolean(submit && isLast),
      });
      const item = r?.results?.[0] || { ok: false, error: `Iframe f${frameId} unavailable.` };
      results.push({ ...item, ref: formatScopedRef(frameId, item.ref || localField.ref), frameId });
      lastFrameId = frameId;
      continue;
    }

    const r = await sendTabMessage(tabId, {
      type: "DOM_FORM_INPUT",
      fields: [localField],
      submit: Boolean(submit && isLast),
    });
    const topItem = r?.results?.[0];
    if (topItem && topItem.ok !== false) {
      results.push(topItem);
      lastFrameId = 0;
      continue;
    }

    if (!f.ref && (f.selector || f.query)) {
      let matched = null;
      if (!cachedChildFrames) cachedChildFrames = await getCrossOriginChildFrames(tabId);
      for (const cf of cachedChildFrames.slice(0, 8)) {
        const sub = await sendFrameMessage(tabId, cf.frameId, {
          type: "DOM_FORM_INPUT",
          fields: [localField],
          submit: Boolean(submit && isLast),
        });
        const subItem = sub?.results?.[0];
        if (subItem && subItem.ok !== false) {
          matched = { ...subItem, ref: formatScopedRef(cf.frameId, subItem.ref), frameId: cf.frameId };
          lastFrameId = cf.frameId;
          break;
        }
      }
      results.push(matched || topItem || { ok: false, error: "Target field not found." });
    } else {
      results.push(topItem || { ok: false, error: "Target field not found." });
    }
  }

  return { ok: results.every((r) => r.ok !== false), frameId: lastFrameId, results };
}

const lastCursorPos = new Map(); // tabId -> [x, y] (survives navigation so cursor doesn't jump to center)

async function sendOverlayMessage(tabId, message, { tabActive = true, nonBlocking = false } = {}) {
  if (!settings.showOverlay || paused || tabActive === false) return;
  const isGlide = /^OVERLAY_(MOVE|CLICK|KEY)$/.test(message?.type || "");
  if (isGlide || message?.type === "OVERLAY_HIGHLIGHT") {
    cancelOverlayFinishTimer();
    overlayActiveTabs.add(tabId);
  }
  const isTurbo =
    nonBlocking || settings.cursorSpeed === "turbo" || settings.cursorSpeed === "instant";
  const msg = isGlide
    ? { ...message, from: lastCursorPos.get(tabId), ...(isTurbo ? { nonBlocking: true } : {}) }
    : message;

  // Float-speed zero-wait path: when scripts are already injected in turbo/batch mode,
  // fire-and-forget in FIFO IPC order so 60fps cursor glide runs concurrently with CDP!
  if (isTurbo && injectedTabs.has(tabId)) {
    if (isGlide && typeof message.x === "number") {
      lastCursorPos.set(tabId, [message.x, message.y]);
    }
    chrome.tabs.sendMessage(tabId, msg, { frameId: 0 }).catch(() => {});
    return;
  }

  const attempt = async () => {
    await ensureContentScripts(tabId);
    return await withTimeout(chrome.tabs.sendMessage(tabId, msg), 1200, "overlay");
  };
  try {
    let res;
    try {
      res = await attempt();
    } catch {
      injectedTabs.delete(tabId);
      res = await attempt();
    }
    if (res && Array.isArray(res.pos)) lastCursorPos.set(tabId, res.pos);
    else if (isGlide && typeof message.x === "number") lastCursorPos.set(tabId, [message.x, message.y]);
    return res;
  } catch {
    // ignore on restricted or unloading pages
  }
}

const overlayActiveTabs = new Set(); // tabs currently showing the active border/cursor overlay
const OVERLAY_FINISH_IDLE_MS = 7000; // wait 7s after last action before showing "Finished ✓"
let overlayFinishTimer = null;

function cancelOverlayFinishTimer() {
  if (overlayFinishTimer) {
    clearTimeout(overlayFinishTimer);
    overlayFinishTimer = null;
  }
}

function finishActiveOverlays(label = "Finished", holdMs = 1150) {
  cancelOverlayFinishTimer();
  if (overlayActiveTabs.size === 0) return;
  const targets = [...overlayActiveTabs];
  overlayActiveTabs.clear();
  for (const tid of targets) {
    chrome.tabs
      .sendMessage(tid, { type: "OVERLAY_FINISH", label, holdMs }, { frameId: 0 })
      .catch(() => {});
  }
}

function scheduleOverlayFinish(delayMs = OVERLAY_FINISH_IDLE_MS) {
  cancelOverlayFinishTimer();
  if (activeRpcIds.size > 0 || overlayActiveTabs.size === 0) return;
  overlayFinishTimer = setTimeout(() => {
    overlayFinishTimer = null;
    if (activeRpcIds.size === 0 && overlayActiveTabs.size > 0) {
      finishActiveOverlays("Finished", 1150);
    }
  }, delayMs);
}

function toolActiveLabel(tool, params, tabId) {
  if (params?.agentName) return params.agentName;
  const tabLabel = tabAgentLabels.get(tabId);
  if (tabLabel) return tabLabel;
  if (tool === "batch_actions") return "Running actions…";
  if (tool === "navigate") return "Navigating…";
  if (tool === "form_input") return "Filling form…";
  if (tool === "javascript_tool") return "Running script…";
  if (tool === "upload_file") return "Uploading file…";
  if (tool === "computer") {
    const act = params?.action;
    if (act === "type") return "Typing…";
    if (act === "scroll" || act === "scroll_to") return "Scrolling…";
    if (act === "left_click" || act === "double_click" || act === "right_click") return "Clicking…";
  }
  return "Working…";
}

async function ensureOverlayActive(tabId, active, label, { tabActive = true } = {}) {
  if ((!settings.showOverlay || tabActive === false) && active) return;
  try {
    if (active && !paused) {
      cancelOverlayFinishTimer();
      overlayActiveTabs.add(tabId);
      const payload = {
        type: "OVERLAY_SET_ACTIVE",
        active: true,
        enabled: settings.showOverlay,
        cursorSpeed: settings.cursorSpeed,
        label: label || tabAgentLabels.get(tabId) || "My Chrome active",
      };
      // Zero-latency path: when scripts are already injected, fire-and-forget in FIFO IPC order
      if (injectedTabs.has(tabId)) {
        chrome.tabs.sendMessage(tabId, payload, { frameId: 0 }).catch(() => {});
        return;
      }
      await ensureContentScripts(tabId);
      chrome.tabs.sendMessage(tabId, payload, { frameId: 0 }).catch(() => {});
      return;
    }
    overlayActiveTabs.delete(tabId);
    chrome.tabs
      .sendMessage(
        tabId,
        {
          type: "OVERLAY_SET_ACTIVE",
          active: false,
          enabled: settings.showOverlay,
          cursorSpeed: settings.cursorSpeed,
          label: label || tabAgentLabels.get(tabId) || "My Chrome active",
        },
        { frameId: 0 }
      )
      .catch(() => {});
  } catch {
    // ignore on restricted or unloading pages
  }
}

const domReadyWaiters = new Map(); // tabId -> Set<Function>
const recentDomReady = new Map(); // tabId -> { url, ts, readyState }

function notifyDomReadyWaiters(tabId, info) {
  recentDomReady.set(tabId, { ...info, ts: Date.now() });
  const waiters = domReadyWaiters.get(tabId);
  if (waiters) {
    for (const fn of [...waiters]) {
      try {
        fn(info);
      } catch {
        // ignore
      }
    }
  }
}

function stripUrlHash(u) {
  return String(u || "").split("#")[0].replace(/\/+$/, "");
}

// Stamp the outgoing document right before navigation so waitForTabLoad can distinguish
// the OLD page (still mounted while the new URL is in-flight) from the NEW committed page.
async function stampBeforeNavigation(tabId) {
  if (!injectedTabs.has(tabId)) return null;
  const token = crypto.randomUUID();
  try {
    const res = await withTimeout(
      chrome.tabs.sendMessage(tabId, { type: "DOM_STAMP_NAV", token }, { frameId: 0 }),
      65,
      "nav stamp"
    );
    return res?.ok ? token : null;
  } catch {
    return null;
  }
}

// Fast Float-style navigation waiter: resolves as soon as the new document commits and reaches
// interactive DOMContentLoaded (or full complete), without blocking 4.5-5s on slow ads/trackers.
// Tabs opened by tabs_create without waiting for load: tabId -> { url, startedAt }.
// The first tool that touches such a tab waits for it, so a plain "open this URL" stays fast.
const deferredLoadTabs = new Map();

async function waitForDeferredLoad(tab) {
  const deferred = tab && deferredLoadTabs.get(tab.id);
  if (!deferred) return tab;
  const loaded = await waitForTabLoad(tab.id, {
    timeoutMs: 5000,
    settleMs: 120,
    settleAfterCompleteMs: 35,
    expectedUrl: deferred.url,
    startedAt: deferred.startedAt,
  });
  deferredLoadTabs.delete(tab.id);
  return loaded || tab;
}

async function waitForTabLoad(tabId, timeoutMsOrOpts = 10000) {
  const opts =
    typeof timeoutMsOrOpts === "object" && timeoutMsOrOpts !== null
      ? timeoutMsOrOpts
      : { timeoutMs: timeoutMsOrOpts };
  const hardTimeoutMs = Math.max(400, Math.min(Number(opts.timeoutMs) || 10000, 12000));
  const settleAfterCompleteMs = Math.max(20, Math.min(Number(opts.settleAfterCompleteMs) || 40, 400));
  const settleAfterDomMs = Math.max(35, Math.min(Number(opts.settleMs) || 160, 600));
  const fastDomExit = Boolean(opts.fastDomExit);
  const expectNavigation = Boolean(opts.expectNavigation);
  const previousUrl = opts.previousUrl || "";
  const expectedUrl = opts.expectedUrl || "";
  const prevNavToken = opts.prevNavToken || null;
  const startedAt = opts.startedAt || Date.now();

  const isBlankUrl = (u) => !u || u === "about:blank";
  const waitingForRealUrl = Boolean(expectedUrl && !isBlankUrl(expectedUrl));
  const expectUrlChange = Boolean(
    expectNavigation &&
      previousUrl &&
      !isBlankUrl(previousUrl) &&
      expectedUrl &&
      stripUrlHash(previousUrl) !== stripUrlHash(expectedUrl)
  );

  const initialTab = await chrome.tabs.get(tabId).catch(() => null);
  if (!initialTab) return null;

  // Already loaded & not waiting on a freshly triggered navigation
  if (
    !expectNavigation &&
    initialTab.status === "complete" &&
    (!waitingForRealUrl || !isBlankUrl(initialTab.url))
  ) {
    return initialTab;
  }

  return await new Promise((resolve) => {
    let done = false;
    let sawNavStart =
      initialTab.status === "loading" ||
      (expectUrlChange && initialTab.url && stripUrlHash(initialTab.url) !== stripUrlHash(previousUrl));
    let sawCommit = Boolean(
      !expectNavigation ||
        (expectUrlChange &&
          initialTab.url &&
          !isBlankUrl(initialTab.url) &&
          stripUrlHash(initialTab.url) !== stripUrlHash(previousUrl))
    );
    let settleTimer = null;
    let pollTimer = null;
    let probeInFlight = false;

    const cleanup = () => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      const set = domReadyWaiters.get(tabId);
      if (set) {
        set.delete(onDomReady);
        if (set.size === 0) domReadyWaiters.delete(tabId);
      }
      clearTimeout(hardTimer);
      clearTimeout(settleTimer);
      clearInterval(pollTimer);
    };

    const cancelSettle = () => {
      if (settleTimer) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
    };

    const finish = async (partial = false) => {
      if (done) return;
      done = true;
      cleanup();
      try {
        const finalTab = await chrome.tabs.get(tabId);
        if (finalTab && partial) finalTab._partialLoad = true;
        resolve(finalTab);
      } catch {
        resolve(null);
      }
    };

    // Confirm tab didn't start a redirect/reload during the settle window before resolving
    const scheduleSettle = (delayMs, allowLoadingFallback = false) => {
      if (done) return;
      cancelSettle();
      settleTimer = setTimeout(async () => {
        settleTimer = null;
        if (done) return;
        const cur = await chrome.tabs.get(tabId).catch(() => null);
        if (!cur) {
          finish(false);
          return;
        }
        const curUrl = cur.url || "";
        if (waitingForRealUrl && isBlankUrl(curUrl)) return;
        if (expectUrlChange && stripUrlHash(curUrl) === stripUrlHash(previousUrl)) return;
        if (!allowLoadingFallback && cur.status === "loading") {
          // A redirect or sub-navigation started during settle; keep waiting for its completion
          return;
        }
        finish(cur.status === "loading");
      }, delayMs);
    };

    const isUrlNewDoc = (url) => {
      if (waitingForRealUrl && isBlankUrl(url)) return false;
      if (expectUrlChange && stripUrlHash(url) === stripUrlHash(previousUrl)) return false;
      return true;
    };

    const onDomReady = (info) => {
      if (done) return;
      if (expectNavigation && info?.ts && info.ts < startedAt - 50) return;
      if (!isUrlNewDoc(info?.url || "")) return;
      sawNavStart = true;
      sawCommit = true;
      // Resolve promptly on DOMContentLoaded + short settle (redirects cancel settle via onUpdated!)
      scheduleSettle(fastDomExit ? 45 : settleAfterDomMs, true);
    };

    const onUpdated = (updatedId, info, tab) => {
      if (done || updatedId !== tabId) return;
      const curUrl = tab?.url || info.url || "";

      // Any new loading state or URL redirect cancels pending settle so we wait for the final destination!
      if (info.status === "loading") {
        sawNavStart = true;
        cancelSettle();
        injectedTabs.delete(tabId);
      }
      if (info.url) {
        if (!previousUrl || stripUrlHash(info.url) !== stripUrlHash(previousUrl)) {
          sawNavStart = true;
          if (!isBlankUrl(info.url)) sawCommit = true;
        }
        cancelSettle();
        injectedTabs.delete(tabId);
      }

      if (info.status === "complete") {
        if (!isUrlNewDoc(curUrl)) return;
        if (expectNavigation && !sawNavStart && !sawCommit && Date.now() - startedAt < 800) return;
        sawCommit = true;
        injectedTabs.delete(tabId);
        scheduleSettle(settleAfterCompleteMs, false);
      }
    };

    let waiters = domReadyWaiters.get(tabId);
    if (!waiters) {
      waiters = new Set();
      domReadyWaiters.set(tabId, waiters);
    }
    waiters.add(onDomReady);
    chrome.tabs.onUpdated.addListener(onUpdated);

    // Check if the new document already fired AGY_DOM_READY right before we attached the waiter
    const prevReady = recentDomReady.get(tabId);
    if (prevReady && prevReady.ts >= startedAt && isUrlNewDoc(prevReady.url || "")) {
      onDomReady(prevReady);
    }

    // Periodic safety poll: handles missed onUpdated events AND heavy sites that stay in status="loading"
    // solely because of slow third-party ads/trackers AFTER the new document has genuinely committed.
    pollTimer = setInterval(async () => {
      if (done || settleTimer || probeInFlight) return;
      probeInFlight = true;
      try {
        const t = await chrome.tabs.get(tabId).catch(() => null);
        if (!t) {
          finish(false);
          return;
        }
        const url = t.url || "";
        if (t.status === "loading") {
          sawNavStart = true;
        }
        if (expectUrlChange && url && !isBlankUrl(url) && stripUrlHash(url) !== stripUrlHash(previousUrl)) {
          sawNavStart = true;
          sawCommit = true;
        }
        if (!isUrlNewDoc(url)) return;
        if (expectNavigation && !sawNavStart && !sawCommit && Date.now() - startedAt < 800) return;

        if (isRestrictedUrl(url)) {
          if (Date.now() - startedAt > 400) finish(false);
          return;
        }

        if (t.status === "complete") {
          // Verify old document isn't still mounted on a same-URL reload/back/forward
          if (prevNavToken) {
            const st = await withTimeout(
              chrome.tabs.sendMessage(tabId, { type: "DOM_READY_STATE" }, { frameId: 0 }),
              500,
              "ready check"
            ).catch(() => null);
            if (st?.ok && st.navToken === prevNavToken) {
              if (Date.now() - startedAt < 1800) return;
            }
          }
          sawCommit = true;
          scheduleSettle(settleAfterCompleteMs, false);
          return;
        }

        // Still in status="loading": exit cleanly as soon as the NEW document has genuinely committed
        // and reached interactive DOMContentLoaded (no 4.5s stall waiting for slow ads/trackers!).
        if (sawCommit && Date.now() - startedAt >= 320) {
          let state = null;
          let isOldDoc = false;
          try {
            const r = await withTimeout(
              chrome.tabs.sendMessage(tabId, { type: "DOM_READY_STATE" }, { frameId: 0 }),
              220,
              "ready probe"
            );
            if (r?.ok) {
              isOldDoc = Boolean(
                (prevNavToken && r.navToken === prevNavToken) || !isUrlNewDoc(r.url || "")
              );
              if (!isOldDoc) state = r.readyState;
            }
          } catch {
            if (Date.now() - startedAt >= 900) {
              const res = await withTimeout(
                chrome.scripting.executeScript({
                  target: { tabId, frameIds: [0] },
                  func: (oldTok) => ({
                    readyState: document.readyState,
                    url: location.href,
                    sameOld: Boolean(oldTok && window.__agyNavToken === oldTok),
                  }),
                  args: [prevNavToken],
                }),
                450,
                "ready script"
              ).catch(() => null);
              const info = res?.[0]?.result;
              if (info && !info.sameOld && isUrlNewDoc(info.url || "")) {
                state = info.readyState;
              }
            }
          }
          if (state === "interactive" || state === "complete") {
            scheduleSettle(fastDomExit ? 45 : settleAfterDomMs, true);
          }
        }
      } finally {
        probeInFlight = false;
      }
    }, 120);

    const hardTimer = setTimeout(() => finish(true), hardTimeoutMs);
  });
}

// =========================================================================
// Post-Action Page Effect — tells the model what changed so it does not need
// a follow-up screenshot / read_page after every click.
// =========================================================================

const PAGE_EFFECT_ACTIONS = new Set([
  "left_click",
  "double_click",
  "triple_click",
  "right_click",
  "middle_click",
  "type",
  "key",
  "left_click_drag",
]);
const recentOpenedTabs = new Map(); // openerTabId -> { tabId, url, at }

async function getPageStateQuick(tabId) {
  if (!injectedTabs.has(tabId)) return null;
  try {
    return await withTimeout(
      chrome.tabs.sendMessage(tabId, { type: "DOM_PAGE_STATE" }, { frameId: 0 }),
      150,
      "page state"
    );
  } catch {
    return null;
  }
}

async function describePageEffect(tabId, before, startedAt, settleMs = 12) {
  if (settleMs > 0) {
    await sleep(settleMs);
  }
  let tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return { closed: true };

  // Never stall tool completion for 2.5s waiting on post-click page load or re-injecting into an
  // unloading page! Briefly sample redirect URL (<=80ms) and signal immediate readiness to the agent.
  if (tab.status === "loading") {
    await sleep(60);
    tab = (await chrome.tabs.get(tabId).catch(() => null)) || tab;
  }

  const effectiveUrl = tab.pendingUrl || tab.url || "";
  const page = { url: effectiveUrl, title: tab.title || "" };
  if (tab.status === "loading") {
    page.stillLoading = true;
    page.navigated = before ? before.url !== effectiveUrl || true : true;
  } else if (!isRestrictedUrl(effectiveUrl)) {
    // Direct non-retrying 150ms probe prevents 4.5s script-reinjection stalls on unloading documents
    const after = await withTimeout(
      chrome.tabs.sendMessage(tabId, { type: "DOM_PAGE_STATE" }, { frameId: 0 }),
      150,
      "page state"
    ).catch(() => null);

    if (!after && before) {
      // Message port closed mid-flight -> click triggered navigation
      const recheck = await chrome.tabs.get(tabId).catch(() => null);
      if (recheck) {
        page.url = recheck.pendingUrl || recheck.url || page.url;
        page.title = recheck.title || page.title;
        if (recheck.status === "loading" || page.url !== before.url) {
          page.navigated = true;
          if (recheck.status === "loading") page.stillLoading = true;
        }
      }
    } else {
      if (before) {
        page.navigated = before.url !== page.url;
        if (after && !page.navigated) page.contentChanged = before.sig !== after.sig;
      }
      if (after?.dialogs?.length) page.dialogs = after.dialogs;
      if (after?.focused) page.focused = after.focused;
    }
  } else if (before) {
    page.navigated = before.url !== effectiveUrl;
  }

  const opened = recentOpenedTabs.get(tabId);
  if (opened && opened.at >= startedAt) {
    page.newTabOpened = { tabId: opened.tabId, url: opened.url };
  }
  return page;
}

async function withPageEffect(tabId, enabled, fn, settleMs = 12) {
  if (!enabled) return await fn();
  const startedAt = Date.now();
  const before = await getPageStateQuick(tabId);
  const res = await fn();
  const page = await describePageEffect(tabId, before, startedAt, settleMs).catch(() => null);
  return page ? { ...res, page } : res;
}

// =========================================================================
// Chrome Debugger (CDP) Engine — Parallel Background Execution
// =========================================================================

// Bounded CDP command wrapper so a frozen renderer or native modal dialog can NEVER hang an RPC
async function cdpSend(tabId, method, params = {}, timeoutMs = 4500) {
  const dlg = activeNativeDialogs.get(tabId);
  if (dlg && method !== "Page.handleJavaScriptDialog" && Date.now() - dlg.at < 60000) {
    throw new Error(
      `Page has an open native browser dialog (${dlg.type}: "${dlg.message || ""}"). Dismiss it in Chrome first.`
    );
  }
  try {
    return await withTimeout(
      chrome.debugger.sendCommand({ tabId }, method, params),
      timeoutMs,
      `CDP ${method} timed out`
    );
  } catch (err) {
    if (/timed out/i.test(String(err?.message || ""))) {
      // Detach stuck debugger session so subsequent calls on this tab start fresh
      attachedDebuggerTabs.delete(tabId);
      chrome.debugger.detach({ tabId }).catch(() => {});
    }
    throw err;
  }
}

async function ensureDebugger(tabId, { enableConsole = false, enableNetwork = false } = {}) {
  if (!settings.trustedCdpMode) return false;
  // 0ms fast-path when debugger is already attached and no extra domains are needed!
  if (attachedDebuggerTabs.has(tabId) && !enableConsole && !enableNetwork) {
    return true;
  }
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || isRestrictedUrl(tab.url)) return false;

  if (!attachedDebuggerTabs.has(tabId)) {
    try {
      await withTimeout(chrome.debugger.attach({ tabId }, "1.3"), 2500, "debugger.attach timed out");
      attachedDebuggerTabs.add(tabId);
      // Enable Page domain lightweightly so native alert/confirm/beforeunload dialogs are reported instead of hanging
      cdpSend(tabId, "Page.enable", {}, 1500).catch(() => {});
    } catch (err) {
      // After a service-worker restart our Set is empty but Chrome still has us attached
      if (/already attached/i.test(String(err?.message || err))) {
        attachedDebuggerTabs.add(tabId);
        cdpSend(tabId, "Page.enable", {}, 1500).catch(() => {});
      } else {
        return false;
      }
    }
  }

  if (enableConsole) {
    await cdpSend(tabId, "Runtime.enable", {}, 2000).catch(() => {});
    await cdpSend(tabId, "Log.enable", {}, 2000).catch(() => {});
  }
  if (enableNetwork) {
    await cdpSend(tabId, "Network.enable", {}, 2000).catch(() => {});
  }
  return true;
}

async function detachAllDebuggers() {
  for (const tabId of [...attachedDebuggerTabs]) {
    try {
      await chrome.debugger.detach({ tabId });
    } catch {
      // ignore
    }
    attachedDebuggerTabs.delete(tabId);
  }
}

function appendTabLog(map, tabId, entry) {
  let list = map.get(tabId);
  if (!list) {
    list = [];
    map.set(tabId, list);
  }
  list.push(entry);
  if (list.length > MAX_LOG_ENTRIES) {
    list.splice(0, list.length - MAX_LOG_ENTRIES);
  }
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source?.tabId;
  if (!tabId) return;

  if (method === "Runtime.consoleAPICalled") {
    const text = (params.args || [])
      .map((a) => a.value ?? a.description ?? `[${a.type}]`)
      .join(" ");
    appendTabLog(consoleLogs, tabId, {
      ts: Date.now(),
      level: params.type || "log",
      text,
    });
  } else if (method === "Runtime.exceptionThrown") {
    const ex = params.exceptionDetails;
    appendTabLog(consoleLogs, tabId, {
      ts: Date.now(),
      level: "error",
      text: ex?.exception?.description || ex?.text || "Uncaught exception",
    });
  } else if (method === "Log.entryAdded") {
    const entry = params.entry;
    appendTabLog(consoleLogs, tabId, {
      ts: Date.now(),
      level: entry?.level || "info",
      text: entry?.text || "",
      url: entry?.url,
    });
  } else if (method === "Network.requestWillBeSent") {
    const netEntry = {
      ts: Date.now(),
      requestId: params.requestId,
      method: params.request?.method || "GET",
      url: params.request?.url || "",
      type: params.type || "Other",
      status: null,
    };
    appendTabLog(networkLogs, tabId, netEntry);
    if (params.requestId) {
      let idx = networkReqIndex.get(tabId);
      if (!idx) {
        idx = new Map();
        networkReqIndex.set(tabId, idx);
      }
      idx.set(params.requestId, netEntry);
      if (idx.size > MAX_LOG_ENTRIES) {
        const oldestKey = idx.keys().next().value;
        if (oldestKey !== undefined) idx.delete(oldestKey);
      }
    }
  } else if (method === "Network.responseReceived") {
    const found = networkReqIndex.get(tabId)?.get(params.requestId);
    if (found) {
      found.status = params.response?.status;
      found.mimeType = params.response?.mimeType;
    } else {
      const netEntry = {
        ts: Date.now(),
        requestId: params.requestId,
        method: "GET",
        url: params.response?.url || "",
        type: params.type || "Other",
        status: params.response?.status,
      };
      appendTabLog(networkLogs, tabId, netEntry);
      if (params.requestId) {
        let idx = networkReqIndex.get(tabId);
        if (!idx) {
          idx = new Map();
          networkReqIndex.set(tabId, idx);
        }
        idx.set(params.requestId, netEntry);
      }
    }
  } else if (method === "Page.javascriptDialogOpening") {
    activeNativeDialogs.set(tabId, {
      type: params.type || "alert",
      message: String(params.message || "").slice(0, 160),
      at: Date.now(),
    });
  } else if (method === "Page.javascriptDialogClosed") {
    activeNativeDialogs.delete(tabId);
  } else if (method === "Network.loadingFailed") {
    const found = networkReqIndex.get(tabId)?.get(params.requestId);
    if (found) {
      found.failed = true;
      found.errorText = params.errorText;
    }
  }
});

chrome.debugger.onDetach.addListener((source) => {
  if (source?.tabId) {
    attachedDebuggerTabs.delete(source.tabId);
    activeNativeDialogs.delete(source.tabId);
    broadcastSidePanelState(false);
  }
});

function modifiersBitmask(modifiers = []) {
  let mask = 0;
  for (const mod of modifiers) {
    const m = String(mod).toLowerCase();
    if (m === "alt") mask |= 1;
    else if (m === "control" || m === "ctrl") mask |= 2;
    else if (m === "meta" || m === "command" || m === "cmd" || m === "win") mask |= 4;
    else if (m === "shift") mask |= 8;
  }
  return mask;
}

const KEY_DEFS = {
  enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  return: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", keyCode: 9 },
  escape: { key: "Escape", code: "Escape", keyCode: 27 },
  esc: { key: "Escape", code: "Escape", keyCode: 27 },
  backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  delete: { key: "Delete", code: "Delete", keyCode: 46 },
  space: { key: " ", code: "Space", keyCode: 32, text: " " },
  " ": { key: " ", code: "Space", keyCode: 32, text: " " },
  arrowup: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  up: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  down: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  left: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  right: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  home: { key: "Home", code: "Home", keyCode: 36 },
  end: { key: "End", code: "End", keyCode: 35 },
  pageup: { key: "PageUp", code: "PageUp", keyCode: 33 },
  pagedown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  control: { key: "Control", code: "ControlLeft", keyCode: 17 },
  ctrl: { key: "Control", code: "ControlLeft", keyCode: 17 },
  shift: { key: "Shift", code: "ShiftLeft", keyCode: 16 },
  alt: { key: "Alt", code: "AltLeft", keyCode: 18 },
  meta: { key: "Meta", code: "MetaLeft", keyCode: 91 },
};

function resolveKeyDef(rawKey) {
  const lower = String(rawKey).toLowerCase();
  if (KEY_DEFS[lower]) return KEY_DEFS[lower];
  if (/^f([1-9]|1[0-2])$/.test(lower)) {
    const n = Number(lower.slice(1));
    return { key: `F${n}`, code: `F${n}`, keyCode: 111 + n };
  }
  if (rawKey.length === 1) {
    const upper = rawKey.toUpperCase();
    const code = /[A-Z]/.test(upper)
      ? `Key${upper}`
      : /[0-9]/.test(upper)
      ? `Digit${upper}`
      : undefined;
    return {
      key: rawKey,
      code,
      keyCode: upper.charCodeAt(0),
      text: rawKey,
    };
  }
  return { key: rawKey, code: rawKey, keyCode: 0 };
}

async function cdpClick(tabId, x, y, { button = "left", clickCount = 1, modifiers = [] } = {}) {
  const modMask = modifiersBitmask(modifiers);
  if (clickCount === 1) {
    // Pipeline mouseMoved + mousePressed in FIFO order over the same CDP session (saves 1 IPC round-trip)
    const pMove = cdpSend(tabId, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x,
      y,
      modifiers: modMask,
    });
    const pDown = cdpSend(tabId, "Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button,
      clickCount: 1,
      modifiers: modMask,
    });
    await Promise.all([pMove, pDown]);
    await cdpSend(tabId, "Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button,
      clickCount: 1,
      modifiers: modMask,
    });
    return;
  }

  await cdpSend(tabId, "Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x,
    y,
    modifiers: modMask,
  });

  for (let i = 1; i <= clickCount; i++) {
    await cdpSend(tabId, "Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button,
      clickCount: i,
      modifiers: modMask,
    });
    await cdpSend(tabId, "Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button,
      clickCount: i,
      modifiers: modMask,
    });
  }
}

// insertText with one re-attach retry (debugger may have been detached by DevTools / infobar)
async function cdpInsertText(tabId, text) {
  // Newlines via insertText are dropped by many inputs; send them as Enter key presses
  const parts = String(text).split(/\r?\n/);
  for (let i = 0; i < parts.length; i++) {
    if (parts[i]) {
      try {
        await cdpSend(tabId, "Input.insertText", { text: parts[i] });
      } catch {
        attachedDebuggerTabs.delete(tabId);
        if (!(await ensureDebugger(tabId))) throw new Error("Chrome debugger not attached for typing.");
        await cdpSend(tabId, "Input.insertText", { text: parts[i] });
      }
    }
    if (i < parts.length - 1) await cdpKeyChord(tabId, "Shift+Enter");
  }
}

const US_CHAR_KEY_MAP = {
  " ": { code: "Space", keyCode: 32, shift: false },
  "-": { code: "Minus", keyCode: 189, shift: false },
  "_": { code: "Minus", keyCode: 189, shift: true },
  "=": { code: "Equal", keyCode: 187, shift: false },
  "+": { code: "Equal", keyCode: 187, shift: true },
  "[": { code: "BracketLeft", keyCode: 219, shift: false },
  "{": { code: "BracketLeft", keyCode: 219, shift: true },
  "]": { code: "BracketRight", keyCode: 221, shift: false },
  "}": { code: "BracketRight", keyCode: 221, shift: true },
  "\\": { code: "Backslash", keyCode: 220, shift: false },
  "|": { code: "Backslash", keyCode: 220, shift: true },
  ";": { code: "Semicolon", keyCode: 186, shift: false },
  ":": { code: "Semicolon", keyCode: 186, shift: true },
  "'": { code: "Quote", keyCode: 222, shift: false },
  '"': { code: "Quote", keyCode: 222, shift: true },
  ",": { code: "Comma", keyCode: 188, shift: false },
  "<": { code: "Comma", keyCode: 188, shift: true },
  ".": { code: "Period", keyCode: 190, shift: false },
  ">": { code: "Period", keyCode: 190, shift: true },
  "/": { code: "Slash", keyCode: 191, shift: false },
  "?": { code: "Slash", keyCode: 191, shift: true },
  "`": { code: "Backquote", keyCode: 192, shift: false },
  "~": { code: "Backquote", keyCode: 192, shift: true },
  "!": { code: "Digit1", keyCode: 49, shift: true },
  "@": { code: "Digit2", keyCode: 50, shift: true },
  "#": { code: "Digit3", keyCode: 51, shift: true },
  "$": { code: "Digit4", keyCode: 52, shift: true },
  "%": { code: "Digit5", keyCode: 53, shift: true },
  "^": { code: "Digit6", keyCode: 54, shift: true },
  "&": { code: "Digit7", keyCode: 55, shift: true },
  "*": { code: "Digit8", keyCode: 56, shift: true },
  "(": { code: "Digit9", keyCode: 57, shift: true },
  ")": { code: "Digit0", keyCode: 48, shift: true },
};

function resolveCharKeyDef(ch) {
  if (US_CHAR_KEY_MAP[ch]) return { key: ch, ...US_CHAR_KEY_MAP[ch], ascii: true };
  if (/^[a-z]$/.test(ch)) {
    const up = ch.toUpperCase();
    return { key: ch, code: `Key${up}`, keyCode: up.charCodeAt(0), shift: false, ascii: true };
  }
  if (/^[A-Z]$/.test(ch)) {
    return { key: ch, code: `Key${ch}`, keyCode: ch.charCodeAt(0), shift: true, ascii: true };
  }
  if (/^[0-9]$/.test(ch)) {
    return { key: ch, code: `Digit${ch}`, keyCode: ch.charCodeAt(0), shift: false, ascii: true };
  }
  return { key: ch, code: "", keyCode: 0, shift: false, ascii: false };
}

// Fast human-like character-by-character typing for Canvas apps (Google Sheets, Figma, Docs)
// and inputs that ignore bulk Input.insertText. Only invoked when actually needed.
async function cdpTypeKeys(tabId, text, { delayMs = 4, isSheetsCell = false, signal = null } = {}) {
  const str = String(text);
  const chars = Array.from(str);
  if (chars.length === 0) return;

  // Hybrid turbo path for long strings (>16 chars) without control newlines/tabs on Sheets/Canvas:
  // type char 0 with full key events to open cell edit mode, then bulk-insert the rest in 1 CDP call!
  if (chars.length > 16 && !/[\r\n\t]/.test(str)) {
    const first = chars[0];
    const def0 = resolveCharKeyDef(first);
    if (def0.ascii) {
      const mod0 = def0.shift ? 8 : 0;
      await cdpSend(tabId, "Input.dispatchKeyEvent", {
        type: "rawKeyDown",
        key: def0.key,
        code: def0.code,
        windowsVirtualKeyCode: def0.keyCode,
        nativeVirtualKeyCode: def0.keyCode,
        modifiers: mod0,
      });
      await cdpSend(tabId, "Input.dispatchKeyEvent", {
        type: "char",
        key: def0.key,
        code: def0.code,
        text: first,
        unmodifiedText: first,
        windowsVirtualKeyCode: def0.keyCode,
        nativeVirtualKeyCode: def0.keyCode,
        modifiers: mod0,
      });
      await cdpSend(tabId, "Input.dispatchKeyEvent", {
        type: "keyUp",
        key: def0.key,
        code: def0.code,
        windowsVirtualKeyCode: def0.keyCode,
        nativeVirtualKeyCode: def0.keyCode,
        modifiers: mod0,
      });
    } else {
      if (isSheetsCell) {
        await cdpKeyChord(tabId, "F2");
        await sleep(25);
      }
      await cdpSend(tabId, "Input.insertText", { text: first });
    }
    await sleep(isSheetsCell ? 26 : 12);
    await cdpSend(tabId, "Input.insertText", { text: chars.slice(1).join("") });
    return;
  }

  for (let i = 0; i < chars.length; i++) {
    if (signal?.aborted) throw new Error("RPC aborted while typing.");
    const ch = chars[i];
    if (ch === "\r") continue;
    if (ch === "\n") {
      await cdpKeyChord(tabId, isSheetsCell ? "Alt+Enter" : "Shift+Enter");
      if (delayMs > 0) await sleep(delayMs);
      continue;
    }
    if (ch === "\t") {
      await cdpKeyChord(tabId, "Tab");
      if (delayMs > 0) await sleep(delayMs);
      continue;
    }

    const def = resolveCharKeyDef(ch);
    const modMask = def.shift ? 8 : 0;

    if (def.ascii) {
      await cdpSend(tabId, "Input.dispatchKeyEvent", {
        type: "rawKeyDown",
        key: def.key,
        code: def.code,
        windowsVirtualKeyCode: def.keyCode,
        nativeVirtualKeyCode: def.keyCode,
        modifiers: modMask,
      });
      await cdpSend(tabId, "Input.dispatchKeyEvent", {
        type: "char",
        key: def.key,
        code: def.code,
        text: ch,
        unmodifiedText: ch,
        windowsVirtualKeyCode: def.keyCode,
        nativeVirtualKeyCode: def.keyCode,
        modifiers: modMask,
      });
      await cdpSend(tabId, "Input.dispatchKeyEvent", {
        type: "keyUp",
        key: def.key,
        code: def.code,
        windowsVirtualKeyCode: def.keyCode,
        nativeVirtualKeyCode: def.keyCode,
        modifiers: modMask,
      });
    } else {
      // Non-ASCII (Urdu / Unicode / Emoji): open Sheets edit mode if first char, then insert grapheme
      if (i === 0 && isSheetsCell) {
        await cdpKeyChord(tabId, "F2");
        await sleep(30);
      }
      await cdpSend(tabId, "Input.insertText", { text: ch });
    }

    // Give Canvas/Sheets a brief beat after char 0 to finish entering cell edit mode cleanly
    if (i === 0 && isSheetsCell) {
      await sleep(28);
    } else if (delayMs > 0 && i < chars.length - 1) {
      await sleep(delayMs);
    }
  }
}

async function cdpKeyChord(tabId, chord, extraModifiers = []) {
  const parts = String(chord || "")
    .split("+")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return;

  const mods = [...extraModifiers];
  const mainPart = parts[parts.length - 1];
  for (let i = 0; i < parts.length - 1; i++) {
    mods.push(parts[i]);
  }
  const modMask = modifiersBitmask(mods);
  const def = resolveKeyDef(mainPart);

  const downParams = {
    type: def.text && modMask === 0 ? "keyDown" : "rawKeyDown",
    key: def.key,
    code: def.code,
    windowsVirtualKeyCode: def.keyCode,
    nativeVirtualKeyCode: def.keyCode,
    modifiers: modMask,
  };
  if (def.text && (modMask & 2) === 0 && (modMask & 4) === 0) {
    downParams.text = def.text;
    downParams.unmodifiedText = def.text;
  }

  await cdpSend(tabId, "Input.dispatchKeyEvent", downParams);
  await cdpSend(tabId, "Input.dispatchKeyEvent", {
    type: "keyUp",
    key: def.key,
    code: def.code,
    windowsVirtualKeyCode: def.keyCode,
    nativeVirtualKeyCode: def.keyCode,
    modifiers: modMask,
  });
}

async function cropDataUrlWithOffscreen(dataUrl, clipRect, format = "jpeg", quality = 78) {
  const resp = await fetch(dataUrl);
  const blob = await resp.blob();
  const bitmap = await createImageBitmap(blob);
  const sx = Math.max(0, Math.min(bitmap.width - 1, Math.round(clipRect.x)));
  const sy = Math.max(0, Math.min(bitmap.height - 1, Math.round(clipRect.y)));
  const sw = Math.max(1, Math.min(bitmap.width - sx, Math.round(clipRect.width)));
  const sh = Math.max(1, Math.min(bitmap.height - sy, Math.round(clipRect.height)));

  const canvas = new OffscreenCanvas(sw, sh);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh);
  bitmap.close();

  const mime = format === "png" ? "image/png" : "image/jpeg";
  const outBlob = await canvas.convertToBlob({
    type: mime,
    quality: format === "png" ? undefined : Math.max(0.1, Math.min(1, quality / 100)),
  });
  const buf = new Uint8Array(await outBlob.arrayBuffer());
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < buf.length; i += chunk) {
    binary += String.fromCharCode(...buf.subarray(i, i + chunk));
  }
  return { base64: btoa(binary), mimeType: mime, width: sw, height: sh };
}

// =========================================================================
// Target Tab Resolution (Multi-Client Isolated)
// =========================================================================

async function resolveTargetTab(
  clientId,
  requestedTabId,
  { autoCreate = false, allowSkippedScreenshotFallback = false, agentName } = {}
) {
  const groupId = await getAgentGroupId();

  if (typeof requestedTabId === "number") {
    const tab = await chrome.tabs.get(requestedTabId).catch(() => null);
    if (!tab) throw new Error(`Tab ${requestedTabId} does not exist.`);
    if (!isTabControllable(tab, groupId)) {
      throw new Error(
        `Tab ${requestedTabId} is outside the current scope. Open Side Panel on that tab to share it or switch scope to "All Tabs".`
      );
    }
    rememberClientTab(clientId, tab.id);
    if (agentName) tabAgentLabels.set(tab.id, agentName);
    return tab;
  }

  // Prefer this specific client's last tab (prevents parallel subagents colliding!)
  if (clientId && clientLastTabMap.has(clientId)) {
    const lastId = clientLastTabMap.get(clientId);
    const lastTab = await chrome.tabs.get(lastId).catch(() => null);
    if (
      lastTab &&
      isTabControllable(lastTab, groupId) &&
      !isRestrictedUrl(lastTab.url) &&
      !lastTab.discarded
    ) {
      rememberClientTab(clientId, lastTab.id);
      if (agentName) tabAgentLabels.set(lastTab.id, agentName);
      return lastTab;
    }
    clientLastTabMap.delete(clientId);
  }

  // Prefer Side Panel auto-shared active tab if open
  if (sidePanelPorts.size > 0 && sidePanelAutoSharedTabId) {
    const spTab = await chrome.tabs.get(sidePanelAutoSharedTabId).catch(() => null);
    if (spTab && !isRestrictedUrl(spTab.url) && !spTab.discarded) {
      rememberClientTab(clientId, spTab.id);
      if (agentName) tabAgentLabels.set(spTab.id, agentName);
      return spTab;
    }
  }

  // Prefer active non-restricted, non-discarded controllable tab
  const activeTab = await getActiveTabInCurrentWindow();
  // Navigating must not take over the page another AI is working on: open a new tab instead
  const mustOpenNew = autoCreate && activeTab && isUsedByAnotherClient(activeTab.id, clientId);
  if (
    activeTab &&
    !mustOpenNew &&
    isTabControllable(activeTab, groupId) &&
    !isRestrictedUrl(activeTab.url) &&
    !activeTab.discarded
  ) {
    rememberClientTab(clientId, activeTab.id);
    if (agentName) tabAgentLabels.set(activeTab.id, agentName);
    return activeTab;
  }

  // For screenshot without explicit tabId: if active tab is restricted/discarded, return it so screenshot cleanly reports skipped reason
  if (allowSkippedScreenshotFallback && activeTab && isTabControllable(activeTab, groupId)) {
    return activeTab;
  }

  // Fall back to any controllable non-restricted, non-discarded tab
  const allTabs = await chrome.tabs.query({});
  const candidate =
    allTabs.find((t) => isTabControllable(t, groupId) && !isRestrictedUrl(t.url) && !t.discarded) ||
    allTabs.find((t) => isTabControllable(t, groupId) && !isRestrictedUrl(t.url));
  if (candidate && !mustOpenNew) {
    rememberClientTab(clientId, candidate.id);
    if (agentName) tabAgentLabels.set(candidate.id, agentName);
    return candidate;
  }

  if (allowSkippedScreenshotFallback && allTabs.length > 0) {
    return activeTab || allTabs[0];
  }

  if (autoCreate) {
    const created = await chrome.tabs.create({ url: "about:blank", active: true });
    await addTabsToAgentGroup([created.id]);
    rememberClientTab(clientId, created.id);
    if (agentName) tabAgentLabels.set(created.id, agentName);
    return created;
  }

  throw new Error(
    "No controllable Chrome tab found. Call tabs_create, batch_actions with openUrl, or tabs_context with createIfEmpty: true."
  );
}

// =========================================================================
// Core Tool Execution Helpers
// =========================================================================

function isSyntaxException(exceptionDetails) {
  if (!exceptionDetails) return false;
  const text = `${exceptionDetails.text || ""} ${
    exceptionDetails.exception?.description || ""
  } ${exceptionDetails.exception?.className || ""}`;
  return /SyntaxError/i.test(text);
}

const STATEMENT_JS_RE =
  /^\s*(?:const|let|var|for|while|do|if|switch|try|throw|return|class)\b|;\s*(?:const|let|var|for|while|if|return|try)\b|\breturn\s+[^;]+/m;

async function runJavaScriptOnTab(tabId, rawCode, label, { tabActive = true } = {}) {
  const code = String(rawCode || "").trim().replace(/;+\s*$/, "");
  if (!code) return { tabId, result: null, mode: "empty" };

  // Ensure overlay is active on visible tabs so programmatic el.click() / el.focus() glides the cursor!
  await ensureOverlayActive(tabId, true, label, { tabActive });

  const hasCdp = await ensureDebugger(tabId);
  if (hasCdp) {
    // Route multi-statement scripts directly to function-body evaluation in 1 CDP call (zero SyntaxError penalty!)
    const preferBlock = STATEMENT_JS_RE.test(code) && !/^\s*\(/.test(code);
    const exprStage = `(async () => { return await (\n${code}\n); })()`;
    const blockStage = `(async () => {\n${rawCode}\n})()`;

    let evalRes = await cdpSend(
      tabId,
      "Runtime.evaluate",
      {
        expression: preferBlock ? blockStage : exprStage,
        awaitPromise: true,
        returnByValue: true,
      },
      11500
    );

    if (evalRes?.exceptionDetails && isSyntaxException(evalRes.exceptionDetails)) {
      evalRes = await cdpSend(
        tabId,
        "Runtime.evaluate",
        {
          expression: preferBlock ? exprStage : blockStage,
          awaitPromise: true,
          returnByValue: true,
        },
        11500
      );
    }

    if (evalRes?.exceptionDetails) {
      throw new Error(
        evalRes.exceptionDetails.exception?.description ||
          evalRes.exceptionDetails.text ||
          "JavaScript execution failed"
      );
    }

    return { tabId, result: evalRes?.result?.value ?? null, mode: "cdp" };
  }

  // Fallback via chrome.scripting MAIN world with identical 2-stage expression -> block logic
  const execResults = await withTimeout(
    chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: async (exprSrc, rawSrc) => {
        const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
        let fn;
        try {
          fn = new AsyncFn(`return await (\n${exprSrc}\n);`);
        } catch (err) {
          if (err instanceof SyntaxError) {
            fn = new AsyncFn(rawSrc);
          } else {
            throw err;
          }
        }
        return await fn();
      },
      args: [code, String(rawCode || "")],
    }),
    10500,
    "JavaScript execution timed out"
  );

  return { tabId, result: execResults?.[0]?.result ?? null, mode: "main" };
}

async function runOptionalInspect(tabId, { find, readPage } = {}) {
  const extra = {};
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || isRestrictedUrl(tab.url)) return extra;

  const isBackgroundTab = !tab.active;

  if (typeof find === "string" && find.trim()) {
    const found = await findMultiFrame(tabId, {
      query: find.trim(),
      maxResults: 12,
      highlightTop: settings.showOverlay && !paused && !isBackgroundTab,
      settle: true,
      settleMs: 200,
      backgroundTab: isBackgroundTab,
    }).catch(() => null);
    if (found?.matches) extra.matches = found.matches;
  }

  if (readPage) {
    const treeRes = await readPageMultiFrame(tabId, {
      filter: "interactive",
      depth: 30,
      maxChars: 10000,
      // On active:false background tabs, disable strict viewport-intersection filtering
      visibleOnly: !isBackgroundTab,
      backgroundTab: isBackgroundTab,
      settle: true,
      settleMs: 200,
    }).catch(() => null);
    if (treeRes && !treeRes.error) {
      extra.elementCount = treeRes.elementCount;
      extra.truncated = treeRes.truncated;
      extra.tree = treeRes.tree;
    }
  }

  return extra;
}

async function uploadFileOnTab(tabId, { files, filePath, ref, selector, query } = {}) {
  const rawList = Array.isArray(files) && files.length > 0 ? files : filePath ? [filePath] : [];
  const cleanFiles = rawList
    .map((p) => String(p || "").trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
  if (cleanFiles.length === 0) {
    throw new Error("upload_file requires a non-empty 'files' array or 'filePath' string.");
  }

  const hasCdp = await ensureDebugger(tabId);
  if (!hasCdp) {
    throw new Error("upload_file requires Chrome Debugger mode enabled (DOM.setFileInputFiles).");
  }

  // If a ref was provided, tag the target element (or its nested file input) temporarily via dom_engine
  let markerToken = null;
  if (ref) {
    const { frameId, localRef } = parseScopedRef(ref);
    markerToken = `agy_up_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const marked = await sendFrameMessage(tabId, frameId, {
      type: "DOM_MARK_UPLOAD_TARGET",
      ref: localRef,
      token: markerToken,
    }).catch(() => null);
    if (!marked?.ok) {
      throw new Error(marked?.error || `Could not locate file input for ref "${ref}".`);
    }
  }

  // Deep-piercing finder: searches Light DOM + open Shadow DOM (e.g., YouTube Studio ytcp-uploads-file-picker)
  // + same-origin iframes, including hidden (display:none / 0x0) <input type="file"> elements.
  const findExpr = `((markerToken, selector, query) => {
    const isFileInput = (el) => el && el.nodeType === 1 && el.tagName === "INPUT" && (el.getAttribute("type") || "").toLowerCase() === "file";
    const visited = new Set();
    const allFileInputs = [];
    const matchedBySelector = [];

    const walk = (root, inDialog) => {
      if (!root || visited.has(root)) return;
      visited.add(root);

      if (markerToken && root.querySelector) {
        try {
          const m = root.querySelector('[data-agy-upload-target="' + markerToken + '"]');
          if (m) {
            m.removeAttribute("data-agy-upload-target");
            matchedBySelector.unshift(m);
          }
        } catch {}
      }

      if (selector && root.querySelectorAll) {
        try {
          for (const el of root.querySelectorAll(selector)) {
            if (isFileInput(el)) matchedBySelector.push(el);
            else {
              const inner = el.querySelector?.('input[type="file"]') || el.shadowRoot?.querySelector?.('input[type="file"]');
              if (inner) matchedBySelector.push(inner);
            }
          }
        } catch {}
      }

      const nodes = root.children || [];
      for (const el of nodes) {
        const nowDialog = inDialog || el.tagName === "DIALOG" || el.getAttribute?.("role") === "dialog" || /upload|picker|modal/i.test(el.tagName || "");
        if (isFileInput(el)) {
          allFileInputs.push({ el, inDialog: nowDialog });
        }
        if (el.shadowRoot) walk(el.shadowRoot, nowDialog);
        if (el.tagName === "IFRAME") {
          try {
            if (el.contentDocument) walk(el.contentDocument, nowDialog);
          } catch {}
        }
        walk(el, nowDialog);
      }
    };

    walk(document, false);

    if (matchedBySelector.length > 0) return matchedBySelector[0];

    if (query && allFileInputs.length > 0) {
      const q = String(query).toLowerCase();
      const hit = allFileInputs.find(({ el }) => {
        const hay = [
          el.getAttribute("aria-label"),
          el.getAttribute("name"),
          el.id,
          el.getAttribute("accept"),
          el.closest?.("label")?.textContent,
        ].filter(Boolean).join(" ").toLowerCase();
        return hay.includes(q);
      });
      if (hit) return hit.el;
    }

    if (allFileInputs.length === 0) return null;
    // Prefer an <input type="file"> inside an open dialog/upload picker (e.g., YouTube Studio)
    const dialogInputs = allFileInputs.filter((x) => x.inDialog);
    if (dialogInputs.length > 0) return dialogInputs[dialogInputs.length - 1].el;
    return allFileInputs[allFileInputs.length - 1].el;
  })(${JSON.stringify(markerToken)}, ${JSON.stringify(selector || null)}, ${JSON.stringify(query || null)})`;

  // Pass objectId directly to DOM.setFileInputFiles — zero need for DOM.enable or DOM.describeNode
  // (avoids permanent DOM mutation event streaming on heavy SPAs like YouTube Studio / Sheets!).
  const evalRes = await cdpSend(
    tabId,
    "Runtime.evaluate",
    {
      expression: findExpr,
      returnByValue: false,
      awaitPromise: false,
    },
    4500
  );

  const objectId = evalRes?.result?.objectId;
  if (!objectId || evalRes?.result?.subtype === "null") {
    throw new Error(
      `No <input type="file"> element found${selector ? ` matching "${selector}"` : query ? ` matching "${query}"` : ""}. Open the site's upload dialog first if the file input is lazily mounted.`
    );
  }

  try {
    await cdpSend(
      tabId,
      "DOM.setFileInputFiles",
      {
        files: cleanFiles,
        objectId,
      },
      6000
    );

    // Read back attached FileList & ensure change/input listeners fire if framework expects them
    const verifyRes = await cdpSend(
      tabId,
      "Runtime.callFunctionOn",
      {
        objectId,
        functionDeclaration: `function() {
          const list = Array.from(this.files || []).map(f => ({
            name: f.name,
            size: f.size,
            type: f.type || ""
          }));
          return {
            attachedCount: list.length,
            files: list,
            inputName: this.name || "",
            accept: this.accept || "",
            multiple: Boolean(this.multiple),
          };
        }`,
        returnByValue: true,
      },
      3000
    ).catch(() => null);

    const meta = verifyRes?.result?.value || { attachedCount: cleanFiles.length, files: [] };
    return {
      ok: true,
      tabId,
      requestedFiles: cleanFiles,
      ...meta,
    };
  } finally {
    cdpSend(tabId, "Runtime.releaseObject", { objectId }, 1000).catch(() => {});
  }
}

// Says which text is selected, so the AI never pastes stale clipboard text thinking a copy worked
async function describeSelection(tabId, frameId, emptyNote) {
  const res = await withTimeout(
    sendFrameMessage(tabId, frameId || 0, { type: "DOM_SELECTED_TEXT" }),
    700,
    "selection"
  ).catch(() => null);
  if (typeof res?.text !== "string") return {};
  if (!res.text.trim()) return { selectedText: "", note: emptyNote };
  return res.text.length > 300
    ? { selectedText: `${res.text.slice(0, 300)}…`, selectedLength: res.text.length }
    : { selectedText: res.text };
}

const COPY_CHORD_RE = /^(control|ctrl|meta|cmd|command)\s*\+\s*[cx]$/i;

async function runComputerAction(
  tabId,
  params,
  { tabActive = true, nonBlockingOverlay = false, signal = null } = {}
) {
  if (signal?.aborted) throw new Error("RPC aborted.");
  const overlayOpts = { tabActive, nonBlocking: nonBlockingOverlay };
  const {
    action,
    ref,
    selector,
    query,
    coordinate,
    startRef,
    startCoordinate,
    region,
    padding = 8,
    format = "jpeg",
    quality = 78,
    hideOverlay = true,
    text,
    modifiers = [],
    scrollDirection = params.direction || "down",
    scrollAmount = params.amount || 5,
    duration = 1,
    repeat = 1,
    state = "visible",
    timeoutMs = 8000,
    agentName,
  } = params;

  const badgePrefix = agentName ? `${agentName} • ` : "";
  const hasLocator = Boolean(ref || selector || query);
  const framePauseMs = 0; // overlay now resolves only after the cursor has arrived

  if (action === "upload_file") {
    return await uploadFileOnTab(tabId, params);
  }

  if (action === "wait") {
    // Cap below Gemini's 20s remote timeout so a wait step never drops the session
    const waitMs = Math.max(20, Math.min((Number(duration) || 1) * 1000, 13000));
    await sleep(waitMs);
    return { ok: true, waitedMs: waitMs, tabId };
  }

  if (action === "wait_for") {
    const cappedWait = Math.max(500, Math.min(Number(timeoutMs) || 6000, 10000));
    const res = await sendTabMessage(tabId, {
      type: "DOM_WAIT_FOR",
      selector: selector || null,
      query: query || null,
      text: text || null,
      state,
      timeoutMs: cappedWait,
    });
    if (res?.error && res.ok === false) {
      return { tabId, ...res };
    }
    if (res?.error) throw new Error(res.error);
    return { tabId, ...res };
  }

  if (action === "screenshot") {
    const initialTab = await chrome.tabs.get(tabId).catch(() => null);
    const skipInfo = getScreenshotSkipInfo(initialTab, tabId);
    if (skipInfo) {
      return skipInfo;
    }

    const fmt = format === "png" ? "png" : "jpeg";
    const q = Math.max(10, Math.min(100, Number(quality) || 55));

    try {
      return await withTimeout(
        (async () => {
          let clipRect = null;
          if (hasLocator) {
            await ensureContentScripts(tabId);
            const resolved = await resolveElementAcrossFrames(tabId, {
              ref,
              selector,
              query,
              scrollIntoView: true,
              padding,
            });
            if (resolved?.error) throw new Error(resolved.error);
            clipRect = resolved.clipRect;
          } else if (Array.isArray(region) && region.length === 4) {
            clipRect = {
              x: Math.max(0, Math.floor(region[0])),
              y: Math.max(0, Math.floor(region[1])),
              width: Math.max(1, Math.ceil(region[2])),
              height: Math.max(1, Math.ceil(region[3])),
            };
          }

          const didHideOverlay = Boolean(hideOverlay && overlayActiveTabs.has(tabId));
          if (didHideOverlay) {
            await withTimeout(
              chrome.tabs.sendMessage(tabId, { type: "OVERLAY_SET_HIDDEN", hidden: true }, { frameId: 0 }),
              180,
              "hide overlay"
            ).catch(() => {});
          }

          try {
            const tab = await chrome.tabs.get(tabId);
            const recheckSkip = getScreenshotSkipInfo(tab, tabId);
            if (recheckSkip) return recheckSkip;

            const hasCdp = await ensureDebugger(tabId);
            if (hasCdp) {
              const cdpParams = {
                format: fmt,
                optimizeForSpeed: true,
                captureBeyondViewport: false,
              };
              if (fmt === "jpeg") cdpParams.quality = q;

              if (clipRect) {
                const maxDim = Math.max(clipRect.width, clipRect.height);
                const autoScale = maxDim > 1024 ? Number((1024 / maxDim).toFixed(3)) : 1;
                cdpParams.clip = {
                  x: clipRect.x,
                  y: clipRect.y,
                  width: clipRect.width,
                  height: clipRect.height,
                  scale: autoScale,
                };
              } else {
                const metrics = await chrome.debugger
                  .sendCommand({ tabId }, "Page.getLayoutMetrics")
                  .catch(() => null);
                const vp = metrics?.cssVisualViewport || metrics?.visualViewport;
                const vpW = Math.max(1, Math.round(vp?.clientWidth || tab.width || 1280));
                const vpH = Math.max(1, Math.round(vp?.clientHeight || tab.height || 720));
                const vpX = Math.max(0, Math.round(vp?.pageX || 0));
                const vpY = Math.max(0, Math.round(vp?.pageY || 0));
                const autoScale = vpW > 1024 ? Number((1024 / vpW).toFixed(3)) : 1;
                cdpParams.clip = {
                  x: vpX,
                  y: vpY,
                  width: vpW,
                  height: vpH,
                  scale: autoScale,
                };
              }

              const shot = await chrome.debugger.sendCommand(
                { tabId },
                "Page.captureScreenshot",
                cdpParams
              );
              return {
                tabId,
                url: tab.url || "",
                title: tab.title || "",
                mimeType: fmt === "png" ? "image/png" : "image/jpeg",
                clipped: Boolean(clipRect),
                clip: clipRect,
                scale: cdpParams.clip?.scale || 1,
                bytesApprox: Math.round((shot.data.length * 3) / 4),
                base64: shot.data,
              };
            }

            // Fallback when CDP is unavailable
            await chrome.tabs.update(tabId, { active: true });
            await sleep(50);
            const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
              format: fmt,
              quality: fmt === "jpeg" ? q : undefined,
            });
            if (clipRect) {
              const cropped = await cropDataUrlWithOffscreen(dataUrl, clipRect, fmt, q);
              return {
                tabId,
                url: tab.url || "",
                title: tab.title || "",
                mimeType: cropped.mimeType,
                clipped: true,
                clip: clipRect,
                width: cropped.width,
                height: cropped.height,
                bytesApprox: Math.round((cropped.base64.length * 3) / 4),
                base64: cropped.base64,
              };
            }
            const comma = dataUrl.indexOf(",");
            const b64 = dataUrl.slice(comma + 1);
            return {
              tabId,
              url: tab.url || "",
              title: tab.title || "",
              mimeType: fmt === "png" ? "image/png" : "image/jpeg",
              clipped: false,
              bytesApprox: Math.round((b64.length * 3) / 4),
              base64: b64,
            };
          } finally {
            if (didHideOverlay) {
              chrome.tabs
                .sendMessage(tabId, { type: "OVERLAY_SET_HIDDEN", hidden: false }, { frameId: 0 })
                .catch(() => {});
            }
          }
        })(),
        5000,
        "Screenshot capture timed out"
      );
    } catch (err) {
      return {
        tabId: initialTab.id,
        title: initialTab.title || "",
        url: initialTab.url || "",
        skipped: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  await ensureContentScripts(tabId);

  if (action === "scroll_to") {
    if (!hasLocator) throw new Error("scroll_to requires ref, selector, or query.");
    const res = await resolveElementAcrossFrames(tabId, {
      ref,
      selector,
      query,
      scrollIntoView: true,
    });
    if (res?.error) throw new Error(res.error);
    await sendOverlayMessage(
      tabId,
      {
        type: "OVERLAY_MOVE",
        x: res.center[0],
        y: res.center[1],
        rect: res.rect,
        label: `${badgePrefix}${res.label}`,
      },
      overlayOpts
    );
    return { ok: true, tabId, ref: res.ref, center: res.center };
  }

  if (action === "scroll") {
    const vp = await sendTabMessage(tabId, { type: "DOM_GET_VIEWPORT" }).catch(() => ({
      width: 1200,
      height: 800,
    }));
    let sx = coordinate?.[0] ?? Math.round((vp.width || 1200) / 2);
    let sy = coordinate?.[1] ?? Math.round((vp.height || 800) / 2);
    if (hasLocator) {
      const resolved = await sendTabMessage(tabId, {
        type: "DOM_RESOLVE_REF",
        ref,
        selector,
        query,
        scrollIntoView: true,
      });
      if (!resolved?.error) {
        [sx, sy] = resolved.center;
      }
    }
    const px = (Number(scrollAmount) || 5) * 120;
    const dx = scrollDirection === "left" ? -px : scrollDirection === "right" ? px : 0;
    const dy = scrollDirection === "up" ? -px : scrollDirection === "down" ? px : 0;

    await sendOverlayMessage(
      tabId,
      {
        type: "OVERLAY_MOVE",
        x: sx,
        y: sy,
        label: `${badgePrefix}Scroll ${scrollDirection}`,
      },
      overlayOpts
    );

    const hasCdp = await ensureDebugger(tabId);
    if (vp?.hidden || !hasCdp) {
      // Chrome does not handle mouse wheel events in a tab that is not on screen, so scroll in the page itself
      const res = await sendTabMessage(tabId, {
        type: "DOM_FALLBACK_ACTION",
        action: "scroll",
        coordinate: [sx, sy],
        scrollDirection,
        scrollAmount,
      });
      if (!res || res.error) throw new Error(res?.error || "Could not scroll the page.");
      if (hasCdp && res.moved) {
        // Drawing one frame lets the page notice the scroll (scroll events, content that loads when it comes into view)
        await cdpSend(
          tabId,
          "Page.captureScreenshot",
          { format: "jpeg", quality: 1, clip: { x: 0, y: 0, width: 1, height: 1, scale: 1 } },
          1500
        ).catch(() => {});
      }
      return { ...res, tabId, direction: scrollDirection, deltaX: dx, deltaY: dy };
    }
    await cdpSend(tabId, "Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: sx,
      y: sy,
      deltaX: dx,
      deltaY: dy,
    });
    return { ok: true, tabId, direction: scrollDirection, deltaX: dx, deltaY: dy };
  }

  if (action === "type") {
    if (typeof text !== "string") throw new Error("type action requires text.");
    const hasCdp = await ensureDebugger(tabId);
    let targetFrameId = parseScopedRef(ref).frameId;
    let targetLocalRef = parseScopedRef(ref).localRef;

    if (hasCdp) {
      if (hasLocator || coordinate) {
        let tx = coordinate?.[0];
        let ty = coordinate?.[1];
        let rect = null;
        let lbl = "";
        if (hasLocator) {
          const r = await resolveElementAcrossFrames(tabId, {
            ref,
            selector,
            query,
            scrollIntoView: true,
          });
          if (r?.error) throw new Error(r.error);
          [tx, ty] = r.center;
          rect = r.rect;
          lbl = r.label;
          targetFrameId = r.frameId || 0;
          targetLocalRef = r.localRef || targetLocalRef;
        }
        await sendOverlayMessage(
          tabId,
          {
            type: "OVERLAY_CLICK",
            x: tx,
            y: ty,
            rect,
            label: `${badgePrefix}Type${lbl ? ` ${lbl}` : ""}`,
          },
          overlayOpts
        );
        if (framePauseMs) await sleep(framePauseMs);
        await cdpClick(tabId, tx, ty, { button: "left", clickCount: 1, modifiers });
        await sleep(22); // let async editors (React/Lexical/Sheets) take focus
      } else if (settings.showOverlay && !paused && tabActive) {
        const activeTarget = await sendTabMessage(tabId, { type: "DOM_ACTIVE_TARGET" }).catch(
          () => null
        );
        await sendOverlayMessage(
          tabId,
          {
            type: "OVERLAY_KEY",
            x: activeTarget?.center?.[0],
            y: activeTarget?.center?.[1],
            rect: activeTarget?.rect,
            label: `${badgePrefix}Typing…`,
          },
          overlayOpts
        );
      }

      // Inspect focus state (normal editable vs Canvas/Sheets cell vs iframe)
      const prep = await sendFrameMessage(tabId, targetFrameId, {
        type: "DOM_PREP_TYPE",
        ref: targetLocalRef,
        selector,
        query,
        point: targetFrameId === 0 ? coordinate || null : null,
      }).catch(() => null);

      if (prep && !prep.editable && !prep.iframe && !prep.canvas && !hasLocator && !coordinate) {
        throw new Error(
          "type: nothing editable is focused. Pass ref/selector/query/coordinate of the input, or click it first."
        );
      }

      // Canvas apps (Google Sheets cells, Figma, Docs, etc.): insertText doesn't trigger edit mode;
      // type fast with hybrid char-0 key + bulk insertText!
      if (prep?.canvas) {
        await cdpTypeKeys(tabId, text, {
          delayMs: 4,
          isSheetsCell: Boolean(prep.sheetsCell),
          signal,
        });
        return { ok: true, tabId, typedLength: text.length, mode: "human_keys" };
      }

      const before = prep?.sig ?? null;
      await cdpInsertText(tabId, text);
      let mode = "insertText";

      // Normal editable: verify bulk insertText landed; ONLY if ignored, fall back to fast human-speed keys
      if (prep?.editable && text.length > 0) {
        await sleep(16);
        const after = await sendFrameMessage(tabId, targetFrameId, { type: "DOM_EDIT_SNAPSHOT" }).catch(
          () => null
        );
        if (after && after.sig === before) {
          await cdpTypeKeys(tabId, text, { delayMs: 4, signal });
          mode = "human_keys_fallback";
        }
      }
      return { ok: true, tabId, typedLength: text.length, mode };
    }
    return await sendFrameMessage(tabId, targetFrameId, {
      type: "DOM_FALLBACK_ACTION",
      action: "type",
      ref: targetLocalRef,
      selector,
      query,
      coordinate,
      text,
    });
  }

  if (action === "key") {
    if (!text) throw new Error("key action requires text (e.g. 'Enter', 'Control+a').");
    const count = Math.max(1, Math.min(20, Number(repeat) || 1));

    if (settings.showOverlay && !paused && tabActive) {
      const activeTarget = await sendTabMessage(tabId, { type: "DOM_ACTIVE_TARGET" }).catch(
        () => null
      );
      await sendOverlayMessage(
        tabId,
        {
          type: "OVERLAY_KEY",
          x: activeTarget?.center?.[0],
          y: activeTarget?.center?.[1],
          rect: activeTarget?.rect,
          label: `${badgePrefix}Key: ${text}`,
        },
        overlayOpts
      );
    }

    const hasCdp = await ensureDebugger(tabId);
    if (hasCdp) {
      const copyInfo = COPY_CHORD_RE.test(String(text || "").trim())
        ? await describeSelection(
            tabId,
            0,
            "No text was selected, so this copied nothing useful; a paste may give old or empty text (ignore this in canvas apps like Google Sheets). Select with triple_click or double_click first, or read text with get_page_text."
          )
        : {};
      for (let i = 0; i < count; i++) {
        await cdpKeyChord(tabId, text, modifiers);
      }
      return { ok: true, tabId, key: text, repeat: count, ...copyInfo };
    }
    for (let i = 0; i < count; i++) {
      await sendTabMessage(tabId, { type: "DOM_FALLBACK_ACTION", action: "key", text });
    }
    return { ok: true, tabId, key: text, repeat: count };
  }

  if (action === "left_click_drag") {
    let sx = startCoordinate?.[0];
    let sy = startCoordinate?.[1];
    let ex = coordinate?.[0];
    let ey = coordinate?.[1];

    if (startRef) {
      const sr = await sendTabMessage(tabId, {
        type: "DOM_RESOLVE_REF",
        ref: startRef,
        scrollIntoView: true,
      });
      if (sr?.error) throw new Error(sr.error);
      [sx, sy] = sr.center;
    }
    if (hasLocator) {
      const er = await sendTabMessage(tabId, {
        type: "DOM_RESOLVE_REF",
        ref,
        selector,
        query,
        scrollIntoView: true,
      });
      if (er?.error) throw new Error(er.error);
      [ex, ey] = er.center;
    }
    if (
      typeof sx !== "number" ||
      typeof sy !== "number" ||
      typeof ex !== "number" ||
      typeof ey !== "number"
    ) {
      throw new Error("left_click_drag requires startRef/startCoordinate and ref/coordinate.");
    }

    const hasCdp = await ensureDebugger(tabId);
    if (!hasCdp) throw new Error("Drag requires Chrome Debugger mode enabled.");

    await sendOverlayMessage(
      tabId,
      {
        type: "OVERLAY_MOVE",
        x: sx,
        y: sy,
        label: `${badgePrefix}Dragging`,
      },
      overlayOpts
    );

    await cdpSend(tabId, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: sx,
      y: sy,
    });
    await cdpSend(tabId, "Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: sx,
      y: sy,
      button: "left",
      clickCount: 1,
    });
    // Glide the visible cursor to the drop point WHILE the real drag moves happen
    const dropGlide = sendOverlayMessage(
      tabId,
      {
        type: "OVERLAY_MOVE",
        x: ex,
        y: ey,
        label: `${badgePrefix}Drop`,
      },
      overlayOpts
    );
    const steps = 10;
    for (let i = 1; i <= steps; i++) {
      if (signal?.aborted) break;
      const ix = Math.round(sx + ((ex - sx) * i) / steps);
      const iy = Math.round(sy + ((ey - sy) * i) / steps);
      await cdpSend(tabId, "Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: ix,
        y: iy,
        button: "left",
      });
      await sleep(16);
    }
    await dropGlide;
    await cdpSend(tabId, "Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: ex,
      y: ey,
      button: "left",
      clickCount: 1,
    });
    return { ok: true, tabId, from: [sx, sy], to: [ex, ey] };
  }

  // Click / hover actions
  let x = coordinate?.[0];
  let y = coordinate?.[1];
  let rect = null;
  let targetLabel = "";
  let resolvedRef = ref || null;
  let targetFrameId = parseScopedRef(ref).frameId;
  let targetLocalRef = parseScopedRef(ref).localRef;
  let offsetResolved = true;

  if (hasLocator) {
    const resolved = await resolveElementAcrossFrames(tabId, {
      ref,
      selector,
      query,
      scrollIntoView: true,
      aimAtText: action === "double_click" || action === "triple_click",
    });
    if (resolved?.error) throw new Error(resolved.error);
    [x, y] = resolved.center;
    rect = resolved.rect;
    targetLabel = resolved.label;
    resolvedRef = resolved.ref;
    targetFrameId = resolved.frameId || 0;
    targetLocalRef = resolved.localRef || targetLocalRef;
    offsetResolved = resolved.offsetResolved !== false;
  }

  if (typeof x !== "number" || typeof y !== "number") {
    throw new Error(`Action "${action}" requires ref, selector, query, or coordinate [x, y].`);
  }

  if (action === "hover") {
    if (offsetResolved) {
      await sendOverlayMessage(
        tabId,
        {
          type: "OVERLAY_MOVE",
          x,
          y,
          rect,
          label: `${badgePrefix}Hover ${targetLabel}`.trim(),
        },
        overlayOpts
      );
    }
    const hasCdp = offsetResolved && (await ensureDebugger(tabId));
    if (hasCdp) {
      await cdpSend(tabId, "Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x,
        y,
        modifiers: modifiersBitmask(modifiers),
      });
      return { ok: true, tabId, x, y, ref: resolvedRef, ...(targetFrameId ? { frameId: targetFrameId } : {}) };
    }
    return await sendFrameMessage(tabId, targetFrameId, {
      type: "DOM_FALLBACK_ACTION",
      action: "hover",
      ref: targetLocalRef,
      coordinate: [x, y],
    });
  }

  const buttonMap = {
    left_click: { button: "left", clickCount: 1, label: "Click" },
    double_click: { button: "left", clickCount: 2, label: "Double click" },
    triple_click: { button: "left", clickCount: 3, label: "Triple click" },
    right_click: { button: "right", clickCount: 1, label: "Right click" },
    middle_click: { button: "middle", clickCount: 1, label: "Middle click" },
  };
  const cfg = buttonMap[action];
  if (!cfg) throw new Error(`Unknown computer action "${action}".`);

  const cdpReady = offsetResolved ? ensureDebugger(tabId) : Promise.resolve(false);
  if (offsetResolved) {
    await sendOverlayMessage(
      tabId,
      {
        type: "OVERLAY_CLICK",
        x,
        y,
        button: cfg.button,
        rect,
        label: `${badgePrefix}${cfg.label}${targetLabel ? ` ${targetLabel}` : ""}`,
      },
      overlayOpts
    );
    if (framePauseMs) await sleep(framePauseMs);
  }

  const hasCdp = await cdpReady;
  if (hasCdp) {
    await cdpClick(tabId, x, y, {
      button: cfg.button,
      clickCount: cfg.clickCount,
      modifiers,
    });
    const selection =
      cfg.clickCount > 1 ? await describeSelection(tabId, targetFrameId, "No text was selected at this point.") : {};
    return {
      ok: true,
      tabId,
      action,
      x,
      y,
      ref: resolvedRef,
      ...(targetFrameId ? { frameId: targetFrameId } : {}),
      ...selection,
    };
  }

  return await sendFrameMessage(tabId, targetFrameId, {
    type: "DOM_FALLBACK_ACTION",
    action,
    ref: targetLocalRef,
    coordinate: [x, y],
  });
}

async function handleRpcRequest(msg, requestWsGen = wsGeneration) {
  await loadSettings();
  const { id, clientId, tool, params = {} } = msg;
  const rpcAbort = new AbortController();
  activeRpcIds.add(id);
  cancelOverlayFinishTimer();
  for (const tid of overlayActiveTabs) {
    chrome.tabs.sendMessage(tid, { type: "OVERLAY_PING_ALIVE" }, { frameId: 0 }).catch(() => {});
  }
  // Hard extension-side deadline strictly below Gemini's 20s remote timeout so every RPC
  // guarantees a clean JSON response (or timeout error) well before Gemini drops the session.
  const rpcDeadlineMs = Math.max(4000, Math.min(Number(msg.timeoutMs) || 16000, 16800));
  let responded = false;
  const replyOnce = (ok, result, error) => {
    if (responded) return;
    responded = true;
    sendRpcResponse(id, ok, result, error);
  };

  // Active RPC keepalive: ping hub + touch a lightweight Chrome API every 5s so Chrome MV3
  // never suspends the service worker during long batches on heavy apps like Google Sheets.
  const activeKeepalive = setInterval(() => {
    if (responded) return;
    touchMv3KeepAlive();
    for (const tid of overlayActiveTabs) {
      chrome.tabs.sendMessage(tid, { type: "OVERLAY_PING_ALIVE" }, { frameId: 0 }).catch(() => {});
    }
    if (!isSocketAliveForGen(requestWsGen)) {
      rpcAbort.abort();
      return;
    }
    try {
      ws.send(JSON.stringify({ type: "ping", activeRpc: id, ts: Date.now() }));
    } catch {
      // ignore
    }
  }, 5000);

  const deadlineTimer = setTimeout(() => {
    if (responded) return;
    rpcAbort.abort();
    const errMsg = `Tool "${tool}" exceeded ${Math.round(rpcDeadlineMs / 1000)}s limit; returned early so My Chrome stays connected. Retry or split into smaller steps.`;
    pushFeed({ tool, summary: errMsg, tabId: params.tabId || null, ok: false });
    replyOnce(false, null, errMsg);
  }, rpcDeadlineMs);

  try {
    await handleRpcRequestInner(msg, replyOnce, requestWsGen, rpcAbort.signal);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    pushFeed({ tool, summary: errMsg, tabId: params.tabId || null, ok: false });
    replyOnce(false, null, errMsg);
  } finally {
    rpcAbort.abort();
    activeRpcIds.delete(id);
    clearTimeout(deadlineTimer);
    clearInterval(activeKeepalive);
    if (activeRpcIds.size === 0 && overlayActiveTabs.size > 0) {
      scheduleOverlayFinish(OVERLAY_FINISH_IDLE_MS);
    }
  }
}

async function handleRpcRequestInner(
  msg,
  sendReply,
  requestWsGen = wsGeneration,
  rpcSignal = null
) {
  const { id, clientId, tool, params = {} } = msg;
  const sendRpcResponse = (_id, ok, result, error) => sendReply(ok, result, error);

  if (
    paused &&
    ![
      "tabs_context",
      "tabs_activate",
      "tabs_close",
      "read_console_messages",
      "read_network_requests",
    ].includes(tool)
  ) {
    throw new Error(
      "My Chrome is paused by user. Turn ON the switch in the My Chrome popup to continue."
    );
  }

    // Sequential & lightweight bulk screenshots across open tabs (or specified tabIds)
    if (tool === "bulk_screenshots") {
      const groupId = await getAgentGroupId();
      const maxTabs = Math.max(1, Math.min(20, Number(params.maxTabs) || 10));
      const fmt = params.format === "png" ? "png" : "jpeg";
      const q = Math.max(10, Math.min(100, Number(params.quality) || 35));
      const maxWidth = Math.max(240, Math.min(1920, Number(params.maxWidth) || 640));

      let allTabs = await chrome.tabs.query({});
      if (Array.isArray(params.tabIds) && params.tabIds.length > 0) {
        const wanted = new Set(params.tabIds);
        allTabs = allTabs.filter((t) => wanted.has(t.id));
      } else {
        allTabs = allTabs.filter((t) => isTabControllable(t, groupId));
      }

      const skipped = [];
      const candidates = [];
      for (const t of allTabs) {
        const skipInfo = getScreenshotSkipInfo(t, t.id);
        if (skipInfo) {
          skipped.push(skipInfo);
        } else if (candidates.length < maxTabs) {
          candidates.push(t);
        }
      }

      // Bounded 4-way parallel capture pool with automatic temporary-debugger cleanup (3-4x faster!)
      const screenshotsByIdx = new Array(candidates.length);
      const bulkStartedAt = Date.now();
      let nextIdx = 0;
      const CONCURRENCY = Math.min(4, Math.max(1, candidates.length));

      const captureWorker = async () => {
        while (true) {
          const idx = nextIdx++;
          if (idx >= candidates.length) break;
          const candidate = candidates[idx];
          if (rpcSignal?.aborted || Date.now() - bulkStartedAt >= 13500) {
            skipped.push({
              tabId: candidate.id,
              title: candidate.title || "",
              url: candidate.url || "",
              skipped: true,
              reason: "Stopped early to stay under 20s response limit",
            });
            continue;
          }
          const wasAttached = attachedDebuggerTabs.has(candidate.id);
          try {
            const freshTab = await chrome.tabs.get(candidate.id).catch(() => null);
            const skipNow = getScreenshotSkipInfo(freshTab, candidate.id);
            if (skipNow) {
              skipped.push(skipNow);
              continue;
            }

            const item = await withTimeout(
              (async () => {
                const hasCdp = await ensureDebugger(freshTab.id);
                if (!hasCdp) {
                  return {
                    tabId: freshTab.id,
                    title: freshTab.title || "",
                    url: freshTab.url || "",
                    skipped: false,
                    error: "Debugger unavailable for background capture",
                  };
                }

                const cdpParams = {
                  format: fmt,
                  optimizeForSpeed: true,
                  captureBeyondViewport: false,
                };
                if (fmt === "jpeg") cdpParams.quality = q;

                const metrics = await chrome.debugger
                  .sendCommand({ tabId: freshTab.id }, "Page.getLayoutMetrics")
                  .catch(() => null);
                const vp = metrics?.cssVisualViewport || metrics?.visualViewport;
                const vpW = Math.max(1, Math.round(vp?.clientWidth || freshTab.width || 1280));
                const vpH = Math.max(1, Math.round(vp?.clientHeight || freshTab.height || 720));
                const vpX = Math.max(0, Math.round(vp?.pageX || 0));
                const vpY = Math.max(0, Math.round(vp?.pageY || 0));
                const scale = vpW > maxWidth ? Number((maxWidth / vpW).toFixed(3)) : 1;

                cdpParams.clip = {
                  x: vpX,
                  y: vpY,
                  width: vpW,
                  height: vpH,
                  scale,
                };

                const shot = await chrome.debugger.sendCommand(
                  { tabId: freshTab.id },
                  "Page.captureScreenshot",
                  cdpParams
                );
                const bytesApprox = Math.round((shot.data.length * 3) / 4);
                return {
                  tabId: freshTab.id,
                  title: freshTab.title || "",
                  url: freshTab.url || "",
                  mimeType: fmt === "png" ? "image/png" : "image/jpeg",
                  bytesApprox,
                  base64: shot.data,
                };
              })(),
              3500,
              "Tab screenshot timed out"
            );
            screenshotsByIdx[idx] = item;
          } catch (err) {
            screenshotsByIdx[idx] = {
              tabId: candidate.id,
              title: candidate.title || "",
              url: candidate.url || "",
              skipped: false,
              error: err instanceof Error ? err.message : String(err),
            };
          } finally {
            if (!wasAttached && attachedDebuggerTabs.has(candidate.id)) {
              attachedDebuggerTabs.delete(candidate.id);
              chrome.debugger.detach({ tabId: candidate.id }).catch(() => {});
            }
          }
        }
      };

      await Promise.all(Array.from({ length: CONCURRENCY }, () => captureWorker()));
      const screenshots = screenshotsByIdx.filter(Boolean);

      const capturedCount = screenshots.filter((s) => typeof s.base64 === "string").length;
      const totalBytes = screenshots.reduce((sum, s) => sum + (s.bytesApprox || 0), 0);
      pushFeed({
        tool: "bulk_screenshots",
        summary: `Captured ${capturedCount}/${candidates.length} tabs (${Math.round(totalBytes / 1024)} KB, ${skipped.length} skipped)`,
        ok: true,
      });
      sendRpcResponse(id, true, {
        ok: true,
        count: capturedCount,
        totalBytes,
        skipped,
        screenshots,
      });
      return;
    }

    // Tools that manage multiple tabs
    if (tool === "tabs_context") {
      const groupId = await getAgentGroupId();
      let tabs = await chrome.tabs.query({});
      if (!params.includeAll) {
        tabs = tabs.filter((t) => isTabControllable(t, groupId));
      }
      if (tabs.length === 0 && params.createIfEmpty) {
        const created = await chrome.tabs.create({ url: "about:blank", active: true });
        await addTabsToAgentGroup([created.id]);
        rememberClientTab(clientId, created.id);
        tabs = [created];
      }
      const newGroupId = await getAgentGroupId();
      const activeTab = await getActiveTabInCurrentWindow();
      const result = {
        paused,
        controlMode: settings.controlMode,
        agentGroupId: newGroupId,
        sidePanelOpen: sidePanelPorts.size > 0,
        sidePanelActiveTabId: sidePanelAutoSharedTabId,
        activeTabId: activeTab?.id || null,
        tabs: tabs.map((t) => formatTabInfo(t, newGroupId)),
      };
      sendRpcResponse(id, true, result);
      return;
    }

    if (tool === "tabs_create") {
      const urls =
        Array.isArray(params.urls) && params.urls.length > 0
          ? params.urls.map(normalizeUrl)
          : params.count && params.count > 1
          ? Array.from({ length: Math.min(20, params.count) }, () =>
              normalizeUrl(params.url || "about:blank")
            )
          : [normalizeUrl(params.url || "about:blank")];

      const isBatch = urls.length > 1;
      const shouldActivate =
        typeof params.active === "boolean" ? params.active : !isBatch;
      const shouldWait =
        typeof params.waitForLoad === "boolean"
          ? params.waitForLoad
          : Boolean(params.find || params.readPage);
      const shouldFocusWindow =
        shouldActivate &&
        (typeof params.focusWindow === "boolean" ? params.focusWindow : !isBatch);

      const navStartedAt = Date.now();
      const createdTabs = await Promise.all(
        urls.map((u, idx) =>
          chrome.tabs.create({
            url: u,
            active: shouldActivate && idx === 0,
          })
        )
      );

      const createdIds = createdTabs.map((t) => t.id);
      if (!shouldWait) {
        createdIds.forEach((tid, idx) => {
          if (urls[idx] !== "about:blank") {
            deferredLoadTabs.set(tid, { url: urls[idx], startedAt: navStartedAt });
          }
        });
      }
      if (shouldFocusWindow) {
        await chrome.windows
          .update(createdTabs[0].windowId, { focused: true })
          .catch(() => {});
      }
      const groupId = await addTabsToAgentGroup(createdIds);

      if (params.agentName) {
        createdIds.forEach((tid, i) => {
          tabAgentLabels.set(tid, isBatch ? `${params.agentName} #${i + 1}` : params.agentName);
        });
      }

      if (clientId && createdIds.length > 0) {
        for (const tid of createdIds) rememberClientTab(clientId, tid);
        clientLastTabMap.set(clientId, createdIds[0]);
      }

      if (shouldWait) {
        await Promise.all(
          createdIds.map((tid, idx) =>
            urls[idx] === "about:blank"
              ? Promise.resolve()
              : waitForTabLoad(tid, {
                  timeoutMs: 9000,
                  settleMs: 120,
                  settleAfterCompleteMs: 35,
                  expectNavigation: true,
                  expectedUrl: urls[idx],
                  startedAt: navStartedAt,
                })
          )
        );
      }

      const refreshed = await Promise.all(createdIds.map((tid) => chrome.tabs.get(tid)));
      // Only activate overlay on the foreground awaited tab — avoids 20-tab script-injection stalls on batch opens!
      if (shouldWait) {
        for (const t of refreshed) {
          if (t.active && !isRestrictedUrl(t.url) && t.url && t.url !== "about:blank") {
            await ensureOverlayActive(t.id, true, tabAgentLabels.get(t.id), { tabActive: true });
          }
        }
      }

      let inspectExtra = {};
      if (!isBatch && createdIds[0] && (params.find || params.readPage)) {
        inspectExtra = await runOptionalInspect(createdIds[0], {
          find: params.find,
          readPage: params.readPage,
        });
      }

      pushFeed({
        tool: "tabs_create",
        summary: isBatch ? `Opened ${createdIds.length} parallel tabs` : `Opened ${urls[0]}`,
        tabId: createdIds[0],
        ok: true,
      });

      sendRpcResponse(id, true, {
        tabId: createdIds[0],
        tabIds: createdIds,
        agentGroupId: groupId,
        tabs: refreshed.map((t) => ({ ...formatTabInfo(t, groupId), status: t.status })),
        ...inspectExtra,
      });
      return;
    }

    if (tool === "tabs_activate") {
      const tab = await chrome.tabs.get(params.tabId);
      if (params.focusWindow !== false) {
        await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
      }
      await chrome.tabs.update(tab.id, { active: true });
      rememberClientTab(clientId, tab.id);
      pushFeed({ tool: "tabs_activate", summary: `Focused tab ${tab.id}`, tabId: tab.id, ok: true });
      sendRpcResponse(id, true, { ok: true, tabId: tab.id });
      return;
    }

    if (tool === "tabs_close") {
      let toClose = [];
      if (params.closeAllAgentTabs) {
        const groupId = await getAgentGroupId();
        if (groupId !== null) {
          const all = await chrome.tabs.query({ groupId });
          // Leave tabs that another AI is using right now
          toClose = all.map((t) => t.id).filter((tid) => !isUsedByAnotherClient(tid, clientId));
        }
      } else if (Array.isArray(params.tabIds)) {
        toClose = params.tabIds;
      } else if (typeof params.tabId === "number") {
        toClose = [params.tabId];
      }

      if (toClose.length > 0) {
        for (const tid of toClose) {
          if (attachedDebuggerTabs.has(tid)) {
            await chrome.debugger.detach({ tabId: tid }).catch(() => {});
            attachedDebuggerTabs.delete(tid);
          }
          sharedTabIds.delete(tid);
          tabAgentLabels.delete(tid);
        }
        await chrome.tabs.remove(toClose).catch(() => {});
      }
      pushFeed({
        tool: "tabs_close",
        summary: `Closed ${toClose.length} tab(s)`,
        tabId: toClose[0] || null,
        ok: true,
      });
      sendRpcResponse(id, true, { ok: true, closedTabIds: toClose });
      return;
    }

    // 1-Shot openUrl inside batch_actions: create tab in Gemini group + run all steps in ONE call!
    let targetTab = null;
    if (tool === "batch_actions" && params.openUrl && typeof params.tabId !== "number") {
      const targetUrl = normalizeUrl(params.openUrl);
      const openStartedAt = Date.now();
      const created = await chrome.tabs.create({
        url: targetUrl,
        active: params.active !== false,
      });
      await addTabsToAgentGroup([created.id]);
      if (params.agentName) tabAgentLabels.set(created.id, params.agentName);
      rememberClientTab(clientId, created.id);
      if (targetUrl !== "about:blank") {
        await waitForTabLoad(created.id, {
          timeoutMs: 8500,
          settleMs: 80,
          settleAfterCompleteMs: 25,
          fastDomExit: Array.isArray(params.actions) && params.actions.length > 0,
          expectNavigation: true,
          expectedUrl: targetUrl,
          startedAt: openStartedAt,
        });
      }
      targetTab = (await chrome.tabs.get(created.id)) || created;
    } else {
      const autoCreate = tool === "navigate";
      const isScreenshotCall = tool === "computer" && params.action === "screenshot";
      targetTab = await resolveTargetTab(clientId, params.tabId, {
        autoCreate,
        allowSkippedScreenshotFallback: isScreenshotCall,
        agentName: params.agentName,
      });
    }

    if (tool === "navigate") {
      deferredLoadTabs.delete(targetTab.id);
    } else {
      targetTab = await waitForDeferredLoad(targetTab);
    }

    const tab = targetTab;

    // Pure read-only tools bypass the per-tab mutation lock so parallel reads
    // (read_page + get_page_text + find) run concurrently with zero queue delay.
    const isReadOnlyTool =
      tool === "read_page" ||
      tool === "get_page_text" ||
      tool === "find" ||
      tool === "read_console_messages" ||
      tool === "read_network_requests";

    const runTabTool = async () => {
      const tabIsActive = Boolean(tab.active);
      const isScreenshotCall = tool === "computer" && params.action === "screenshot";
      if (
        tabIsActive &&
        !isRestrictedUrl(tab.url) &&
        !tab.discarded &&
        tool !== "navigate" &&
        !isScreenshotCall &&
        !isReadOnlyTool
      ) {
        await ensureOverlayActive(tab.id, true, toolActiveLabel(tool, params, tab.id), {
          tabActive: true,
        });
      }

      if (tool === "navigate") {
        const target = String(params.url || "").trim();
        const prevUrl = tab.url || "";
        const prevNavToken = await stampBeforeNavigation(tab.id);
        const navStartedAt = Date.now();
        injectedTabs.delete(tab.id);
        recentDomReady.delete(tab.id);
        if (target === "back") {
          await chrome.tabs.goBack(tab.id);
        } else if (target === "forward") {
          await chrome.tabs.goForward(tab.id);
        } else if (target === "reload") {
          await chrome.tabs.reload(tab.id);
        } else {
          await chrome.tabs.update(tab.id, { url: normalizeUrl(target) });
        }
        let updated = await chrome.tabs.get(tab.id);
        if (params.waitForLoad !== false) {
          updated =
            (await waitForTabLoad(tab.id, {
              timeoutMs: 9000,
              settleAfterCompleteMs: 35,
              settleMs: 140,
              expectNavigation: true,
              previousUrl: prevUrl,
              prevNavToken,
              expectedUrl:
                target === "back" || target === "forward" || target === "reload"
                  ? ""
                  : normalizeUrl(target),
              startedAt: navStartedAt,
            })) || updated;
        }
        // Re-fetch fresh tab metadata & invalidate cached script state before inspecting the NEW page
        injectedTabs.delete(tab.id);
        updated = (await chrome.tabs.get(tab.id).catch(() => null)) || updated;
        if (!isRestrictedUrl(updated.url) && updated.active) {
          await ensureOverlayActive(
            tab.id,
            true,
            params.agentName || tabAgentLabels.get(tab.id),
            { tabActive: true }
          );
        }
        const inspectExtra =
          params.find || params.readPage
            ? await runOptionalInspect(tab.id, {
                find: params.find,
                readPage: params.readPage,
              })
            : {};
        pushFeed({ tool: "navigate", summary: updated.url || target, tabId: tab.id, ok: true });
        return {
          ok: true,
          tabId: tab.id,
          url: updated.url,
          title: updated.title,
          status: updated.status,
          ...(updated._partialLoad ? { partialLoad: true } : {}),
          ...inspectExtra,
        };
      }

      if (tool === "upload_file") {
        const upRes = await uploadFileOnTab(tab.id, params);
        pushFeed({
          tool: "upload_file",
          summary: `Attached ${upRes.attachedCount} file(s)`,
          tabId: tab.id,
          ok: true,
        });
        return upRes;
      }

      if (tool === "read_page") {
        const res = await readPageMultiFrame(tab.id, {
          filter: params.filter || "interactive",
          depth: params.depth ?? 30,
          refId: params.refId || null,
          maxChars: params.maxChars ?? 10000,
          visibleOnly: Boolean(params.visibleOnly),
          backgroundTab: !tab.active,
        });
        if (res?.error) throw new Error(res.error);
        pushFeed({
          tool: "read_page",
          summary: `${res.elementCount} refs (${params.filter || "interactive"})${res.iframeCount ? ` +${res.iframeCount} iframe` : ""}`,
          tabId: tab.id,
          ok: true,
        });
        return { tabId: tab.id, ...res };
      }

      if (tool === "find") {
        const highlightTop = settings.showOverlay && !paused && Boolean(tab.active);
        const res = await findMultiFrame(tab.id, {
          query: params.query,
          maxResults: params.maxResults ?? 12,
          highlightTop,
          backgroundTab: !tab.active,
        });
        if (highlightTop && res?.matches?.length > 0) {
          cancelOverlayFinishTimer();
          overlayActiveTabs.add(tab.id);
        }
        pushFeed({
          tool: "find",
          summary: `"${params.query}" -> ${res.matches?.length || 0} match(es)`,
          tabId: tab.id,
          ok: true,
        });
        return { tabId: tab.id, ...res };
      }

      if (tool === "get_page_text") {
        const res = await getPageTextMultiFrame(tab.id, {
          maxChars: params.maxChars ?? 30000,
          selector: params.selector || null,
        });
        if (res?.error) throw new Error(res.error);
        pushFeed({
          tool: "get_page_text",
          summary: `${res.charCount} chars`,
          tabId: tab.id,
          ok: true,
        });
        return { tabId: tab.id, ...res };
      }

      if (tool === "form_input") {
        const fields =
          Array.isArray(params.fields) && params.fields.length > 0
            ? params.fields
            : params.ref || params.selector || params.query
            ? [
                {
                  ref: params.ref,
                  selector: params.selector,
                  query: params.query,
                  value: params.value,
                },
              ]
            : [];
        if (fields.length === 0) {
          throw new Error("form_input requires ref/selector/query+value or fields array.");
        }
        const wantEffect = Boolean(params.submit) && !params.skipPageEffect;
        const res = await withPageEffect(
          tab.id,
          wantEffect,
          () => formInputMultiFrame(tab.id, fields, Boolean(params.submit)),
          12
        );
        pushFeed({
          tool: "form_input",
          summary: `Filled ${fields.length} field(s)${params.submit ? " & submitted" : ""}`,
          tabId: tab.id,
          ok: res.ok,
        });
        return { tabId: tab.id, ...res };
      }

      if (tool === "computer") {
        const wantEffect =
          PAGE_EFFECT_ACTIONS.has(params.action) && !params.skipPageEffect;
        const settleMs = params.action === "type" ? 0 : 12;
        const res = await withPageEffect(
          tab.id,
          wantEffect,
          () => runComputerAction(tab.id, params, { tabActive: tabIsActive, signal: rpcSignal }),
          settleMs
        );
        pushFeed({
          tool: `computer:${params.action}`,
          summary:
            params.action === "screenshot"
              ? res?.skipped
                ? `Skipped: ${res.reason}`
                : res?.error
                  ? `Screenshot error: ${res.error}`
                  : res?.clipped
                    ? `Cropped screenshot (${res.clip?.width}x${res.clip?.height})`
                    : "Viewport screenshot"
              : params.ref ||
                params.selector ||
                params.query ||
                params.text ||
                params.scrollDirection ||
                params.action,
          tabId: tab.id,
          ok: !res?.error,
        });
        return res;
      }

      if (tool === "javascript_tool") {
        const jsRes = await runJavaScriptOnTab(
          tab.id,
          params.code,
          params.agentName || tabAgentLabels.get(tab.id),
          { tabActive: tabIsActive }
        );
        pushFeed({
          tool: "javascript_tool",
          summary: `Executed JS (${jsRes.mode.toUpperCase()})`,
          tabId: tab.id,
          ok: true,
        });
        return { tabId: tab.id, result: jsRes.result };
      }

      if (tool === "read_console_messages") {
        await ensureDebugger(tab.id, { enableConsole: true });
        let items = consoleLogs.get(tab.id) || [];
        if (params.onlyErrors) {
          items = items.filter((e) => e.level === "error" || e.level === "assert");
        }
        if (params.pattern) {
          const re = new RegExp(params.pattern, "i");
          items = items.filter((e) => re.test(e.text));
        }
        const limit = Math.max(1, Math.min(500, Number(params.limit) || 100));
        const sliced = items.slice(-limit);
        if (params.clear) consoleLogs.set(tab.id, []);
        return { tabId: tab.id, count: sliced.length, messages: sliced };
      }

      if (tool === "read_network_requests") {
        await ensureDebugger(tab.id, { enableNetwork: true });
        let items = networkLogs.get(tab.id) || [];
        if (params.urlPattern) {
          const re = new RegExp(params.urlPattern, "i");
          items = items.filter((r) => re.test(r.url));
        }
        const limit = Math.max(1, Math.min(500, Number(params.limit) || 100));
        const sliced = items.slice(-limit);
        if (params.clear) {
          networkLogs.set(tab.id, []);
          networkReqIndex.delete(tab.id);
        }
        return { tabId: tab.id, count: sliced.length, requests: sliced };
      }

      if (tool === "resize_window") {
        const win = await chrome.windows.update(tab.windowId, {
          width: params.width,
          height: params.height,
          state: "normal",
        });
        return { ok: true, windowId: win.id, width: win.width, height: win.height };
      }

      if (tool === "batch_actions") {
        // If openUrl was passed TOGETHER with an explicit tabId, navigate that tab first
        if (params.openUrl && typeof params.tabId === "number") {
          const prevUrl = tab.url || "";
          const prevNavToken = await stampBeforeNavigation(tab.id);
          const navStartedAt = Date.now();
          injectedTabs.delete(tab.id);
          recentDomReady.delete(tab.id);
          const nextUrl = normalizeUrl(params.openUrl);
          await chrome.tabs.update(tab.id, { url: nextUrl });
          await waitForTabLoad(tab.id, {
            timeoutMs: 9000,
            settleAfterCompleteMs: 25,
            settleMs: 80,
            fastDomExit: Array.isArray(params.actions) && params.actions.length > 0,
            expectNavigation: true,
            previousUrl: prevUrl,
            prevNavToken,
            expectedUrl: nextUrl,
            startedAt: navStartedAt,
          });
          injectedTabs.delete(tab.id);
          await ensureOverlayActive(
            tab.id,
            true,
            params.agentName || tabAgentLabels.get(tab.id),
            { tabActive: tabIsActive }
          );
        }

        const actions = Array.isArray(params.actions) ? params.actions : [];
        const stepResults = [];
        const batchStartedAt = Date.now();
        const nonBlockingBatchOverlay = actions.length >= 2;
        // Safe time budget strictly under Gemini's 20s timeout: returns partial progress cleanly instead of disconnecting
        const batchBudgetMs = Math.max(5000, Math.min(Number(params.timeoutMs) || 13500, 15000));
        let budgetExceeded = false;
        const batchBefore = params.skipPageEffect ? null : await getPageStateQuick(tab.id);
        const batchHasEffect =
          !params.skipPageEffect &&
          (Boolean(params.openUrl) ||
            actions.some((a) => PAGE_EFFECT_ACTIONS.has(a?.type) || a?.type === "navigate"));

        for (let i = 0; i < actions.length; i++) {
          if (rpcSignal?.aborted || !isSocketAliveForGen(requestWsGen)) {
            throw new Error(
              `Batch aborted or WebSocket disconnected at step ${i}/${actions.length} (retryable).`
            );
          }
          if (i > 0 && Date.now() - batchStartedAt >= batchBudgetMs) {
            budgetExceeded = true;
            break;
          }
          const act = actions[i];
          if (act.type === "upload_file") {
            const r = await uploadFileOnTab(tab.id, act);
            stepResults.push({ step: i, type: "upload_file", ...r });
          } else if (act.type === "form_input") {
            const r = await formInputMultiFrame(
              tab.id,
              [
                {
                  ref: act.ref,
                  selector: act.selector,
                  query: act.query,
                  value: act.value,
                },
              ],
              Boolean(act.submit)
            );
            stepResults.push({ step: i, type: act.type, ...r });
          } else if (act.type === "navigate") {
            const curTab = await chrome.tabs.get(tab.id).catch(() => null);
            const prevUrl = curTab?.url || "";
            const prevNavToken = await stampBeforeNavigation(tab.id);
            const navStartedAt = Date.now();
            injectedTabs.delete(tab.id);
            recentDomReady.delete(tab.id);
            const nextUrl = normalizeUrl(act.url);
            await chrome.tabs.update(tab.id, { url: nextUrl });
            const navUpdated = await waitForTabLoad(tab.id, {
              timeoutMs: Math.min(9500, Number(act.timeoutMs) || 9000),
              settleAfterCompleteMs: 25,
              settleMs: 80,
              fastDomExit: i < actions.length - 1,
              expectNavigation: true,
              previousUrl: prevUrl,
              prevNavToken,
              expectedUrl: nextUrl,
              startedAt: navStartedAt,
            });
            injectedTabs.delete(tab.id);
            await ensureOverlayActive(
              tab.id,
              true,
              params.agentName || tabAgentLabels.get(tab.id),
              { tabActive: tabIsActive }
            );
            stepResults.push({
              step: i,
              type: "navigate",
              ok: true,
              url: navUpdated?.url || nextUrl,
              status: navUpdated?.status || "complete",
            });
          } else if (act.type === "wait_for") {
            const r = await sendTabMessage(tab.id, {
              type: "DOM_WAIT_FOR",
              selector: act.selector || null,
              query: act.query || null,
              text: act.text || null,
              state: act.state || "visible",
              timeoutMs: Math.max(500, Math.min(Number(act.timeoutMs) || 6000, 9000)),
            });
            if (r?.ok === false && !act.optional) {
              throw new Error(r.error || `Step ${i} (wait_for) timed out.`);
            }
            if (r?.error && r.ok !== false) throw new Error(r.error);
            stepResults.push({ step: i, type: "wait_for", ...r });
          } else if (act.type === "js") {
            const jsRes = await runJavaScriptOnTab(
              tab.id,
              act.code,
              params.agentName || tabAgentLabels.get(tab.id),
              { tabActive: tabIsActive }
            );
            stepResults.push({ step: i, type: "js", ok: true, result: jsRes.result });
          } else {
            const r = await runComputerAction(
              tab.id,
              {
                ...act,
                action: act.type,
                agentName: params.agentName,
              },
              {
                tabActive: tabIsActive,
                nonBlockingOverlay: nonBlockingBatchOverlay,
                signal: rpcSignal,
              }
            );
            stepResults.push({ step: i, type: act.type, ...r });
          }
        }

        pushFeed({
          tool: "batch_actions",
          summary: `${params.openUrl ? `Opened ${params.openUrl} + ` : ""}Ran ${
            actions.length
          } batched step(s)`,
          tabId: tab.id,
          ok: true,
        });

        const batchResult = {
          ok: true,
          tabId: tab.id,
          count: stepResults.length,
          totalRequested: actions.length,
          ...(budgetExceeded
            ? {
                partial: true,
                remainingCount: actions.length - stepResults.length,
                nextStepIndex: stepResults.length,
              }
            : {}),
          results: stepResults,
        };
        if (batchHasEffect) {
          const page = await describePageEffect(tab.id, batchBefore, batchStartedAt, 12).catch(
            () => null
          );
          if (page) batchResult.page = page;
        }
        return batchResult;
      }

      throw new Error(`Unknown tool "${tool}".`);
    };

    const result = isReadOnlyTool ? await runTabTool() : await withTabLock(tab.id, runTabTool, 15500);

    sendRpcResponse(id, true, result);
}

// =========================================================================
// Chrome Lifecycle, Side Panel, Tab Adoption & Stop Handler
// =========================================================================

function safePostMessage(port, msg) {
  try {
    port.postMessage(msg);
  } catch {
    sidePanelPorts.delete(port);
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "sidepanel") return;
  sidePanelPorts.add(port);

  port.onMessage.addListener(async (msg) => {
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "SP_GET_STATE") {
      safePostMessage(port, await buildSidePanelState());
      return;
    }

    if (msg.type === "SP_TOGGLE_PAUSE") {
      paused = !paused;
      if (paused) {
        cancelOverlayFinishTimer();
        overlayActiveTabs.clear();
        await detachAllDebuggers();
        const tabs = await chrome.tabs.query({});
        for (const t of tabs) {
          chrome.tabs.sendMessage(t.id, { type: "OVERLAY_SET_ACTIVE", active: false }).catch(() => {});
        }
      }
      broadcastSidePanelState(true);
      return;
    }

    if (msg.type === "SP_TOGGLE_SHARE_TAB") {
      const tabId = msg.tabId;
      if (typeof tabId === "number") {
        if (sharedTabIds.has(tabId)) {
          sharedTabIds.delete(tabId);
          if (sidePanelAutoSharedTabId === tabId) sidePanelAutoSharedTabId = null;
        } else {
          sharedTabIds.add(tabId);
        }
      }
      broadcastSidePanelState(true);
      return;
    }

    if (msg.type === "SP_FOCUS_TAB" && typeof msg.tabId === "number") {
      await chrome.tabs.update(msg.tabId, { active: true }).catch(() => {});
      return;
    }

    if (msg.type === "SP_CLOSE_TAB" && typeof msg.tabId === "number") {
      await chrome.tabs.remove(msg.tabId).catch(() => {});
      broadcastSidePanelState(true);
      return;
    }

    if (msg.type === "SP_CLOSE_AGENT_TABS") {
      const groupId = await getAgentGroupId();
      if (groupId !== null) {
        const tabs = await chrome.tabs.query({ groupId });
        const ids = tabs.map((t) => t.id);
        if (ids.length > 0) await chrome.tabs.remove(ids).catch(() => {});
      }
      broadcastSidePanelState(true);
      return;
    }

    if (msg.type === "SP_UPDATE_SETTINGS" && msg.patch) {
      const portChanged = msg.patch.port && Number(msg.patch.port) !== settings.port;
      await saveSettings(msg.patch);
      if (portChanged) connectWebSocket(true);
      broadcastSidePanelState(true);
      return;
    }

    if (msg.type === "SP_CLEAR_FEED") {
      actionFeed.length = 0;
      broadcastSidePanelState(true);
      return;
    }

    if (msg.type === "SP_RECONNECT") {
      connectWebSocket(true);
      broadcastSidePanelState(true);
      return;
    }

    if (msg.type === "SP_RELOAD_EXT") {
      await detachAllDebuggers();
      chrome.runtime.reload();
    }
  });

  port.onDisconnect.addListener(() => {
    sidePanelPorts.delete(port);
    if (sidePanelPorts.size === 0) {
      sidePanelAutoSharedTabId = null;
    }
  });

  (async () => {
    if (settings.autoShareOnSidePanel) {
      const active = await getActiveTabInCurrentWindow();
      if (active && !isRestrictedUrl(active.url)) {
        sidePanelAutoSharedTabId = active.id;
      }
    }
    connectWebSocket();
    broadcastSidePanelState(true);
  })();
});

async function callHubApi(pathname, method = "GET", body = null) {
  try {
    const headers = { "x-agy-ext": chrome.runtime.id };
    if (body) headers["Content-Type"] = "application/json";
    const res = await fetch(`http://127.0.0.1:${settings.port}${pathname}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return { ok: false, status: res.status };
    return await res.json();
  } catch (err) {
    return { ok: false, error: err?.message || "Hub unreachable" };
  }
}

async function setMasterEnabled(nextEnabled, provider) {
  const chosenProvider = provider || settings.tunnelProvider || "local";
  await saveSettings({ enabled: Boolean(nextEnabled), tunnelProvider: chosenProvider });

  if (!nextEnabled) {
    paused = true;
    cancelOverlayFinishTimer();
    overlayActiveTabs.clear();
    await detachAllDebuggers();
    const tabs = await chrome.tabs.query({}).catch(() => []);
    for (const t of tabs) {
      chrome.tabs.sendMessage(t.id, { type: "OVERLAY_SET_ACTIVE", active: false }).catch(() => {});
    }
    disconnectWebSocket();
    const remoteRes = await callHubApi("/remote/stop", "POST", {});
    updateActionBadge();
    return { ok: true, enabled: false, remote: remoteRes?.remote || { running: false, status: "off" } };
  }

  paused = false;
  // If hub is offline when the user switches the extension ON, launch it immediately!
  if (!(await probeHubHealth(800))) {
    await ensureHubViaNativeHost(true);
  }
  connectWebSocket(true);
  const remoteRes = await callHubApi("/remote/start", "POST", { provider: chosenProvider });
  updateActionBadge();
  return { ok: true, enabled: true, remote: remoteRes?.remote || { running: false, status: "error" } };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === "AGY_DOM_READY") {
    if (sender?.tab?.id) {
      injectedTabs.add(sender.tab.id);
      notifyDomReadyWaiters(sender.tab.id, {
        url: msg.url || sender.tab.url || "",
        readyState: msg.readyState || "interactive",
      });
    }
    return false;
  }

  if (msg?.type === "AGY_USER_STOP") {
    setMasterEnabled(false).then(() => sendResponse({ ok: true }));
    return true;
  }

  if (msg?.type === "POPUP_GET_STATE") {
    (async () => {
      await loadSettings();
      let [activeTab, statusRes] = await Promise.all([
        getActiveTabInCurrentWindow().catch(() => null),
        callHubApi("/remote/status", "GET"),
      ]);
      if (settings.enabled && !statusRes?.ok) {
        const launched = await ensureHubViaNativeHost(false);
        if (launched) {
          statusRes = await callHubApi("/remote/status", "GET");
        }
      }
      if (settings.enabled && statusRes?.ok && !wsConnected) {
        connectWebSocket();
      }
      const activeProvider = statusRes?.remote?.provider || settings.tunnelProvider || "local";
      if (activeProvider !== settings.tunnelProvider) {
        saveSettings({ tunnelProvider: activeProvider }).catch(() => {});
      }
      sendResponse({
        ok: true,
        enabled: Boolean(settings.enabled),
        paused,
        wsConnected,
        hubReachable: Boolean(statusRes?.ok),
        tunnelProvider: activeProvider,
        remote: statusRes?.remote || { running: false, status: "off", provider: activeProvider },
        activeTab: activeTab
          ? { id: activeTab.id, title: activeTab.title || "", url: activeTab.url || "" }
          : null,
      });
    })();
    return true;
  }

  if (msg?.type === "POPUP_SET_ENABLED") {
    setMasterEnabled(Boolean(msg.enabled), msg.provider).then((res) => sendResponse(res));
    return true;
  }

  if (msg?.type === "POPUP_SWITCH_PROVIDER") {
    (async () => {
      const provider =
        msg.provider === "tailscale" || msg.provider === "serveo" || msg.provider === "cloudflare"
          ? msg.provider
          : "local";
      await saveSettings({ tunnelProvider: provider });
      if (!settings.enabled) {
        sendResponse({ ok: true, enabled: false, remote: { running: false, status: "off", provider } });
        return;
      }
      const res = await callHubApi("/remote/start", "POST", { provider });
      sendResponse({ ok: true, enabled: true, remote: res?.remote || { running: false, status: "error", provider } });
    })();
    return true;
  }

  return false;
});

chrome.tabs.onActivated.addListener(async (activeInfo) => {
  if (sidePanelPorts.size > 0 && settings.autoShareOnSidePanel) {
    const tab = await chrome.tabs.get(activeInfo.tabId).catch(() => null);
    if (tab && !isRestrictedUrl(tab.url)) {
      sidePanelAutoSharedTabId = tab.id;
    }
  }
  if (settings.enabled && (!ws || ws.readyState !== WebSocket.OPEN)) {
    connectWebSocket(false);
  }
  broadcastSidePanelState(false);
});

chrome.tabs.onCreated.addListener(async (tab) => {
  if (!tab.openerTabId) return;
  recentOpenedTabs.set(tab.openerTabId, {
    tabId: tab.id,
    url: tab.pendingUrl || tab.url || "",
    at: Date.now(),
  });
  const groupId = await getAgentGroupId();
  const opener = await chrome.tabs.get(tab.openerTabId).catch(() => null);
  if (!opener) return;

  if (groupId !== null && opener.groupId === groupId) {
    await addTabsToAgentGroup([tab.id]);
  } else if (sharedTabIds.has(opener.id)) {
    sharedTabIds.add(tab.id);
  }
  broadcastSidePanelState(false);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  deferredLoadTabs.delete(tabId);
  sharedTabIds.delete(tabId);
  attachedDebuggerTabs.delete(tabId);
  activeNativeDialogs.delete(tabId);
  injectedTabs.delete(tabId);
  overlayActiveTabs.delete(tabId);
  contentScriptInjectInFlight.delete(tabId);
  domReadyWaiters.delete(tabId);
  recentDomReady.delete(tabId);
  lastCursorPos.delete(tabId);
  consoleLogs.delete(tabId);
  networkLogs.delete(tabId);
  networkReqIndex.delete(tabId);
  tabAgentLabels.delete(tabId);
  if (sidePanelAutoSharedTabId === tabId) sidePanelAutoSharedTabId = null;
  tabUsers.delete(tabId);
  for (const [cid, tid] of clientLastTabMap.entries()) {
    if (tid === tabId) clientLastTabMap.delete(cid);
  }
  broadcastSidePanelState(false);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === "loading") {
    injectedTabs.delete(tabId);
  }
  if (changeInfo.title || changeInfo.url || changeInfo.status === "complete") {
    broadcastSidePanelState(false);
  }
});

chrome.alarms.create("agy_keepalive", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "agy_keepalive") {
    touchMv3KeepAlive();
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: "ping", source: "alarm", ts: Date.now() }));
      } catch {
        // ignore
      }
    } else if (settings.enabled) {
      connectWebSocket(false);
    }
  }
});

chrome.runtime.onInstalled.addListener(async () => {
  await loadSettings();
  await migrateLegacyTabGroups();
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});
  updateActionBadge();
  if (settings.enabled) connectWebSocket();
});

chrome.runtime.onStartup.addListener(async () => {
  await loadSettings();
  await migrateLegacyTabGroups();
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});
  updateActionBadge();
  if (settings.enabled) connectWebSocket();
});

loadSettings().then(async () => {
  await migrateLegacyTabGroups();
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});
  updateActionBadge();
  if (settings.enabled) connectWebSocket();
});
