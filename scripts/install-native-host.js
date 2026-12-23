// Lets the extension start the local bridge by itself when it is not running.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { STATE_DIR } from "../bridge/config.js";
import { HOST_NAME, NATIVE_HOST_REG_KEYS, ROOT, computeExtensionId, pinnedExtensionId } from "./lib.js";

if (process.platform !== "win32") {
  console.error("This installer currently supports Windows only.");
  process.exit(1);
}

const cliId = process.argv.slice(2).find((a) => /^[a-p]{32}$/i.test(a));
const ids = [...new Set([cliId?.toLowerCase(), computeExtensionId(), pinnedExtensionId()].filter(Boolean))];

fs.mkdirSync(STATE_DIR, { recursive: true });
const launcherBat = path.join(STATE_DIR, `${HOST_NAME}.bat`);
const launcherJs = path.join(STATE_DIR, `${HOST_NAME}.mjs`);
const manifestPath = path.join(STATE_DIR, `${HOST_NAME}.json`);

// cmd.exe misreads non-English letters inside a .bat, so the project path goes in a URL-encoded .mjs next to it
fs.writeFileSync(
  launcherJs,
  `import ${JSON.stringify(pathToFileURL(path.join(ROOT, "bridge", "native-host.js")).href)};\n`,
  "utf8"
);
fs.writeFileSync(launcherBat, `@echo off\r\n"${process.execPath}" "%~dp0${HOST_NAME}.mjs" %*\r\n`, "utf8");
fs.writeFileSync(
  manifestPath,
  JSON.stringify(
    {
      name: HOST_NAME,
      description: "My Chrome Hub auto-launcher (starts the local bridge on demand)",
      path: launcherBat,
      type: "stdio",
      allowed_origins: ids.map((id) => `chrome-extension://${id}/`),
    },
    null,
    2
  ) + "\n",
  "utf8"
);

if (!process.argv.includes("--no-registry")) {
  for (const key of NATIVE_HOST_REG_KEYS) {
    try {
      execFileSync("reg.exe", ["add", key, "/ve", "/t", "REG_SZ", "/d", manifestPath, "/f"], { stdio: "ignore" });
    } catch (err) {
      console.error(`[native-host] Could not write ${key}: ${err.message}`);
    }
  }
}

console.log(`[native-host] Installed: ${manifestPath}`);
console.log(`[native-host] Allowed extension: ${ids.join(", ")}`);
