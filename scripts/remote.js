// Turns remote (internet) access on or off:  npm run remote -- tailscale | cloudflare | serveo | local
import { HUB_HOST, HUB_PORT } from "../bridge/config.js";

const provider = process.argv[2];
if (!["tailscale", "cloudflare", "serveo", "local"].includes(provider)) {
  console.log("Usage: npm run remote -- tailscale | cloudflare | serveo | local   (local = off)");
  process.exit(1);
}

const base = `http://${HUB_HOST}:${HUB_PORT}`;
try {
  let { remote } = await (
    await fetch(`${base}/remote/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider }),
      signal: AbortSignal.timeout(30000),
    })
  ).json();
  for (let i = 0; i < 30 && remote?.status === "starting"; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    ({ remote } = await (await fetch(`${base}/remote/status`)).json());
  }
  if (remote?.status === "local") {
    console.log("Remote access is off. Only this computer can use the bridge.");
  } else if (remote?.status === "live") {
    console.log(`Remote access is ON through ${provider}.`);
    console.log("Open the My Chrome popup and press Copy to get the link.");
    console.log("Treat that link like a password: whoever has it controls your logged-in Chrome.");
  } else {
    console.error(`Could not turn on ${provider}: ${remote?.error || "unknown error"}`);
    process.exitCode = 1;
  }
} catch (err) {
  console.error(`The bridge is not answering (${err.message}). Run: npm run setup`);
  process.exitCode = 1;
}
