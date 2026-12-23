import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HUB_HOST, HUB_PORT } from "./config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WATCHDOG_ENTRY = path.join(__dirname, "watchdog.js");
const HUB_ENTRY = path.join(__dirname, "hub.js");

function sendNative(obj) {
  const json = Buffer.from(JSON.stringify(obj), "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(json.length, 0);
  process.stdout.write(Buffer.concat([header, json]));
}

async function isHubHealthy(timeoutMs = 500) {
  try {
    const res = await fetch(`http://${HUB_HOST}:${HUB_PORT}/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function ensureHubStarted() {
  if (await isHubHealthy(400)) {
    return { ok: true, alreadyRunning: true };
  }

  const entry = WATCHDOG_ENTRY;
  const child = spawn(process.execPath, [entry], {
    cwd: path.resolve(__dirname, ".."),
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: { ...process.env },
  });
  child.unref();

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await isHubHealthy(350)) {
      return { ok: true, started: true, pid: child.pid };
    }
    await new Promise((r) => setTimeout(r, 120));
  }

  // Fallback: try launching hub.js directly if watchdog didn't bind in time
  const direct = spawn(process.execPath, [HUB_ENTRY], {
    cwd: path.resolve(__dirname, ".."),
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: { ...process.env },
  });
  direct.unref();

  const deadline2 = Date.now() + 3000;
  while (Date.now() < deadline2) {
    if (await isHubHealthy(350)) {
      return { ok: true, started: true, pid: direct.pid, direct: true };
    }
    await new Promise((r) => setTimeout(r, 120));
  }

  return { ok: false, error: `Hub did not respond on ${HUB_HOST}:${HUB_PORT} in time` };
}

// Read one Chrome Native Messaging frame (4-byte LE uint32 length + UTF-8 JSON)
let buf = Buffer.alloc(0);
let handled = false;

process.stdin.on("data", async (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  if (handled || buf.length < 4) return;
  const msgLen = buf.readUInt32LE(0);
  if (buf.length < 4 + msgLen) return;

  handled = true;
  let req = {};
  try {
    req = JSON.parse(buf.subarray(4, 4 + msgLen).toString("utf8"));
  } catch {
    req = {};
  }

  try {
    if (req.action === "ensure_hub" || !req.action) {
      const res = await ensureHubStarted();
      sendNative(res);
    } else {
      sendNative({ ok: false, error: `Unknown action: ${req.action}` });
    }
  } catch (err) {
    sendNative({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }

  setTimeout(() => process.exit(0), 50);
});

process.stdin.on("end", () => {
  if (!handled) process.exit(0);
});

// Safety exit if Chrome closes pipe without sending a message
setTimeout(() => {
  if (!handled) process.exit(0);
}, 10000).unref();
