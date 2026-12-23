import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import {
  HUB_HOST,
  HUB_PORT,
  MCP_HTTP_PORT,
  SERVEO_KEY_FILE,
  STATE_DIR,
  TUNNEL_STATE_FILE,
  getOrCreateToken,
  getOrCreateTunnelToken,
  getTunnelConfig,
  saveTunnelConfig,
} from "./config.js";
import { startHttpMcpServer } from "../mcp-server/http-server.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const LOCAL_CLOUDFLARED = path.join(
  ROOT,
  "bin",
  process.platform === "win32" ? "cloudflared.exe" : "cloudflared"
);

function resolveTailscaleBin() {
  if (process.platform === "win32") {
    const candidates = [
      path.join(process.env.ProgramFiles || "C:\\Program Files", "Tailscale", "tailscale.exe"),
      path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Tailscale", "tailscale.exe"),
    ];
    for (const p of candidates) {
      if (fs.existsSync(p)) return p;
    }
  }
  return "tailscale";
}

function runCommandQuick(bin, args, timeoutMs = 12000) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let proc;
    try {
      proc = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (err) {
      resolve({ ok: false, code: -1, stdout: "", stderr: err?.message || String(err) });
      return;
    }
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        proc.kill();
      } catch {
        // ignore
      }
      resolve({ ok: false, code: -1, stdout, stderr: stderr || "Command timed out" });
    }, timeoutMs);
    proc.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    proc.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    proc.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, code: -1, stdout, stderr: err?.message || String(err) });
    });
    proc.on("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: code === 0, code: code ?? 1, stdout, stderr });
    });
  });
}

async function disableTailscaleFunnel() {
  const bin = resolveTailscaleBin();
  await runCommandQuick(bin, ["funnel", "--https=443", "off"], 5000).catch(() => {});
}

async function startTailscaleFunnel(tunnelToken) {
  const bin = resolveTailscaleBin();
  const st = await runCommandQuick(bin, ["status", "--json"], 6000);
  if (!st.ok) {
    return {
      ok: false,
      error: (st.stderr || st.stdout || "Tailscale is not running or not installed").trim().slice(0, 140),
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(st.stdout);
  } catch {
    return { ok: false, error: "Could not parse Tailscale status" };
  }
  const backendState = parsed?.BackendState || "";
  if (backendState !== "Running") {
    return { ok: false, error: `Tailscale not signed in (${backendState || "offline"})` };
  }
  const dnsName = String(parsed?.Self?.DNSName || "").replace(/\.$/, "");
  if (!dnsName) {
    return { ok: false, error: "Enable MagicDNS in Tailscale admin console" };
  }

  const fn = await runCommandQuick(
    bin,
    ["funnel", "--bg", `http://${HUB_HOST}:${MCP_HTTP_PORT}`],
    12000
  );
  if (!fn.ok) {
    const msg = (fn.stderr || fn.stdout || "Tailscale Funnel failed").trim();
    const urlMatch = msg.match(/https:\/\/login\.tailscale\.com\/\S+/i);
    return {
      ok: false,
      error: urlMatch ? `Enable Funnel: ${urlMatch[0]}` : msg.slice(0, 160),
    };
  }

  const base = `https://${dnsName}`;
  return { ok: true, base };
}

const token = getOrCreateToken();
const startedAt = Date.now();

// =========================================================================
// Remote MCP HTTP + Tunnel Lifecycle Manager (controlled by Extension ON/OFF)
// =========================================================================
let httpMcpInstance = null;
let httpMcpStartingPromise = null;
let tunnelProc = null;
let tunnelRetryTimer = null;
let tunnelStartTimer = null;
let tunnelRetryCount = 0;
let tunnelHealthFailures = 0;
let tunnelHealthInFlight = false;
let remoteState = {
  running: false,
  status: "off", // "off" | "local" | "starting" | "live" | "error"
  provider: normalizeProvider(getTunnelConfig().provider),
  publicBaseUrl: null,
  mcpUrl: null,
  sseUrl: null,
  healthUrl: null,
  token: null,
  error: null,
  startedAt: null,
};

function persistTunnelState() {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(TUNNEL_STATE_FILE, JSON.stringify(remoteState, null, 2), "utf8");
  } catch {
    // ignore
  }
}

