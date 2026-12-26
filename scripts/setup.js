// One-command setup:  node scripts/setup.js [--client antigravity|none] [--no-startup] [--no-registry] [--repin]
// Works before `npm install`: it installs the dependencies itself.
import { execFileSync, execSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ALLOWED_EXT_FILE, MCP_ENTRY, ROOT, computeExtensionId, extensionDir, hubHealth, pinnedExtensionId,
} from "./lib.js";

const args = process.argv.slice(2);
const has = (flag) => args.includes(flag);
const clientArg = args.includes("--client") ? args[args.indexOf("--client") + 1] : null;
const isWindows = process.platform === "win32";

if (Number(process.versions.node.split(".")[0]) < 18) {
  console.error(`Node.js 18 or newer is required (found ${process.version}). Get it from https://nodejs.org`);
  process.exit(1);
}
if (clientArg && !["antigravity", "none"].includes(clientArg)) {
  console.error(`Unknown --client "${clientArg}". Use "antigravity" or "none".`);
  process.exit(1);
}

const step = (text) => console.log(`\n== ${text}`);
const run = (script, extra = []) =>
  execFileSync(process.execPath, [path.join(ROOT, "scripts", script), ...extra], { stdio: "inherit" });

step("Dependencies");
if (fs.existsSync(path.join(ROOT, "node_modules", "ws")) && fs.existsSync(path.join(ROOT, "node_modules", "@modelcontextprotocol", "sdk"))) {
  console.log("Already installed.");
} else {
  execSync("npm ci --no-audit --no-fund", { cwd: ROOT, stdio: "inherit" });
}

if (isWindows) {
  step("Bridge launcher for the extension");
  run("install-native-host.js", has("--no-registry") ? ["--no-registry"] : []);
  if (!has("--no-startup")) {
    step("Start with Windows");
    run("install-startup.js");
  }
} else {
  step("Note");
  console.log("Auto-start is Windows-only for now. On macOS/Linux run `node bridge/hub.js` yourself (untested).");
}

const useAntigravity = clientArg ? clientArg === "antigravity" : fs.existsSync(path.join(os.homedir(), ".gemini"));
if (useAntigravity) {
  step("Gemini / Antigravity");
  run("install-antigravity.js");
}

const id = computeExtensionId();
const pinned = pinnedExtensionId();
if (pinned && pinned !== id) {
  if (has("--repin")) {
    fs.rmSync(ALLOWED_EXT_FILE);
    console.log(`\nForgot the previously allowed extension (${pinned}).`);
  } else {
    console.log(`\n! The bridge only accepts extension ${pinned}, but this folder's extension is ${id}.`);
    console.log("! If you moved or re-downloaded this project, run: node scripts/setup.js --repin");
  }
}

step("Starting the bridge");
if (await hubHealth()) {
  console.log("Already running.");
} else {
  spawn(process.execPath, [path.join(ROOT, "bridge", "watchdog.js")], {
    cwd: ROOT, detached: true, stdio: "ignore", windowsHide: true,
  }).unref();
  let up = null;
  for (let i = 0; i < 40 && !up; i++) {
    await new Promise((r) => setTimeout(r, 200));
    up = await hubHealth(400);
  }
  if (!up) {
    console.error("The bridge did not start. Run `node bridge/hub.js` to see the error.");
    process.exit(1);
  }
  console.log("Running on 127.0.0.1 (this computer only).");
}

console.log(`
============================================================
 NOT FINISHED YET - a person must do this in Chrome
============================================================
 1. Open   chrome://extensions
 2. Turn on "Developer mode" (top right)
 3. Click "Load unpacked" and choose this folder:

    ${extensionDir()}

 4. Then run:  node scripts/doctor.js

 5. Go on with PART 2 in AGENTS.md: remote access with Tailscale, for cloud
    AIs and the phone. Skip it only if the user wants this computer only.

 Other AI apps (MCP server command):
   Claude Code:  claude mcp add --scope user my-chrome -- node "${MCP_ENTRY}"
   Codex:        codex mcp add my-chrome -- node "${MCP_ENTRY}"
   JSON config:  ${JSON.stringify({ mcpServers: { "my-chrome": { command: "node", args: [MCP_ENTRY] } } })}
============================================================`);
