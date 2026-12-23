import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HUB_HOST, HUB_PORT, STATE_DIR } from "../bridge/config.js";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const MCP_ENTRY = path.join(ROOT, "mcp-server", "index.js");
export const HOST_NAME = "com.gemini.chrome_hub";
export const ALLOWED_EXT_FILE = path.join(STATE_DIR, "allowed-extension.json");
export const NATIVE_HOST_REG_KEYS = [
  `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`,
  `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${HOST_NAME}`,
  `HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\${HOST_NAME}`,
];

const GEMINI_CONFIG_DIR = path.join(os.homedir(), ".gemini", "config");
export const GEMINI_MCP_CONFIG = path.join(GEMINI_CONFIG_DIR, "mcp_config.json");
export const GEMINI_SKILL = path.join(GEMINI_CONFIG_DIR, "skills", "antigravity-chrome", "SKILL.md");
export const GEMINI_RULE = path.join(GEMINI_CONFIG_DIR, "rules", "antigravity-chrome.md");

export function startupVbsPath() {
  return path.join(
    process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"),
    "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "GeminiChromeHelper.vbs"
  );
}

/** The extension folder exactly as Chrome sees it (real letter case, capital drive letter). */
export function extensionDir() {
  const real = fs.realpathSync.native(path.join(ROOT, "extension"));
  return real.replace(/^[a-z]:/, (d) => d.toUpperCase());
}

/** Chrome derives an unpacked extension's ID from the SHA-256 of its folder path. */
export function computeExtensionId(dir = extensionDir()) {
  const bytes = Buffer.from(dir, process.platform === "win32" ? "utf16le" : "utf8");
  const hex = crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 32);
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join("");
}

export function pinnedExtensionId() {
  try {
    return JSON.parse(fs.readFileSync(ALLOWED_EXT_FILE, "utf8"))?.id?.toLowerCase() || null;
  } catch {
    return null;
  }
}

export async function hubHealth(timeoutMs = 800) {
  try {
    const res = await fetch(`http://${HUB_HOST}:${HUB_PORT}/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

/** Reads a JSON file. Missing file -> null. Broken file -> throws, so it is never overwritten. */
export function readJson(file) {
  if (!fs.existsSync(file)) return null;
  const raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "").trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`${file} is not valid JSON, so it was left untouched. Fix it and run again. (${err.message})`);
  }
}

/** Writes a file only when it changed, keeping one copy of the previous content as <file>.bak */
export function writeWithBackup(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) {
    if (fs.readFileSync(file, "utf8") === content) return "unchanged";
    fs.copyFileSync(file, `${file}.bak`);
    fs.writeFileSync(file, content, "utf8");
    return "updated (old copy saved as .bak)";
  }
  fs.writeFileSync(file, content, "utf8");
  return "created";
}
