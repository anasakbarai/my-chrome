// Turns remote (internet) access on or off:  node scripts/remote.js tailscale | cloudflare | serveo | local
import { HUB_HOST, HUB_PORT } from "../bridge/config.js";
import { WEAK_LINK_FIX, describeWeakLink, isWeakLink, probePublicLink } from "./lib.js";

const provider = process.argv[2];
if (!["tailscale", "cloudflare", "serveo", "local"].includes(provider)) {
  console.log("Usage: node scripts/remote.js tailscale | cloudflare | serveo | local   (local = off)");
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
    let link = { answered: 0 };
    for (let i = 0; i < 4 && !link.answered; i++) {
      if (i) await new Promise((r) => setTimeout(r, 4000));
      link = await probePublicLink(remote.healthUrl, 4, 8000);
    }
    if (!link.answered) {
      console.log("The link does not answer yet. A new address can take about 10 minutes; check later with: node scripts/doctor.js");
    } else if (isWeakLink(link)) {
      console.log(`${describeWeakLink(link)}.\n${WEAK_LINK_FIX}`);
    } else {
      console.log("The link answers from the internet.");
    }
    console.log("\nNEXT STEP (a person): open the My Chrome popup in Chrome, press Copy, and paste the link into the cloud AI's");
    console.log("connector settings. Treat that link like a password: whoever has it controls your logged-in Chrome.");
  } else {
    console.error(`Remote access is NOT on yet. ${remote?.error || "Unknown error"}`);
    if (/login\.tailscale\.com/.test(remote?.error || "")) {
      console.error("NEXT STEP (a person): open that link, sign in, and allow Funnel.");
    }
    console.error(`When that is done, run this again: node scripts/remote.js ${provider}`);
    process.exitCode = 1;
  }
} catch (err) {
  console.error(`The bridge is not answering (${err.message}). Run: node scripts/setup.js`);
  process.exitCode = 1;
}
