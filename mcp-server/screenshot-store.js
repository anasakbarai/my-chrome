import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HUB_HOST, MCP_HTTP_PORT, TUNNEL_STATE_FILE } from "../bridge/config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SCREENSHOT_DIR = path.resolve(__dirname, "../tmp-screenshots");
export const SCREENSHOT_TTL_MS = 30 * 60 * 1000; // 30 minutes

const requestContext = new AsyncLocalStorage();
let lastUsedTs = 0;
let lastCleanupTs = 0;

export function ensureScreenshotDir() {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
}

export function cleanupOldScreenshots() {
  try {
    if (!fs.existsSync(SCREENSHOT_DIR)) return;
    const cutoff = Date.now() - SCREENSHOT_TTL_MS;
    const entries = fs.readdirSync(SCREENSHOT_DIR);
    for (const name of entries) {
      if (!/\.(jpe?g|png)$/i.test(name)) continue;
      const fullPath = path.join(SCREENSHOT_DIR, name);
      try {
        const stat = fs.statSync(fullPath);
        if (stat.isFile() && stat.mtimeMs < cutoff) {
          fs.unlinkSync(fullPath);
        }
      } catch {
        // ignore concurrent deletion
      }
    }
  } catch {
    // ignore cleanup errors
  }
}

// Initial cleanup + periodic 5-minute background sweep
ensureScreenshotDir();
cleanupOldScreenshots();
setInterval(cleanupOldScreenshots, 5 * 60 * 1000).unref();

export function saveScreenshot({ tabId, base64, mimeType }) {
  ensureScreenshotDir();
  const ext = mimeType === "image/png" ? "png" : "jpg";
  const safeTabId = String(tabId ?? "tab").replace(/[^a-zA-Z0-9_-]/g, "");
  let ts = Date.now();
  if (ts <= lastUsedTs) {
    ts = lastUsedTs + 1;
  }
  lastUsedTs = ts;

  // Screenshot links open without a token, so the name must be impossible to guess
  const filename = `${safeTabId}-${ts}-${crypto.randomBytes(16).toString("hex")}.${ext}`;
  const filePath = path.join(SCREENSHOT_DIR, filename);
  const buf = Buffer.from(base64, "base64");
  fs.writeFileSync(filePath, buf);

  // Throttle non-blocking cleanup to at most once every 60s (avoids N directory sweeps during bulk_screenshots!)
  if (Date.now() - lastCleanupTs > 60000) {
    lastCleanupTs = Date.now();
    setImmediate(cleanupOldScreenshots);
  }

  return { filename, filePath, bytes: buf.length };
}

export function resolveScreenshotFile(filename) {
  if (typeof filename !== "string" || !/^[a-zA-Z0-9_-]+\.(jpg|jpeg|png)$/i.test(filename)) {
    return null;
  }
  const resolved = path.resolve(SCREENSHOT_DIR, filename);
  if (!resolved.startsWith(SCREENSHOT_DIR + path.sep)) {
    return null;
  }
  if (!fs.existsSync(resolved)) {
    return null;
  }
  const mimeType = filename.toLowerCase().endsWith(".png") ? "image/png" : "image/jpeg";
  return { filePath: resolved, mimeType };
}

export function deriveBaseUrlFromHeaders(headers = {}, fallbackPort = MCP_HTTP_PORT) {
  const rawProto = headers["x-forwarded-proto"];
  const rawHost = headers["x-forwarded-host"] || headers.host;

  const protoHeader = (Array.isArray(rawProto) ? rawProto[0] : rawProto || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  const host = (Array.isArray(rawHost) ? rawHost[0] : rawHost || "")
    .split(",")[0]
    .trim();

  if (!host) {
    return `http://${HUB_HOST}:${fallbackPort}`;
  }

  const isLocalHost = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host);
  const proto =
    protoHeader === "https" || protoHeader === "http"
      ? protoHeader
      : isLocalHost
        ? "http"
        : "https";

  return `${proto}://${host}`;
}

export function runWithRequestContext(ctx, fn) {
  return requestContext.run(ctx, fn);
}

export function getCurrentPublicBaseUrl() {
  const store = requestContext.getStore();
  if (store?.baseUrl) {
    return store.baseUrl;
  }
  try {
    if (fs.existsSync(TUNNEL_STATE_FILE)) {
      const state = JSON.parse(fs.readFileSync(TUNNEL_STATE_FILE, "utf8"));
      if (state?.running && typeof state.publicBaseUrl === "string" && state.publicBaseUrl) {
        return state.publicBaseUrl.replace(/\/+$/, "");
      }
    }
  } catch {
    // ignore
  }
  return `http://${HUB_HOST}:${MCP_HTTP_PORT}`;
}