async function isLocalHttpMcpHealthy() {
  try {
    const res = await fetch(`http://${HUB_HOST}:${MCP_HTTP_PORT}/health`, {
      signal: AbortSignal.timeout(1200),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function ensureHttpMcpRunning(tunnelToken) {
  if (httpMcpInstance && (await isLocalHttpMcpHealthy())) {
    return true;
  }
  if (httpMcpStartingPromise) {
    return httpMcpStartingPromise;
  }
  httpMcpStartingPromise = (async () => {
    try {
      if (await isLocalHttpMcpHealthy()) {
        return true;
      }
      if (remoteState.provider === "tailscale" && remoteState.running) {
    await disableTailscaleFunnel();
  }
  if (httpMcpInstance) {
        const stale = httpMcpInstance;
        httpMcpInstance = null;
        await stale.close().catch(() => {});
      }
      httpMcpInstance = await startHttpMcpServer({
        host: HUB_HOST,
        port: MCP_HTTP_PORT,
        token: tunnelToken,
        requireAuth: true,
      });
      return true;
    } catch (err) {
      if (err?.code === "EADDRINUSE" && (await isLocalHttpMcpHealthy())) {
        return true;
      }
      console.error("[my-chrome-hub] Failed to start local HTTP MCP server:", err?.message || err);
      return false;
    } finally {
      httpMcpStartingPromise = null;
    }
  })();
  return httpMcpStartingPromise;
}

async function stopTunnelProcessOnly() {
  if (tunnelRetryTimer) {
    clearTimeout(tunnelRetryTimer);
    tunnelRetryTimer = null;
  }
  if (tunnelStartTimer) {
    clearTimeout(tunnelStartTimer);
    tunnelStartTimer = null;
  }
  tunnelHealthFailures = 0;
  if (tunnelProc) {
    const proc = tunnelProc;
    tunnelProc = null;
    try {
      if (proc.stdin && !proc.stdin.destroyed) {
        proc.stdin.write("\x03\r\n");
        proc.stdin.end();
      }
    } catch {
      // ignore
    }
    await new Promise((r) => setTimeout(r, 200));
    try {
      proc.kill();
    } catch {
      // ignore
    }
  }
}

async function stopRemoteTunnel() {
  tunnelRetryCount = 0;
  await stopTunnelProcessOnly();
  if (remoteState.provider === "tailscale" && remoteState.running) {
    await disableTailscaleFunnel();
  }
  if (httpMcpInstance) {
    const inst = httpMcpInstance;
    httpMcpInstance = null;
    await inst.close().catch(() => {});
  }
  remoteState = {
    running: false,
    status: "off",
    provider: remoteState.provider || "local",
    publicBaseUrl: null,
    mcpUrl: null,
    sseUrl: null,
    healthUrl: null,
    token: null,
    error: null,
    startedAt: null,
  };
  persistTunnelState();
  return remoteState;
}

function normalizeProvider(provider) {
  if (provider === "tailscale" || provider === "cloudflare" || provider === "serveo") {
    return provider;
  }
  return "local";
}

async function startRemoteTunnel(provider = "local", { isRetry = false } = {}) {
  const chosenProvider = normalizeProvider(provider);
  if (
    !isRetry &&
    remoteState.running &&
    remoteState.provider === chosenProvider &&
    (remoteState.status === "starting" || remoteState.status === "live")
  ) {
    await ensureHttpMcpRunning(getOrCreateTunnelToken());
    return remoteState;
  }

  if (!isRetry) {
    tunnelRetryCount = 0;
  }

  // If switching away from Tailscale Funnel, turn Funnel off cleanly
  if (remoteState.provider === "tailscale" && chosenProvider !== "tailscale") {
    await disableTailscaleFunnel();
  }

  // Stop only the old tunnel process — KEEP local HTTP MCP server (port 18924) alive!
  await stopTunnelProcessOnly();

  const tunnelToken = getOrCreateTunnelToken();
  const localOk = await ensureHttpMcpRunning(tunnelToken);
  if (!localOk) {
    remoteState = {
      ...remoteState,
      running: false,
      status: "error",
      provider: chosenProvider,
      error: `Local HTTP MCP server failed to bind ${HUB_HOST}:${MCP_HTTP_PORT}`,
    };
    persistTunnelState();
    return remoteState;
  }

  // Local mode: the MCP HTTP server stays on 127.0.0.1 only, no public tunnel is opened
  if (chosenProvider === "local") {
    remoteState = {
      running: false,
      status: "local",
      provider: "local",
      publicBaseUrl: null,
      mcpUrl: null,
      sseUrl: null,
      healthUrl: null,
      token: null,
      error: null,
      startedAt: new Date().toISOString(),
    };
    persistTunnelState();
    return remoteState;
  }

  remoteState = {
    running: true,
    status: "starting",
    provider: chosenProvider,
    publicBaseUrl: null,
    mcpUrl: null,
    sseUrl: null,
    healthUrl: null,
    token: tunnelToken,
    error: null,
    startedAt: new Date().toISOString(),
  };
  persistTunnelState();

  // Tailscale Funnel: permanent fixed https://<host>.<tailnet>.ts.net managed by Tailscale service
  if (chosenProvider === "tailscale") {
    const tsRes = await startTailscaleFunnel(tunnelToken);
    if (!tsRes.ok) {
      remoteState = {
        ...remoteState,
        running: false,
        status: "error",
        provider: "tailscale",
        error: tsRes.error,
      };
      persistTunnelState();
      return remoteState;
    }
    tunnelRetryCount = 0;
    tunnelHealthFailures = 0;
    remoteState = {
      ...remoteState,
      running: true,
      status: "live",
      provider: "tailscale",
      publicBaseUrl: tsRes.base,
      mcpUrl: `${tsRes.base}/t/${tunnelToken}/mcp`,
      sseUrl: `${tsRes.base}/t/${tunnelToken}/sse`,
      healthUrl: `${tsRes.base}/health`,
      error: null,
    };
    persistTunnelState();
    return remoteState;
  }

  const isServeo = chosenProvider === "serveo";
  const tunnelCfg = getTunnelConfig();
  const hasServeoKey = isServeo && fs.existsSync(SERVEO_KEY_FILE);
  const serveoSub = (tunnelCfg.serveoSubdomain || "").replace(/[^a-z0-9-]/gi, "").toLowerCase();
  const serveoRemoteSpec = serveoSub
    ? `${serveoSub}:80:${HUB_HOST}:${MCP_HTTP_PORT}`
    : `80:${HUB_HOST}:${MCP_HTTP_PORT}`;

  const bin = isServeo
    ? "ssh"
    : fs.existsSync(LOCAL_CLOUDFLARED)
      ? LOCAL_CLOUDFLARED
      : "cloudflared";
  const serveoPort = tunnelRetryCount % 2 === 0 ? "443" : "22";
  const args = isServeo
    ? [
        "-T",
        "-p",
        serveoPort,
        ...(hasServeoKey ? ["-i", SERVEO_KEY_FILE, "-o", "IdentitiesOnly=yes"] : []),
        "-o",
        "StrictHostKeyChecking=no",
        "-o",
        process.platform === "win32" ? "UserKnownHostsFile=NUL" : "UserKnownHostsFile=/dev/null",
        "-o",
        "ConnectTimeout=8",
        "-o",
        "ExitOnForwardFailure=yes",
        "-o",
        "TCPKeepAlive=yes",
        "-o",
        "ServerAliveInterval=10",
        "-o",
        "ServerAliveCountMax=2",
        "-R",
        serveoRemoteSpec,
        "serveo.net",
      ]
    : ["tunnel", "--url", `http://${HUB_HOST}:${MCP_HTTP_PORT}`, "--protocol", "http2", "--no-autoupdate"];

  const urlRegex = isServeo
    ? /https:\/\/[a-z0-9-]+\.(?:serveousercontent\.com|serveo\.net)/i
    : /https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/i;

  const proc = spawn(bin, args, {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  tunnelProc = proc;
  tunnelHealthFailures = 0;

  // Guard against hung SSH/cloudflared handshakes that never emit a live URL
  if (tunnelStartTimer) clearTimeout(tunnelStartTimer);
  tunnelStartTimer = setTimeout(() => {
    tunnelStartTimer = null;
    if (tunnelProc === proc && remoteState.status === "starting" && !remoteState.publicBaseUrl) {
      console.error(`[hub-tunnel] Startup timed out (${chosenProvider}); restarting tunnel...`);
      try {
        proc.kill();
      } catch {
        // ignore
      }
    }
  }, 12000);

  const onChunk = (chunk) => {
    if (tunnelProc !== proc) return;
    const clean = chunk.toString("utf8").replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "");
    if (clean.trim()) console.error(`[hub-tunnel] ${clean.trim()}`);
    const match = clean.match(urlRegex);
    if (match && !remoteState.publicBaseUrl) {
      if (tunnelStartTimer) {
        clearTimeout(tunnelStartTimer);
        tunnelStartTimer = null;
      }
      const base = match[0];
      tunnelRetryCount = 0;
      tunnelHealthFailures = 0;
      remoteState = {
        ...remoteState,
        running: true,
        status: "live",
        publicBaseUrl: base,
        mcpUrl: `${base}/t/${tunnelToken}/mcp`,
        sseUrl: `${base}/t/${tunnelToken}/sse`,
        healthUrl: `${base}/health`,
        error: null,
      };
      persistTunnelState();
    }
  };

  proc.stdout.on("data", onChunk);
  proc.stderr.on("data", onChunk);

  proc.on("error", (err) => {
    if (tunnelProc !== proc) return;
    if (tunnelStartTimer) {
      clearTimeout(tunnelStartTimer);
      tunnelStartTimer = null;
    }
    tunnelProc = null;
    remoteState = {
      ...remoteState,
      running: false,
      status: "error",
      error: err?.message || `Failed to launch ${bin}`,
    };
    persistTunnelState();
  });

  proc.on("exit", (code) => {
    if (tunnelProc !== proc) return;
    if (tunnelStartTimer) {
      clearTimeout(tunnelStartTimer);
      tunnelStartTimer = null;
    }
    tunnelProc = null;
    if (remoteState.running) {
      tunnelRetryCount += 1;
      const retrySchedule = [2000, 4000, 6000, 10000, 15000];
      const delayMs = retrySchedule[Math.min(tunnelRetryCount - 1, retrySchedule.length - 1)];
      remoteState = {
        ...remoteState,
        status: "starting",
        publicBaseUrl: null,
        mcpUrl: null,
        sseUrl: null,
        healthUrl: null,
        error: code ? `Reconnecting in ${Math.round(delayMs / 1000)}s...` : "Reconnecting...",
      };
      persistTunnelState();
      tunnelRetryTimer = setTimeout(() => {
        tunnelRetryTimer = null;
        if (!remoteState.running) return;
        startRemoteTunnel(chosenProvider, { isRetry: true }).catch(() => {});
      }, delayMs);
    }
  });

  return remoteState;
}

let extensionWs = null;
let extensionMeta = null;
let lastExtensionConnectedAt = 0;
let lastExtensionDisconnectedAt = 0;
let lastExtensionDisconnectReason = null;

// Consider the extension "mid-reconnect" only if it was connected within the last 6s.
// Otherwise (Chrome closed or sitting on chrome://profile-picker/), fail fast (<50ms) with EXTENSION_OFFLINE.
const BRIEF_RECONNECT_WINDOW_MS = 6000;
const RECONNECT_GRACE_WAIT_MS = 1500;
const RPC_ACK_TIMEOUT_MS = 3500;
const EXT_HEARTBEAT_INTERVAL_MS = 18000;
const EXT_HEARTBEAT_STALE_MS = 45000;
const MCP_HEARTBEAT_STALE_MS = 45000;

function isExtensionOnline() {
  return Boolean(extensionWs && extensionWs.readyState === 1);
}

function isBriefExtensionReconnect() {
  return (
    !isExtensionOnline() &&
    lastExtensionDisconnectedAt > 0 &&
    Date.now() - lastExtensionDisconnectedAt <= BRIEF_RECONNECT_WINDOW_MS
  );
}

function makeExtensionOfflineError() {
  return {
    ok: false,
    error: "EXTENSION_OFFLINE",
    retryable: false,
    message: "Chrome extension is not connected (Chrome may be closed or on Profile Picker).",
  };
}

function makeExtensionTempDisconnectedError() {
  return {
    ok: false,
    error: "EXTENSION_TEMPORARILY_DISCONNECTED",
    retryable: true,
    message:
      "Chrome extension is temporarily disconnected while reconnecting (retryable). Retry in ~1s.",
  };
}

/** @type {Set<import("ws").WebSocket & { clientId: string }>} */
const mcpClients = new Set();

// ---------------------------------------------------------------------------
// Single-owner lock: only ONE MCP tool (e.g. Antigravity) may drive Chrome at a
// time. Several processes of the SAME tool share the lock (same client name);
// any other tool is rejected until the owner fully disconnects.
// ---------------------------------------------------------------------------
let lockOwner = null; // client name string
let lockSince = 0;
let lastLockActivityAt = 0;
const LOCK_IDLE_STEAL_MS = 10000; // allow clean handoff when owner has 0 pending RPCs & >=10s idle

function activeOwnerClients() {
  let n = 0;
  for (const c of mcpClients) if (c.clientName === lockOwner && c.readyState <= 1) n++;
  return n;
}

function tryAcquireLock(name) {
  if (lockOwner && lockOwner !== name && activeOwnerClients() > 0) {
    const idleFor = lastLockActivityAt ? Date.now() - lastLockActivityAt : Date.now() - lockSince;
    if (pendingRequests.size === 0 && idleFor >= LOCK_IDLE_STEAL_MS) {
      for (const c of [...mcpClients]) {
        if (c.clientName === lockOwner) {
          try {
            c.close(1000, "idle-lock-handoff");
          } catch {
            // ignore
          }
          mcpClients.delete(c);
        }
      }
      console.error(`[my-chrome-hub] Idle lock handed off from "${lockOwner}" (${idleFor}ms idle) -> "${name}"`);
    } else {
      return false;
    }
  }
  if (lockOwner !== name) {
    lockOwner = name;
    lockSince = Date.now();
    lastLockActivityAt = Date.now();
    console.error(`[my-chrome-hub] Lock acquired by "${name}"`);
  }
  return true;
}

function maybeReleaseLock() {
  if (lockOwner && activeOwnerClients() === 0) {
    console.error(`[my-chrome-hub] Lock released by "${lockOwner}"`);
    lockOwner = null;
    lockSince = 0;
  }
}

// Pin the Chrome extension: first extension ID that connects is remembered;
// any other extension (malicious or not) is refused.
const ALLOWED_EXT_FILE = path.join(STATE_DIR, "allowed-extension.json");
function getAllowedExtensionId() {
  if (process.env.AGY_ALLOWED_EXTENSION_ID) return process.env.AGY_ALLOWED_EXTENSION_ID;
  try {
    return JSON.parse(fs.readFileSync(ALLOWED_EXT_FILE, "utf8"))?.id || null;
  } catch {
    return null;
  }
}
function isAllowedExtensionOrigin(origin) {
  const m = /^chrome-extension:\/\/([a-p]{32})$/i.exec(origin || "");
  if (!m) return false;
  const extId = m[1].toLowerCase();
  const allowed = getAllowedExtensionId();
  if (!allowed) {
    try {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      fs.writeFileSync(ALLOWED_EXT_FILE, JSON.stringify({ id: extId }, null, 2), "utf8");
      console.error(`[my-chrome-hub] Pinned extension ID ${extId}`);
    } catch {
      // ignore
    }
    return true;
  }
  return allowed.toLowerCase() === extId;
}

/**
 * @typedef {Object} PendingRequest
 * @property {import("ws").WebSocket} clientWs
 * @property {string} originalId
 * @property {string} tool
 * @property {number} startedAt
 * @property {NodeJS.Timeout} timer
 * @property {NodeJS.Timeout | null} [ackTimer]
 * @property {boolean} [acked]
 * @property {number | null} [ackMs]
 */
/** @type {Map<string, PendingRequest>} */
const pendingRequests = new Map();

/** @type {Array<(connected: boolean) => void>} */
const extensionConnectWaiters = [];
/** @type {Array<(ready: boolean) => void>} */
const extensionHelloWaiters = [];

function notifyExtensionConnected() {
  while (extensionConnectWaiters.length > 0) {
    const resolve = extensionConnectWaiters.shift();
    try {
      resolve(true);
    } catch {
      // ignore
    }
  }
}

function notifyExtensionHello() {
  while (extensionHelloWaiters.length > 0) {
    const resolve = extensionHelloWaiters.shift();
    try {
      resolve(true);
    } catch {
      // ignore
    }
  }
}

function waitForExtensionHello(maxMs = 250) {
  if (extensionMeta?.helloReceived) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const idx = extensionHelloWaiters.indexOf(done);
      if (idx !== -1) extensionHelloWaiters.splice(idx, 1);
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), maxMs);
    extensionHelloWaiters.push(done);
  });
}

function waitForExtensionReconnect(maxMs = RECONNECT_GRACE_WAIT_MS) {
  if (isExtensionOnline()) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const idx = extensionConnectWaiters.indexOf(done);
      if (idx !== -1) extensionConnectWaiters.splice(idx, 1);
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), maxMs);
    extensionConnectWaiters.push(done);
  });
}

