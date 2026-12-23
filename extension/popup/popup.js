const app = document.getElementById("app");
const powerToggle = document.getElementById("powerToggle");
const statusSub = document.getElementById("statusSub");
const remoteBox = document.getElementById("remoteBox");
const provLocal = document.getElementById("provLocal");
const provTailscale = document.getElementById("provTailscale");
const provCloudflare = document.getElementById("provCloudflare");
const provServeo = document.getElementById("provServeo");
const mcpUrlText = document.getElementById("mcpUrlText");
const copyBtn = document.getElementById("copyBtn");
const activeTabText = document.getElementById("activeTabText");

let currentState = null;
let pollTimer = null;
let busy = false;

function sendBg(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (res) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
      } else {
        resolve(res || { ok: false });
      }
    });
  });
}

function render(state) {
  currentState = state;
  const enabled = Boolean(state?.enabled);
  const remote = state?.remote || {};
  const provider = remote.provider || state?.tunnelProvider || "local";

  powerToggle.checked = enabled;
  provLocal?.classList.toggle("active", provider === "local");
  provTailscale?.classList.toggle("active", provider === "tailscale");
  provCloudflare.classList.toggle("active", provider === "cloudflare");
  provServeo.classList.toggle("active", provider === "serveo");
  activeTabText.textContent = state?.activeTab?.title || "—";

  if (!enabled) {
    app.dataset.state = "off";
    statusSub.textContent = "Off · Blocked";
    remoteBox.classList.add("hidden");
    copyBtn.disabled = true;
    return;
  }

  remoteBox.classList.remove("hidden");

  if (!state.hubReachable) {
    app.dataset.state = "starting";
    statusSub.textContent = "Bridge offline (18923)";
    mcpUrlText.textContent = "Run: node scripts/setup.js";
    copyBtn.disabled = true;
    return;
  }

  if (remote.status === "local") {
    app.dataset.state = "on";
    statusSub.textContent = "Connected · Ready";
    mcpUrlText.textContent = "This computer only";
    mcpUrlText.title = "Not reachable from the internet";
    copyBtn.disabled = true;
    return;
  }

  if (remote.status === "live" && remote.mcpUrl) {
    app.dataset.state = "on";
    statusSub.textContent = "Connected · Ready";
    mcpUrlText.textContent = remote.mcpUrl;
    mcpUrlText.title = remote.mcpUrl;
    copyBtn.disabled = false;
    return;
  }

  if (remote.status === "error") {
    app.dataset.state = "starting";
    statusSub.textContent = "Tunnel error";
    mcpUrlText.textContent = remote.error || "Switch provider";
    copyBtn.disabled = true;
    return;
  }

  app.dataset.state = "starting";
  statusSub.textContent = "Connecting...";
  mcpUrlText.textContent = remote.error || "Starting tunnel...";
  copyBtn.disabled = true;
}

async function refresh() {
  const res = await sendBg({ type: "POPUP_GET_STATE" });
  if (res?.ok) render(res);
}

powerToggle.addEventListener("change", async () => {
  if (busy) return;
  busy = true;
  const nextEnabled = powerToggle.checked;
  try {
    render({
      ...(currentState || {}),
      enabled: nextEnabled,
      remote: { status: nextEnabled ? "starting" : "off", provider: currentState?.remote?.provider || currentState?.tunnelProvider || "local" },
    });
    await sendBg({
      type: "POPUP_SET_ENABLED",
      enabled: nextEnabled,
      provider: currentState?.remote?.provider || currentState?.tunnelProvider || "local",
    });
    await refresh();
  } finally {
    busy = false;
  }
});

async function switchProvider(provider) {
  if (busy) return;
  busy = true;
  try {
    render({
      ...(currentState || {}),
      tunnelProvider: provider,
      remote: { status: currentState?.enabled ? "starting" : "off", provider },
    });
    await sendBg({ type: "POPUP_SWITCH_PROVIDER", provider });
    await refresh();
  } finally {
    busy = false;
  }
}

provLocal?.addEventListener("click", () => switchProvider("local"));
provTailscale?.addEventListener("click", () => switchProvider("tailscale"));
provCloudflare.addEventListener("click", () => switchProvider("cloudflare"));
provServeo.addEventListener("click", () => switchProvider("serveo"));

copyBtn.addEventListener("click", async () => {
  const url = currentState?.remote?.mcpUrl;
  if (!url) return;
  try {
    await navigator.clipboard.writeText(url);
    copyBtn.textContent = "Copied";
    setTimeout(() => {
      copyBtn.textContent = "Copy";
    }, 1200);
  } catch {
    // ignore
  }
});

refresh();
pollTimer = setInterval(refresh, 1500);
window.addEventListener("unload", () => {
  if (pollTimer) clearInterval(pollTimer);
});
