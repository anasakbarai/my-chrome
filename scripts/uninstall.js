// Removes what setup added outside this folder. The project folder and the Chrome extension are left for you to remove.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { HUB_HOST, HUB_PORT, STATE_DIR, getOrCreateToken } from "../bridge/config.js";
import {
  GEMINI_MCP_CONFIG, GEMINI_RULE, GEMINI_SKILL, HOST_NAME, MCP_ENTRY, NATIVE_HOST_REG_KEYS, readJson, startupVbsPath, writeWithBackup,
} from "./lib.js";

const remove = (file) => {
  if (!fs.existsSync(file)) return;
  fs.rmSync(file);
  console.log(`Removed ${file}`);
};

// Close a public link first, then stop the bridge
const base = `http://${HUB_HOST}:${HUB_PORT}`;
const headers = { "x-agy-token": getOrCreateToken() };
await fetch(`${base}/remote/stop`, { method: "POST", headers, signal: AbortSignal.timeout(8000) }).catch(() => {});
await fetch(`${base}/shutdown`, { method: "POST", headers, signal: AbortSignal.timeout(3000) }).catch(() => {});

if (process.platform === "win32") {
  remove(startupVbsPath());
  if (!process.argv.includes("--no-registry")) {
    for (const key of NATIVE_HOST_REG_KEYS) {
      try {
        execFileSync("reg.exe", ["delete", key, "/f"], { stdio: "ignore" });
      } catch {
        // not registered for this browser
      }
    }
  }
}

const cfg = readJson(GEMINI_MCP_CONFIG);
const entry = cfg?.mcpServers?.["antigravity-chrome"]?.args?.[0];
if (entry && path.resolve(entry).toLowerCase() === MCP_ENTRY.toLowerCase()) {
  delete cfg.mcpServers["antigravity-chrome"];
  writeWithBackup(GEMINI_MCP_CONFIG, JSON.stringify(cfg, null, 2) + "\n");
  console.log(`Removed antigravity-chrome from ${GEMINI_MCP_CONFIG}`);
  remove(GEMINI_SKILL);
  remove(GEMINI_RULE);
}

for (const name of [
  `${HOST_NAME}.bat`, `${HOST_NAME}.mjs`, `${HOST_NAME}.json`, "secret.json", "tunnel-secret.json", "tunnel-state.json",
  "tunnel-config.json", "allowed-extension.json", "http-mcp.log",
]) {
  remove(path.join(STATE_DIR, name));
}
console.log('\nLast step: remove "My Chrome" in chrome://extensions, then delete this folder.');