function safeSend(ws, payload) {
  if (!ws || ws.readyState !== 1) return false;
  try {
    ws.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

function broadcastHubStatus() {
  safeSend(extensionWs, {
    type: "hub_status",
    mcpClients: mcpClients.size,
    port: HUB_PORT,
    ts: Date.now(),
  });
}

function rejectPendingForExtension(reason, errorData = null) {
  for (const [hubReqId, entry] of pendingRequests.entries()) {
    clearTimeout(entry.timer);
    if (entry.ackTimer) clearTimeout(entry.ackTimer);
    pendingRequests.delete(hubReqId);
    console.error(
      `[my-chrome-hub] rpc drop tool=${entry.tool} elapsed=${Date.now() - entry.startedAt}ms reason=${reason}`
    );
    safeSend(entry.clientWs, {
      type: "rpc_response",
      id: entry.originalId,
      ok: false,
      error: reason,
      ...(errorData ? { errorData } : {}),
    });
  }
}

function sendJson(res, status, data, origin) {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  };
  if (origin && origin.startsWith("chrome-extension://")) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  res.writeHead(status, headers);
  res.end(JSON.stringify(data));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", `http://${HUB_HOST}:${HUB_PORT}`);
  const origin = req.headers.origin;

  // Only accept requests addressed to this machine (stops DNS-rebinding web pages reading the tunnel link)
  if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(req.headers.host || "")) {
    sendJson(res, 403, { ok: false, error: "Forbidden host" });
    return;
  }

  if (req.method === "OPTIONS" && origin?.startsWith("chrome-extension://")) {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, x-agy-token, x-agy-ext",
    });
    res.end();
    return;
  }

  if (req.method === "GET" && url.pathname === "/health") {
    sendJson(
      res,
      200,
      {
        ok: true,
        pid: process.pid,
        port: HUB_PORT,
        extensionConnected: isExtensionOnline(),
        extensionReconnecting: isBriefExtensionReconnect(),
        lastExtensionDisconnectedAt,
        extensionMeta,
        mcpClients: mcpClients.size,
        lockOwner,
        lockSince,
        pendingRequests: pendingRequests.size,
        uptimeMs: Date.now() - startedAt,
        remote: {
          running: remoteState.running,
          status: remoteState.status,
          provider: remoteState.provider,
        },
      },
      origin
    );
    return;
  }

  // Block any web-page origin; allow chrome-extension://, MV3 service-worker (no Origin header), or local token
  const isBlockedWebOrigin = Boolean(origin && !origin.startsWith("chrome-extension://"));
  const isTrustedLocalCaller =
    !isBlockedWebOrigin &&
    (Boolean(origin && origin.startsWith("chrome-extension://")) ||
      !origin ||
      Boolean(req.headers["x-agy-ext"]) ||
      req.headers["x-agy-token"] === token);

  if (req.method === "GET" && url.pathname === "/remote/status") {
    if (!isTrustedLocalCaller) {
      sendJson(res, 403, { ok: false, error: "Forbidden" }, origin);
      return;
    }
    sendJson(res, 200, { ok: true, remote: remoteState }, origin);
    return;
  }

  if (req.method === "POST" && url.pathname === "/remote/start") {
    if (!isTrustedLocalCaller) {
      sendJson(res, 403, { ok: false, error: "Forbidden" }, origin);
      return;
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      let provider = remoteState.provider || getTunnelConfig().provider || "local";
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        if (parsed?.provider) provider = parsed.provider;
      } catch {
        // ignore
      }
      provider = normalizeProvider(provider);
      saveTunnelConfig({ autoStart: true, provider });
      const state = await startRemoteTunnel(provider);
      sendJson(res, 200, { ok: true, remote: state }, origin);
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/remote/stop") {
    if (!isTrustedLocalCaller) {
      sendJson(res, 403, { ok: false, error: "Forbidden" }, origin);
      return;
    }
    saveTunnelConfig({ autoStart: false });
    stopRemoteTunnel().then((state) => {
      sendJson(res, 200, { ok: true, remote: state }, origin);
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/shutdown") {
    if (req.headers["x-agy-token"] !== token) {
      sendJson(res, 403, { ok: false, error: "Forbidden" }, origin);
      return;
    }
    sendJson(res, 200, { ok: true }, origin);
    shutdown(0);
    return;
  }

  sendJson(res, 404, { ok: false, error: "Not found" }, origin);
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });

