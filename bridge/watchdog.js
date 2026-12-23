import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HUB_HOST, HUB_PORT } from "./config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HUB_ENTRY = path.join(__dirname, "hub.js");

async function isHubHealthy() {
  try {
    const res = await fetch(`http://${HUB_HOST}:${HUB_PORT}/health`, {
      signal: AbortSignal.timeout(800),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function main() {
  if (await isHubHealthy()) {
    process.exit(0);
  }

  let shuttingDown = false;
  let child = null;

  const stop = () => {
    shuttingDown = true;
    try {
      child?.kill();
    } catch {
      // ignore
    }
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  while (!shuttingDown) {
    if (await isHubHealthy()) {
      process.exit(0);
    }

    const exitCode = await new Promise((resolve) => {
      child = spawn(process.execPath, [HUB_ENTRY], {
        stdio: "ignore",
        windowsHide: true,
        env: { ...process.env },
      });
      child.on("exit", (code) => resolve(code ?? 1));
      child.on("error", () => resolve(1));
    });
    child = null;

    // Exit code 0 means intentional /shutdown or EADDRINUSE (another hub is already running)
    if (shuttingDown || exitCode === 0) {
      process.exit(0);
    }

    await new Promise((r) => setTimeout(r, 2000));
  }
}

main().catch(() => process.exit(1));
