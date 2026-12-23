const port = chrome.runtime.connect({ name: "sidepanel" });

const statusBadge = document.getElementById("statusBadge");
const statusText = document.getElementById("statusText");
const pauseBtn = document.getElementById("pauseBtn");
const activeFavicon = document.getElementById("activeFavicon");
const activeTitle = document.getElementById("activeTitle");
const activeUrl = document.getElementById("activeUrl");
const shareBtn = document.getElementById("shareBtn");
const scopeAllBtn = document.getElementById("scopeAllBtn");
const scopeSmartBtn = document.getElementById("scopeSmartBtn");
const scopeHint = document.getElementById("scopeHint");
const managedCount = document.getElementById("managedCount");
const managedTabsList = document.getElementById("managedTabsList");
const closeAgentTabsBtn = document.getElementById("closeAgentTabsBtn");
const feedList = document.getElementById("feedList");
const clearFeedBtn = document.getElementById("clearFeedBtn");

const optAutoShare = document.getElementById("optAutoShare");
const optCdp = document.getElementById("optCdp");
const optOverlay = document.getElementById("optOverlay");
const optCursorSpeed = document.getElementById("optCursorSpeed");
const optPort = document.getElementById("optPort");
const reconnectBtn = document.getElementById("reconnectBtn");
const reloadExtBtn = document.getElementById("reloadExtBtn");

let latestState = null;