server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url || "/", `http://${HUB_HOST}:${HUB_PORT}`);
  if (url.pathname !== "/ws") {
    socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
    socket.destroy();
    return;
  }

  const role = url.searchParams.get("role");
  const origin = req.headers.origin || "";
  const clientToken = req.headers["x-agy-token"];

  if (role === "extension") {
    const validExtensionOrigin = isAllowedExtensionOrigin(origin);
    const validTestExtension =
      process.env.AGY_ALLOW_TEST_EXTENSION === "1" && clientToken === token;

    if (!validExtensionOrigin && !validTestExtension) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
  } else if (role === "mcp") {
    if (clientToken !== token) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    const clientName = String(req.headers["x-agy-client"] || "unknown").slice(0, 80);
    if (!tryAcquireLock(clientName)) {
      const body = JSON.stringify({
        ok: false,
        error: `Chrome extension is locked by another tool ("${lockOwner}"). Close it first.`,
      });
      socket.write(
        `HTTP/1.1 423 Locked\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nX-Agy-Lock-Owner: ${encodeURIComponent(lockOwner)}\r\n\r\n${body}`
      );
      socket.destroy();
      return;
    }
    req.agyClientName = clientName;
  } else {
    socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
    socket.destroy();
    return;
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    try {
      socket.setKeepAlive?.(true, 15000);
    } catch {
      // ignore
    }
    ws.role = role;
    if (role === "extension") {
      attachExtension(ws);
    } else {
      ws.clientName = req.agyClientName || "unknown";
      attachMcpClient(ws);
    }
  });
});

