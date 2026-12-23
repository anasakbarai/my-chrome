import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const HUB_HOST = "127.0.0.1";
export const HUB_PORT = Number(process.env.AGY_CHROME_PORT) || 18923;
export const MCP_HTTP_PORT = Number(process.env.AGY_MCP_HTTP_PORT) || 18924;
export const STATE_DIR = path.join(os.homedir(), ".gemini", "agy-chrome-bridge");
export const SECRET_FILE = path.join(STATE_DIR, "secret.json");
export const TUNNEL_SECRET_FILE = path.join(STATE_DIR, "tunnel-secret.json");
export const TUNNEL_STATE_FILE = path.join(STATE_DIR, "tunnel-state.json");
export const TUNNEL_CONFIG_FILE = path.join(STATE_DIR, "tunnel-config.json");
export const SERVEO_KEY_FILE = path.join(STATE_DIR, "serveo_ed25519");

export function getTunnelConfig() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const defaults = {
    serveoSubdomain: process.env.AGY_SERVEO_SUBDOMAIN || "",
    autoStart: true,
    // "local" = nothing is exposed to the internet. A public tunnel is opt-in (popup or scripts/remote.js).
    provider: "local",
  };
  try {
    if (fs.existsSync(TUNNEL_CONFIG_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(TUNNEL_CONFIG_FILE, "utf8"));
      return { ...defaults, ...parsed };
    }
  } catch {
    // ignore
  }
  fs.writeFileSync(TUNNEL_CONFIG_FILE, JSON.stringify(defaults, null, 2), "utf8");
  return defaults;
}

export function saveTunnelConfig(patch = {}) {
  const next = { ...getTunnelConfig(), ...patch };
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(TUNNEL_CONFIG_FILE, JSON.stringify(next, null, 2), "utf8");
  return next;
}

/**
 * Reads or creates a persistent localhost authentication token shared between
 * the bridge hub and local Gemini MCP server processes.
 */
export function getOrCreateToken() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  try {
    if (fs.existsSync(SECRET_FILE)) {
      const raw = fs.readFileSync(SECRET_FILE, "utf8");
      const parsed = JSON.parse(raw);
      if (typeof parsed?.token === "string" && parsed.token.length >= 32) {
        return parsed.token;
      }
    }
  } catch {
    // Re-generate if corrupted
  }

  const token = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(SECRET_FILE, JSON.stringify({ token }, null, 2), {
    encoding: "utf8",
    mode: 0o600,
  });
  return token;
}

/**
 * Reads or creates a URL-safe secret token for authenticating remote MCP
 * requests arriving through a public HTTPS tunnel.
 */
export function getOrCreateTunnelToken() {
  if (process.env.AGY_TUNNEL_TOKEN && process.env.AGY_TUNNEL_TOKEN.length >= 16) {
    return process.env.AGY_TUNNEL_TOKEN;
  }
  fs.mkdirSync(STATE_DIR, { recursive: true });
  try {
    if (fs.existsSync(TUNNEL_SECRET_FILE)) {
      const raw = fs.readFileSync(TUNNEL_SECRET_FILE, "utf8");
      const parsed = JSON.parse(raw);
      if (typeof parsed?.token === "string" && parsed.token.length >= 24) {
        return parsed.token;
      }
    }
  } catch {
    // Re-generate if corrupted
  }

  const token = crypto.randomBytes(24).toString("base64url");
  fs.writeFileSync(TUNNEL_SECRET_FILE, JSON.stringify({ token }, null, 2), {
    encoding: "utf8",
    mode: 0o600,
  });
  return token;
}