function formatTime(ts) {
  const d = new Date(ts);
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function render(state) {
  latestState = state;

  // Connection & pause status
  statusBadge.className = "status-badge";
  if (state.paused) {
    statusBadge.classList.add("paused");
    statusText.textContent = "Paused by user";
    pauseBtn.textContent = "Resume";
    pauseBtn.classList.add("paused");
  } else if (state.wsConnected) {
    statusBadge.classList.add("connected");
    const c = state.mcpClientsCount || 0;
    statusText.textContent = c > 0 ? `Live • ${c} client${c > 1 ? "s" : ""}` : "Bridge Ready";
    pauseBtn.textContent = "Pause";
    pauseBtn.classList.remove("paused");
  } else {
    statusBadge.classList.add("waiting");
    statusText.textContent = "Waiting for My Chrome…";
    pauseBtn.textContent = "Pause";
    pauseBtn.classList.remove("paused");
  }

  // Active tab card
  const tab = state.activeTab;
  if (tab) {
    activeTitle.textContent = tab.title || "Untitled Tab";
    activeUrl.textContent = tab.url || "";
    if (tab.favIconUrl) {
      activeFavicon.src = tab.favIconUrl;
      activeFavicon.classList.remove("hidden");
    } else {
      activeFavicon.classList.add("hidden");
    }
    const isShared = tab.shared || state.settings.controlMode === "all";
    shareBtn.textContent = tab.shared ? "Shared ✓" : state.settings.controlMode === "all" ? "Pin Tab" : "Share Tab";
    shareBtn.classList.toggle("shared", Boolean(tab.shared));
    shareBtn.disabled = false;
  } else {
    activeTitle.textContent = "No active tab";
    activeUrl.textContent = "—";
    activeFavicon.classList.add("hidden");
    shareBtn.disabled = true;
  }

  // Scope toggle
  const isAll = state.settings.controlMode === "all";
  scopeAllBtn.classList.toggle("active", isAll);
  scopeSmartBtn.classList.toggle("active", !isAll);
  scopeHint.textContent = isAll
    ? `Full access across ${state.totalChromeTabs} open tab(s) + My Chrome group`
    : "Restricted to My Chrome group + shared tabs only";

  // Managed tabs
  const tabs = state.managedTabs || [];
  managedCount.textContent = String(tabs.length);
  if (tabs.length === 0) {
    managedTabsList.innerHTML =
      '<div class="empty-state">No active agent or pinned tabs yet. Ask My Chrome to work on Chrome!</div>';
  } else {
    managedTabsList.innerHTML = tabs
      .map((t) => {
        const badges = [];
        if (t.agentName) badges.push(`<span class="pill purple">${escapeHtml(t.agentName)}</span>`);
        if (t.inAgentGroup) badges.push('<span class="pill">My Chrome</span>');
        if (t.shared) badges.push('<span class="pill green">Shared</span>');
        if (t.debuggerAttached) badges.push('<span class="pill">CDP</span>');
        return `
          <div class="tab-item" data-tab-id="${t.tabId}">
            <div class="tab-item-info" data-focus-tab="${t.tabId}">
              <div class="tab-item-title">${escapeHtml(t.title || t.url || `Tab ${t.tabId}`)}</div>
              <div class="tab-badges">${badges.join("")}</div>
            </div>
            <button class="icon-btn" title="Close tab" data-close-tab="${t.tabId}">✕</button>
          </div>
        `;
      })
      .join("");
  }

  // Live action feed
  const feed = state.actionFeed || [];
  if (feed.length === 0) {
    feedList.innerHTML = '<div class="empty-state">Waiting for actions…</div>';
  } else {
    feedList.innerHTML = feed
      .map(
        (item) => `
        <div class="feed-item">
          <span class="feed-dot ${item.ok === false ? "err" : ""}"></span>
          <div class="feed-content">
            <div class="feed-tool">${escapeHtml(item.tool)}${
          item.tabId ? ` <span style="color:#64748b">#${item.tabId}</span>` : ""
        }</div>
            <div class="feed-summary">${escapeHtml(item.summary)}</div>
          </div>
          <span class="feed-time">${formatTime(item.ts)}</span>
        </div>
      `
      )
      .join("");
  }

  // Settings
  optAutoShare.checked = Boolean(state.settings.autoShareOnSidePanel);
  optCdp.checked = Boolean(state.settings.trustedCdpMode);
  optOverlay.checked = Boolean(state.settings.showOverlay);
  optCursorSpeed.value = state.settings.cursorSpeed || "turbo";
  if (document.activeElement !== optPort) {
    optPort.value = String(state.settings.port || 18923);
  }
}

port.onMessage.addListener((msg) => {
  if (msg?.type === "SP_STATE") {
    render(msg);
  }
});

pauseBtn.addEventListener("click", () => {
  port.postMessage({ type: "SP_TOGGLE_PAUSE" });
});

shareBtn.addEventListener("click", () => {
  if (latestState?.activeTab?.tabId) {
    port.postMessage({ type: "SP_TOGGLE_SHARE_TAB", tabId: latestState.activeTab.tabId });
  }
});

scopeAllBtn.addEventListener("click", () => {
  port.postMessage({ type: "SP_UPDATE_SETTINGS", patch: { controlMode: "all" } });
});

scopeSmartBtn.addEventListener("click", () => {
  port.postMessage({ type: "SP_UPDATE_SETTINGS", patch: { controlMode: "smart" } });
});

closeAgentTabsBtn.addEventListener("click", () => {
  port.postMessage({ type: "SP_CLOSE_AGENT_TABS" });
});

clearFeedBtn.addEventListener("click", () => {
  port.postMessage({ type: "SP_CLEAR_FEED" });
});

managedTabsList.addEventListener("click", (e) => {
  const focusEl = e.target.closest("[data-focus-tab]");
  if (focusEl) {
    port.postMessage({ type: "SP_FOCUS_TAB", tabId: Number(focusEl.dataset.focusTab) });
    return;
  }
  const closeEl = e.target.closest("[data-close-tab]");
  if (closeEl) {
    port.postMessage({ type: "SP_CLOSE_TAB", tabId: Number(closeEl.dataset.closeTab) });
  }
});

optAutoShare.addEventListener("change", () => {
  port.postMessage({
    type: "SP_UPDATE_SETTINGS",
    patch: { autoShareOnSidePanel: optAutoShare.checked },
  });
});

optCdp.addEventListener("change", () => {
  port.postMessage({
    type: "SP_UPDATE_SETTINGS",
    patch: { trustedCdpMode: optCdp.checked },
  });
});

optOverlay.addEventListener("change", () => {
  port.postMessage({
    type: "SP_UPDATE_SETTINGS",
    patch: { showOverlay: optOverlay.checked },
  });
});

optCursorSpeed.addEventListener("change", () => {
  port.postMessage({
    type: "SP_UPDATE_SETTINGS",
    patch: { cursorSpeed: optCursorSpeed.value },
  });
});

reconnectBtn.addEventListener("click", () => {
  const newPort = Number(optPort.value) || 18923;
  port.postMessage({ type: "SP_UPDATE_SETTINGS", patch: { port: newPort } });
  port.postMessage({ type: "SP_RECONNECT" });
});

reloadExtBtn?.addEventListener("click", () => {
  port.postMessage({ type: "SP_RELOAD_EXT" });
});

port.postMessage({ type: "SP_GET_STATE" });