function attachExtension(ws) {
  if (extensionWs && extensionWs !== ws && extensionWs.readyState <= 1) {
    try {
      extensionWs.close(4000, "replaced");
    } catch {
      // ignore
    }
  }

  extensionWs = ws;
  const now = Date.now();
  ws.lastSeenAt = now;
  lastExtensionConnectedAt = now;
  const downMs = lastExtensionDisconnectedAt ? now - lastExtensionDisconnectedAt : 0;
  extensionMeta = { connectedAt: now, supportsRpcAck: true, helloReceived: false };
  console.error(
    `[my-chrome-hub] extension connected${downMs ? ` (reconnected after ${downMs}ms)` : ""}`
  );
  notifyExtensionConnected();
  broadcastHubStatus();

  ws.on("pong", () => {
    ws.lastSeenAt = Date.now();
  });

  // If autoStart is on and tunnel isn't up yet, kick it immediately when extension connects
  const cfgOnExt = getTunnelConfig();
  if (
    process.env.AGY_DISABLE_AUTO_TUNNEL !== "1" &&
    cfgOnExt.autoStart !== false &&
    remoteState.status !== "live" &&
    remoteState.status !== "starting"
  ) {
    startRemoteTunnel(cfgOnExt.provider, { isRetry: true }).catch(() => {});
  }

  ws.on("message", (raw) => {
    ws.lastSeenAt = Date.now();
    let msg;
    try {
      msg = JSON.parse(raw.toString("utf8"));
    } catch {
      return;
    }

    if (msg.type === "extension_hello") {
      extensionMeta = {
        ...extensionMeta,
        version: msg.version || "unknown",
        extensionId: msg.extensionId || "unknown",
        browser: msg.browser || "Chrome",
        supportsRpcAck: msg.supportsRpcAck !== false,
        helloReceived: true,
      };
      console.error(
        `[my-chrome-hub] extension_hello ext=${extensionMeta.extensionId} v=${extensionMeta.version} ack=${extensionMeta.supportsRpcAck}`
      );
      notifyExtensionHello();
      broadcastHubStatus();
      return;
    }

    if (msg.type === "ping") {
      safeSend(ws, {
        type: "pong",
        ts: Date.now(),
        mcpClients: mcpClients.size,
      });
      return;
    }

    if (msg.type === "pong") {
      return;
    }

    if (msg.type === "rpc_ack" && msg.id) {
      const entry = pendingRequests.get(msg.id);
      if (entry) {
        entry.acked = true;
        entry.ackMs = Date.now() - entry.startedAt;
        if (entry.ackTimer) {
          clearTimeout(entry.ackTimer);
          entry.ackTimer = null;
        }
      }
      return;
    }

    if (msg.type === "rpc_response" && msg.id) {
      const entry = pendingRequests.get(msg.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      if (entry.ackTimer) clearTimeout(entry.ackTimer);
      pendingRequests.delete(msg.id);
      const totalMs = Date.now() - entry.startedAt;
      console.error(
        `[my-chrome-hub] rpc ${msg.ok ? "ok" : "err"} tool=${entry.tool} ack=${entry.ackMs ?? "-"}ms total=${totalMs}ms`
      );
      safeSend(entry.clientWs, {
        type: "rpc_response",
        id: entry.originalId,
        ok: Boolean(msg.ok),
        result: msg.result,
        error: msg.error,
      });
    }
  });

  ws.on("close", (code, reasonBuf) => {
    const reason = reasonBuf ? reasonBuf.toString("utf8") : "";
    if (extensionWs === ws) {
      extensionWs = null;
      extensionMeta = null;
      lastExtensionDisconnectedAt = Date.now();
      lastExtensionDisconnectReason = `${code}${reason ? `:${reason}` : ""}`;
      console.error(`[my-chrome-hub] extension disconnected (${lastExtensionDisconnectReason})`);
      rejectPendingForExtension(
        "Chrome extension WebSocket disconnected mid-request (retryable). Reconnecting...",
        makeExtensionTempDisconnectedError()
      );
    }
  });

  ws.on("error", () => {
    // close handler cleans up
  });
}

function attachMcpClient(ws) {
  ws.clientId = crypto.randomUUID();
  ws.lastSeenAt = Date.now();
  mcpClients.add(ws);
  broadcastHubStatus();

  ws.on("pong", () => {
    ws.lastSeenAt = Date.now();
  });

  ws.on("message", async (raw) => {
    ws.lastSeenAt = Date.now();
    let msg;
    try {
      msg = JSON.parse(raw.toString("utf8"));
    } catch {
      return;
    }

    if (msg.type === "ping") {
      safeSend(ws, { type: "pong", ts: Date.now() });
      return;
    }
    if (msg.type === "pong") {
      return;
    }

    if (msg.type !== "rpc_request" || !msg.id || !msg.tool) {
      return;
    }

    // Defence in depth: only the lock owner may run tools
    if (lockOwner && ws.clientName !== lockOwner) {
      safeSend(ws, {
        type: "rpc_response",
        id: msg.id,
        ok: false,
        error: `Chrome extension is locked by another tool ("${lockOwner}").`,
      });
      return;
    }

    const rpcStartedAt = Date.now();
    lastLockActivityAt = rpcStartedAt;

    // Fail-fast offline check BEFORE dispatching:
    // - If Chrome is closed or sitting on Profile Picker (never connected or disconnected >6s ago),
    //   fail IMMEDIATELY (<50ms) with structured EXTENSION_OFFLINE — never queue or hang 20s.
    // - If a brief mid-session reconnect just happened (<=6s ago), wait up to 1.5s ONCE for re-attach.
    if (!isExtensionOnline()) {
      if (!isBriefExtensionReconnect()) {
        const offline = makeExtensionOfflineError();
        console.error(
          `[my-chrome-hub] rpc fail-fast tool=${msg.tool} err=EXTENSION_OFFLINE elapsed=${Date.now() - rpcStartedAt}ms`
        );
        safeSend(ws, {
          type: "rpc_response",
          id: msg.id,
          ok: false,
          error: offline.message,
          errorData: offline,
        });
        return;
      }

      const reconnected = await waitForExtensionReconnect(RECONNECT_GRACE_WAIT_MS);
      if (ws.readyState !== 1) return;
      if (!reconnected || !isExtensionOnline()) {
        const tempErr = makeExtensionTempDisconnectedError();
        console.error(
          `[my-chrome-hub] rpc fail-fast tool=${msg.tool} err=EXTENSION_TEMPORARILY_DISCONNECTED elapsed=${Date.now() - rpcStartedAt}ms`
        );
        safeSend(ws, {
          type: "rpc_response",
          id: msg.id,
          ok: false,
          error: tempErr.message,
          errorData: tempErr,
        });
        return;
      }
      await waitForExtensionHello(250);
    }

    const targetExtWs = extensionWs;
    const hubReqId = crypto.randomUUID();
    // Remote clients (e.g., Google Gemini) time out at ~20s; cap remote-tunnel RPCs strictly at 17.5s
    // so Gemini always receives a clean JSON response instead of dropping the MCP session.
    const isRemote = ws.clientName === "remote-tunnel";
    const defaultTimeout = isRemote ? 17500 : 35000;
    const maxTimeout = isRemote ? 18000 : 120000;
    const timeoutMs = Math.max(1000, Math.min(Number(msg.timeoutMs) || defaultTimeout, maxTimeout));
    const extTimeoutMs = Math.max(3000, timeoutMs - 1500);

    const timer = setTimeout(() => {
      const entry = pendingRequests.get(hubReqId);
      if (entry) {
        if (entry.ackTimer) clearTimeout(entry.ackTimer);
        pendingRequests.delete(hubReqId);
        console.error(
          `[my-chrome-hub] rpc timeout tool=${msg.tool} ack=${entry.ackMs ?? "-"}ms total=${Date.now() - entry.startedAt}ms`
        );
        safeSend(ws, {
          type: "rpc_response",
          id: msg.id,
          ok: false,
          error: `Timed out waiting ${timeoutMs}ms for Chrome extension response on tool "${msg.tool}".`,
        });
      }
    }, timeoutMs);

    // Dead-socket detection: arm ACK timer unless extension explicitly declared supportsRpcAck: false.
    // Only force-terminate if no ACK AND no socket traffic arrived since dispatch (prevents killing
    // a healthy busy socket while still catching frozen/half-open sockets in <=3.5s instead of 20s).
    let ackTimer = null;
    const dispatchedAt = Date.now();
    if (extensionMeta?.supportsRpcAck !== false) {
      ackTimer = setTimeout(() => {
        const entry = pendingRequests.get(hubReqId);
        if (!entry || entry.acked) return;
        // If the extension socket sent other traffic after dispatch, give it one final 2s grace
        if (targetExtWs.lastSeenAt && targetExtWs.lastSeenAt > dispatchedAt && !entry.ackRetried) {
          entry.ackRetried = true;
          entry.ackTimer = setTimeout(() => {
            const e2 = pendingRequests.get(hubReqId);
            if (!e2 || e2.acked) return;
            clearTimeout(e2.timer);
            pendingRequests.delete(hubReqId);
            const errData = makeExtensionTempDisconnectedError();
            errData.message = `Chrome extension WebSocket unresponsive on "${msg.tool}" (no ACK within ${RPC_ACK_TIMEOUT_MS + 2000}ms, retryable); forcing reconnect.`;
            console.error(
              `[my-chrome-hub] rpc ack-timeout tool=${msg.tool} elapsed=${Date.now() - e2.startedAt}ms`
            );
            safeSend(ws, {
              type: "rpc_response",
              id: msg.id,
              ok: false,
              error: errData.message,
              errorData: errData,
            });
            if (extensionWs === targetExtWs) {
              try {
                targetExtWs.terminate();
              } catch {
                // ignore
              }
            }
          }, 2000);
          return;
        }
        clearTimeout(entry.timer);
        pendingRequests.delete(hubReqId);
        const errData = makeExtensionTempDisconnectedError();
        errData.message = `Chrome extension WebSocket unresponsive on "${msg.tool}" (no ACK within ${RPC_ACK_TIMEOUT_MS}ms, retryable); forcing reconnect.`;
        console.error(
          `[my-chrome-hub] rpc ack-timeout tool=${msg.tool} elapsed=${Date.now() - entry.startedAt}ms`
        );
        safeSend(ws, {
          type: "rpc_response",
          id: msg.id,
          ok: false,
          error: errData.message,
          errorData: errData,
        });
        if (extensionWs === targetExtWs) {
          try {
            targetExtWs.terminate();
          } catch {
            // ignore
          }
        }
      }, RPC_ACK_TIMEOUT_MS);
    }

    pendingRequests.set(hubReqId, {
      clientWs: ws,
      originalId: msg.id,
      tool: msg.tool,
      startedAt: rpcStartedAt,
      timer,
      ackTimer,
      acked: false,
      ackMs: null,
    });

    const sent = safeSend(targetExtWs, {
      type: "rpc_request",
      id: hubReqId,
      clientId: ws.clientId,
      tool: msg.tool,
      params: msg.params || {},
      timeoutMs: extTimeoutMs,
    });
    if (!sent) {
      clearTimeout(timer);
      if (ackTimer) clearTimeout(ackTimer);
      pendingRequests.delete(hubReqId);
      const errData = makeExtensionTempDisconnectedError();
      errData.message = `Chrome extension WebSocket write failed on "${msg.tool}" (retryable); reconnecting...`;
      safeSend(ws, {
        type: "rpc_response",
        id: msg.id,
        ok: false,
        error: errData.message,
        errorData: errData,
      });
      if (extensionWs === targetExtWs) {
        try {
          targetExtWs.terminate();
        } catch {
          // ignore
        }
      }
    }
  });

  ws.on("close", () => {
    mcpClients.delete(ws);
    maybeReleaseLock();
    for (const [hubReqId, entry] of pendingRequests.entries()) {
      if (entry.clientWs === ws) {
        clearTimeout(entry.timer);
        if (entry.ackTimer) clearTimeout(entry.ackTimer);
        pendingRequests.delete(hubReqId);
      }
    }
    safeSend(extensionWs, {
      type: "mcp_client_closed",
      clientId: ws.clientId,
    });
    broadcastHubStatus();
  });

  ws.on("error", () => {
    // close handler cleans up
  });
}

function shutdown(code = 0) {
  // Synchronously kill tunnel process first so no orphan ssh.exe holds the Serveo subdomain
  if (tunnelRetryTimer) {
    clearTimeout(tunnelRetryTimer);
    tunnelRetryTimer = null;
  }
  if (tunnelStartTimer) {
    clearTimeout(tunnelStartTimer);
    tunnelStartTimer = null;
  }
  if (tunnelProc) {
    const proc = tunnelProc;
    tunnelProc = null;
    try {
      if (proc.stdin && !proc.stdin.destroyed) {
        proc.stdin.write("\x03\r\n");
        proc.stdin.end();
      }
    } catch {
      // ignore
    }
    try {
      proc.kill();
    } catch {
      // ignore
    }
  }
  stopRemoteTunnel().catch(() => {});
  rejectPendingForExtension("Bridge hub shutting down.");
  for (const client of mcpClients) {
    try {
      client.close(1001, "shutdown");
    } catch {
      // ignore
    }
  }
  if (extensionWs) {
    try {
      extensionWs.close(1001, "shutdown");
    } catch {
      // ignore
    }
  }
  server.close(() => process.exit(code));
  setTimeout(() => process.exit(code), 500).unref();
}

server.on("error", (err) => {
  if (err && err.code === "EADDRINUSE") {
    process.exit(0);
  }
  console.error("[my-chrome-hub] Server error:", err);
  process.exit(1);
});

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));

