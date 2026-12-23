// Checks the whole installation and says what to do about each problem.
import fs from "node:fs";
import path from "node:path";
import { STATE_DIR } from "../bridge/config.js";
import {
  GEMINI_MCP_CONFIG, HOST_NAME, MCP_ENTRY, ROOT, computeExtensionId, extensionDir, hubHealth, pinnedExtensionId, readJson, startupVbsPath,
} from "./lib.js";

let problems = 0;
const ok = (text) => console.log(`OK    ${text}`);
const info = (text) => console.log(`INFO  ${text}`);
const bad = (text, fix) => {
  problems++;
  console.log(`FIX   ${text}\n      -> ${fix}`);
};

fs.existsSync(path.join(ROOT, "node_modules", "ws"))
  ? ok("Dependencies installed")
  : bad("Dependencies missing", "npm run setup");

const health = await hubHealth(1500);
health ? ok("Bridge is running") : bad("Bridge is not running", "npm run setup");

const want = JSON.parse(fs.readFileSync(path.join(ROOT, "extension", "manifest.json"), "utf8")).version;
if (health?.extensionConnected) {
  const got = health.extensionMeta?.version;
  got === want
    ? ok(`Chrome extension connected (version ${got})`)
    : bad(`Chrome is running extension ${got}, this folder has ${want}`, 'Press the reload arrow on "My Chrome" in chrome://extensions');
} else if (health) {
  const pinned = pinnedExtensionId();
  pinned && pinned !== computeExtensionId()
    ? bad("The bridge is locked to an extension from another folder", "npm run setup -- --repin")
    : bad("Chrome extension is not connected", `Open Chrome, go to chrome://extensions, Developer mode, Load unpacked: ${extensionDir()} - and switch My Chrome ON in its popup`);
}

if (process.platform === "win32") {
  fs.existsSync(path.join(STATE_DIR, `${HOST_NAME}.json`))
    ? ok("Extension can start the bridge by itself")
    : bad("Bridge launcher missing", "npm run setup");
  fs.existsSync(startupVbsPath()) ? ok("Starts with Windows") : info("Does not start with Windows (optional: npm run install-startup)");
}

try {
  const entry = readJson(GEMINI_MCP_CONFIG)?.mcpServers?.["antigravity-chrome"]?.args?.[0];
  if (!entry) info("Gemini / Antigravity not set up (optional: npm run install-antigravity)");
  else if (path.resolve(entry).toLowerCase() === MCP_ENTRY.toLowerCase()) ok("Gemini / Antigravity set up");
  else bad(`Gemini / Antigravity points to another folder: ${entry}`, "npm run install-antigravity");
} catch (err) {
  bad(err.message, "Repair that file, then run npm run install-antigravity");
}

if (health) {
  health.remote?.running
    ? info(`Remote access is ON through ${health.remote.provider}. Anyone with the link can control this Chrome.`)
    : ok("Remote access is off (this computer only)");
}

console.log(problems ? `\n${problems} thing(s) to fix.` : "\nEverything is ready.");
process.exitCode = problems ? 1 : 0;
