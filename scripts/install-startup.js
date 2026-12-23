import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const HUB_PATH = path.join(ROOT, "bridge", "watchdog.js");
const NODE_EXE = process.execPath;

if (process.platform !== "win32") {
  console.error("Windows Startup script installer is only supported on Windows.");
  process.exit(1);
}

const appData = process.env.APPDATA;
if (!appData) {
  throw new Error("APPDATA environment variable not found.");
}

const startupDir = path.join(
  appData,
  "Microsoft",
  "Windows",
  "Start Menu",
  "Programs",
  "Startup"
);
fs.mkdirSync(startupDir, { recursive: true });

// Remove any older named startup VBS if present
const oldVbs = path.join(startupDir, "AntigravityChromeBridge.vbs");
if (fs.existsSync(oldVbs)) {
  fs.unlinkSync(oldVbs);
}

const vbsPath = path.join(startupDir, "GeminiChromeHelper.vbs");
const escapedNode = NODE_EXE.replace(/"/g, '""');
const escapedHub = HUB_PATH.replace(/"/g, '""');
const escapedRoot = ROOT.replace(/"/g, '""');

const vbsContent = [
  'Set WshShell = CreateObject("WScript.Shell")',
  `WshShell.CurrentDirectory = "${escapedRoot}"`,
  `WshShell.Run """${escapedNode}"" ""${escapedHub}""", 0, False`,
  "Set WshShell = Nothing",
  "",
].join("\r\n");

// UTF-16 with BOM: Windows Script Host cannot read UTF-8 paths with non-English letters
fs.writeFileSync(vbsPath, "\uFEFF" + vbsContent, "utf16le");
console.log(`[startup] Installed silent Windows auto-start launcher: ${vbsPath}`);