// Lightweight WebSocket heartbeat every 18s between hub <-> extension & hub <-> MCP clients.
// Keeps Chrome MV3 service workers awake without causing aggressive false disconnects mid-task.
setInterval(() => {
  const now = Date.now();
  if (extensionWs && extensionWs.readyState === 1) {
    if (extensionWs.lastSeenAt && now - extensionWs.lastSeenAt > EXT_HEARTBEAT_STALE_MS) {
      console.error(
        `[my-chrome-hub] terminating stale extension socket (silent for ${now - extensionWs.lastSeenAt}ms)`
      );
      try {
        extensionWs.terminate();
      } catch {
        // ignore
      }
    } else {
      try {
        extensionWs.ping();
      } catch {
        // ignore
      }
      safeSend(extensionWs, { type: "ping", ts: now });
    }
  }
  for (const client of [...mcpClients]) {
    if (client.readyState !== 1) continue;
    if (client.lastSeenAt && now - client.lastSeenAt > MCP_HEARTBEAT_STALE_MS) {
      try {
        client.terminate();
      } catch {
        // ignore
      }
    } else {
      try {
        client.ping();
      } catch {
        // ignore
      }
      safeSend(client, { type: "ping", ts: now });
    }
  }
}, EXT_HEARTBEAT_INTERVAL_MS).unref();

