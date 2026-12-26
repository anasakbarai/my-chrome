// Checks the whole installation and says what to do about each problem.
import fs from "node:fs";
import path from "node:path";
import { HUB_HOST, HUB_PORT, STATE_DIR } from "../bridge/config.js";
import {
  GEMINI_MCP_CONFIG, HOST_NAME, MCP_ENTRY, ROOT, WEAK_LINK_FIX, computeExtensionId, describeWeakLink, extensionDir, hubHealth,
  isWeakLink, pinnedExtensionId, probePublicLink, readJson, startupVbsPath,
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
  : bad("Dependencies missing", "node scripts/setup.js");

const health = await hubHealth(1500);
health ? ok("Bridge is running") : bad("Bridge is not running", "node scripts/setup.js");

const want = JSON.parse(fs.readFileSync(path.join(ROOT, "extension", "manifest.json"), "utf8")).version;
if (health?.extensionConnected) {
  const got = health.extensionMeta?.version;
  got === want
    ? ok(`Chrome extension connected (version ${got})`)
    : bad(`Chrome is running extension ${got}, this folder has ${want}`, 'Press the reload arrow on "My Chrome" in chrome://extensions');
} else if (health) {
  const pinned = pinnedExtensionId();
  pinned && pinned !== computeExtensionId()
    ? bad("The bridge is locked to an extension from another folder", "node scripts/setup.js --repin")
    : bad("Chrome extension is not connected", `Open Chrome, go to chrome://extensions, Developer mode, Load unpacked: ${extensionDir()} - and switch My Chrome ON in its popup`);
}

if (process.platform === "win32") {
  fs.existsSync(path.join(STATE_DIR, `${HOST_NAME}.json`))
    ? ok("Extension can start the bridge by itself")
    : bad("Bridge launcher missing", "node scripts/setup.js");
  fs.existsSync(startupVbsPath()) ? ok("Starts with Windows") : info("Does not start with Windows (optional: node scripts/install-startup.js)");
}

try {
  const entry = readJson(GEMINI_MCP_CONFIG)?.mcpServers?.["antigravity-chrome"]?.args?.[0];
  if (!entry) info("Gemini / Antigravity not set up (optional: node scripts/install-antigravity.js)");
  else if (path.resolve(entry).toLowerCase() === MCP_ENTRY.toLowerCase()) ok("Gemini / Antigravity set up");
  else bad(`Gemini / Antigravity points to another folder: ${entry}`, "node scripts/install-antigravity.js");
} catch (err) {
  bad(err.message, "Repair that file, then run node scripts/install-antigravity.js");
}

if (health) {
  const { remote } = await fetch(`http://${HUB_HOST}:${HUB_PORT}/remote/status`, { signal: AbortSignal.timeout(3000) })
    .then((r) => r.json())
    .catch(() => ({ remote: health.remote }));
  if (remote.status === "live") {
    const link = await probePublicLink(remote.healthUrl);
    if (!link.answered) {
      bad(
        `Remote access is on, but its ${remote.provider} link does not answer from the internet`,
        "Check this computer's internet. A new address can take about 10 minutes. Then run this check again"
      );
    } else if (isWeakLink(link)) {
      bad(describeWeakLink(link), WEAK_LINK_FIX);
    } else {
      ok(`Remote access is ON through ${remote.provider} and answers from the internet. Anyone with the link can control this Chrome`);
    }
  } else if (remote.status === "error" || remote.status === "starting") {
    bad(`Remote access through ${remote.provider} is not working: ${remote.error || "still starting"}`, `Fix that, then: node scripts/remote.js ${remote.provider}   (or turn it off: node scripts/remote.js local)`);
  } else {
    info("Remote access is off. During setup, go on with Part 2 in AGENTS.md, unless the user wants this computer only");
  }
}

console.log(problems ? `\n${problems} thing(s) to fix.` : "\nEverything is ready.");
process.exitCode = problems ? 1 : 0;