// Watchdog: keep local HTTP MCP (18924) AND remote tunnel alive & self-healing whenever autoStart is on
setInterval(async () => {
  if (process.env.AGY_DISABLE_AUTO_TUNNEL === "1") return;
  const cfg = getTunnelConfig();
  if (cfg.autoStart === false) return;

  if (normalizeProvider(cfg.provider) === "local") {
    if (remoteState.status !== "local") startRemoteTunnel("local", { isRetry: true }).catch(() => {});
    else ensureHttpMcpRunning(getOrCreateTunnelToken()).catch(() => {});
    return;
  }

  if (!remoteState.running || remoteState.status === "error") {
    startRemoteTunnel(cfg.provider, { isRetry: true }).catch(() => {});
    return;
  }

  ensureHttpMcpRunning(getOrCreateTunnelToken()).catch(() => {});

  // Active end-to-end health check through the public tunnel URL to catch silent Serveo/Cloudflare freezes
  if (remoteState.status === "live" && remoteState.healthUrl && !tunnelHealthInFlight) {
    tunnelHealthInFlight = true;
    try {
      const res = await fetch(remoteState.healthUrl, {
        headers: { "User-Agent": "my-chrome-watchdog/1.0" },
        signal: AbortSignal.timeout(6000),
      });
      if (res.ok) {
        tunnelHealthFailures = 0;
      } else {
        tunnelHealthFailures += 1;
      }
    } catch {
      tunnelHealthFailures += 1;
    } finally {
      tunnelHealthInFlight = false;
    }
    if (tunnelHealthFailures >= 2 && remoteState.running) {
      console.error(
        `[hub-tunnel] Public health probe failed ${tunnelHealthFailures}x (${remoteState.healthUrl}); restarting tunnel...`
      );
      tunnelHealthFailures = 0;
      startRemoteTunnel(remoteState.provider || cfg.provider, { isRetry: true }).catch(
        () => {}
      );
    }
  }
}, 20000).unref();

server.listen(HUB_PORT, HUB_HOST, () => {
  console.error(`[my-chrome-hub] Listening on ws://${HUB_HOST}:${HUB_PORT}/ws`);
  const bootCfg = getTunnelConfig();
  if (process.env.AGY_DISABLE_AUTO_TUNNEL !== "1" && bootCfg.autoStart !== false) {
    startRemoteTunnel(bootCfg.provider).catch((err) => {
      console.error("[my-chrome-hub] Auto-start tunnel error:", err?.message || err);
    });
  }
});
