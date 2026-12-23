(() => {
  if (window.__agyOverlayLoaded) return;
  window.__agyOverlayLoaded = true;

  const HOST_ID = "__agy_chrome_overlay_host__";
  let host = document.getElementById(HOST_ID);
  if (!host) {
    host = document.createElement("div");
    host.id = HOST_ID;
    host.style.cssText =
      "position:fixed;inset:0;width:100vw;height:100vh;pointer-events:none;z-index:2147483647;margin:0;padding:0;border:0;background:transparent;";
    (document.documentElement || document.body).appendChild(host);
  }

  const shadow = host.attachShadow({ mode: "closed" });

  const style = document.createElement("style");
  style.textContent = `
    :host {
      all: initial;
    }
    .agy-root {
      position: fixed;
      inset: 0;
      pointer-events: none;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      opacity: 0;
      transition: opacity 220ms ease;
    }
    .agy-root.active {
      opacity: 1;
    }
    .agy-border {
      position: fixed;
      inset: 0;
      pointer-events: none;
      opacity: 1;
      box-shadow: inset 0 0 0 2.5px rgba(244, 81, 30, 0.78),
                  inset 0 0 24px rgba(244, 81, 30, 0.22);
      animation: agyPulseBorder 2.4s ease-in-out infinite;
      transition: box-shadow 260ms ease, opacity 420ms ease;
    }
    .agy-root.finished .agy-border {
      animation: none;
      box-shadow: inset 0 0 0 2.5px rgba(16, 185, 129, 0.85),
                  inset 0 0 22px rgba(16, 185, 129, 0.22);
      opacity: 0;
    }
    @keyframes agyPulseBorder {
      0%, 100% {
        box-shadow: inset 0 0 0 2.5px rgba(244, 81, 30, 0.78),
                    inset 0 0 20px rgba(244, 81, 30, 0.18);
      }
      50% {
        box-shadow: inset 0 0 0 2.5px rgba(255, 112, 67, 0.85),
                    inset 0 0 26px rgba(244, 81, 30, 0.26);
      }
    }
    .agy-highlight {
      position: fixed;
      pointer-events: none;
      border-radius: 6px;
      border: 2px solid #f4511e;
      background: rgba(244, 81, 30, 0.12);
      box-shadow: 0 0 0 4px rgba(244, 81, 30, 0.16);
      opacity: 0;
      transition: opacity 100ms ease, left 75ms ease, top 75ms ease, width 75ms ease, height 75ms ease;
    }
    .agy-highlight.visible {
      opacity: 1;
    }
    .agy-cursor-wrap {
      position: fixed;
      top: 0;
      left: 0;
      pointer-events: none;
      transform: translate3d(-120px, -120px, 0);
      transition: transform 65ms cubic-bezier(0.22, 1, 0.36, 1), opacity 160ms ease;
      opacity: 0;
      will-change: transform, opacity;
      display: flex;
      align-items: flex-start;
      gap: 6px;
    }
    .agy-cursor-wrap.visible {
      opacity: 1;
    }
    .agy-root.finished .agy-cursor-wrap {
      opacity: 0 !important;
      transition: opacity 180ms ease;
    }
    .agy-cursor-svg {
      width: 24px;
      height: 24px;
      filter: drop-shadow(0 2px 5px rgba(0, 0, 0, 0.45));
      transform-origin: 2px 2px;
      transition: transform 70ms ease;
    }
    .agy-cursor-wrap.pressing .agy-cursor-svg {
      transform: scale(0.82);
    }
    .agy-cursor-tag {
      margin-top: 14px;
      padding: 3px 8px;
      border-radius: 999px;
      background: rgba(15, 17, 23, 0.92);
      border: 1px solid rgba(255, 255, 255, 0.18);
      color: #f8fafc;
      font-size: 11px;
      font-weight: 600;
      line-height: 1.3;
      white-space: nowrap;
      max-width: 230px;
      overflow: hidden;
      text-overflow: ellipsis;
      box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35);
      display: flex;
      align-items: center;
      gap: 5px;
    }
    .agy-cursor-tag.empty {
      display: none;
    }
    .agy-ripple {
      position: fixed;
      top: 0;
      left: 0;
      width: 28px;
      height: 28px;
      margin-left: -14px;
      margin-top: -14px;
      border-radius: 50%;
      border: 2.5px solid #f4511e;
      background: rgba(244, 81, 30, 0.22);
      pointer-events: none;
      transform: translate3d(0, 0, 0) scale(0.35);
      opacity: 0.95;
      animation: agyRippleAnim 340ms cubic-bezier(0.16, 1, 0.3, 1) forwards;
    }
    .agy-ripple.right {
      border-color: #fbbc04;
      background: rgba(251, 188, 4, 0.22);
    }
    @keyframes agyRippleAnim {
      0% {
        transform: translate3d(var(--rx), var(--ry), 0) scale(0.35);
        opacity: 0.95;
      }
      100% {
        transform: translate3d(var(--rx), var(--ry), 0) scale(2.15);
        opacity: 0;
      }
    }
    .agy-pill {
      position: fixed;
      bottom: 16px;
      left: 50%;
      transform: translateX(-50%) translateY(8px);
      pointer-events: auto;
      display: flex;
      align-items: center;
      gap: 9px;
      padding: 6px 8px 6px 12px;
      border-radius: 999px;
      background: rgba(15, 17, 23, 0.92);
      backdrop-filter: blur(10px);
      border: 1px solid rgba(255, 255, 255, 0.14);
      box-shadow: 0 10px 30px rgba(0, 0, 0, 0.4);
      color: #f1f5f9;
      font-size: 12px;
      font-weight: 500;
      user-select: none;
      transition: border-color 200ms ease, background 200ms ease, padding 200ms ease, transform 220ms cubic-bezier(0.22, 1, 0.36, 1);
    }
    .agy-root.active .agy-pill {
      transform: translateX(-50%) translateY(0);
    }
    .agy-root.finished .agy-pill {
      pointer-events: none;
      padding: 6px 14px 6px 10px;
      border-color: rgba(16, 185, 129, 0.55);
      background: rgba(6, 30, 24, 0.94);
      box-shadow: 0 10px 28px rgba(16, 185, 129, 0.25);
    }
    .agy-done-icon {
      display: none;
      width: 18px;
      height: 18px;
      border-radius: 50%;
      background: #10b981;
      color: #ffffff;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      font-size: 11px;
      font-weight: 800;
      line-height: 1;
    }
    .agy-root.finished .agy-done-icon {
      display: inline-flex;
      animation: agyDonePop 240ms cubic-bezier(0.22, 1, 0.36, 1);
    }
    @keyframes agyDonePop {
      0% { transform: scale(0.55); opacity: 0.2; }
      100% { transform: scale(1); opacity: 1; }
    }
    .agy-root.finished .agy-brand-mini,
    .agy-root.finished .agy-stop-btn {
      display: none;
    }
    .agy-root.finished .agy-status-text {
      color: #a7f3d0;
      font-weight: 600;
    }
    .agy-brand-mini {
      width: 20px;
      height: 20px;
      flex-shrink: 0;
    }
    .agy-status-text {
      max-width: 240px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: #e2e8f0;
    }
    .agy-stop-btn {
      pointer-events: auto;
      cursor: pointer;
      border: 0;
      border-radius: 999px;
      padding: 4px 10px;
      font-size: 11px;
      font-weight: 600;
      color: #fff;
      background: #ef4444;
      transition: background 120ms ease, transform 80ms ease;
    }
    .agy-stop-btn:hover {
      background: #dc2626;
    }
    .agy-stop-btn:active {
      transform: scale(0.95);
    }
  `;

  const root = document.createElement("div");
  root.className = "agy-root";
  root.innerHTML = `
    <div class="agy-border"></div>
    <div class="agy-highlight"></div>
    <div class="agy-cursor-wrap">
      <svg class="agy-cursor-svg" viewBox="0 0 24 24" fill="none">
        <defs>
          <linearGradient id="agyCursorGrad" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stop-color="#F4511E"/>
            <stop offset="100%" stop-color="#FF7043"/>
          </linearGradient>
        </defs>
        <path d="M3 2L20 11.2L12.1 13.6L9.4 21.3L3 2Z" fill="url(#agyCursorGrad)" stroke="#FFFFFF" stroke-width="1.6" stroke-linejoin="round"/>
      </svg>
      <div class="agy-cursor-tag empty"></div>
    </div>
    <div class="agy-pill">
      <img class="agy-brand-mini" src="${chrome.runtime.getURL("icons/icon48.png")}" alt="My Chrome" />
      <span class="agy-done-icon" aria-hidden="true">✓</span>
      <span class="agy-status-text">My Chrome active</span>
      <button class="agy-stop-btn" type="button">Stop</button>
    </div>
  `;

  shadow.appendChild(style);
  shadow.appendChild(root);

  const cursorWrap = root.querySelector(".agy-cursor-wrap");
  const cursorTag = root.querySelector(".agy-cursor-tag");
  const highlightBox = root.querySelector(".agy-highlight");
  const statusText = root.querySelector(".agy-status-text");
  const stopBtn = root.querySelector(".agy-stop-btn");

  let cursorX = Math.round((window.innerWidth || 1200) * 0.5);
  let cursorY = Math.round((window.innerHeight || 800) * 0.5);
  let speedMs = 18;
  let highlightTimer = null;
  let pressTimer = null;
  let finishHideTimer = null;
  let finishCleanupTimer = null;
  let idleSafetyTimer = null;
  let enabled = true;
  let isActive = false;
  let lastExplicitTs = 0;
  let lastAutoTrackTs = 0;

  const IDLE_SAFETY_MS = 22000; // self-cleanup guard (> 7s finish idle + active RPC pings) so border/cursor can never freeze indefinitely

  function clearLifecycleTimers() {
    if (finishHideTimer) {
      clearTimeout(finishHideTimer);
      finishHideTimer = null;
    }
    if (finishCleanupTimer) {
      clearTimeout(finishCleanupTimer);
      finishCleanupTimer = null;
    }
    if (idleSafetyTimer) {
      clearTimeout(idleSafetyTimer);
      idleSafetyTimer = null;
    }
  }

  function armIdleSafety() {
    if (idleSafetyTimer) clearTimeout(idleSafetyTimer);
    idleSafetyTimer = setTimeout(() => {
      idleSafetyTimer = null;
      if (isActive) {
        showFinished("Finished", 1000);
      }
    }, IDLE_SAFETY_MS);
  }

  // Show sleek green "Finished ✓" toast, fade out cursor & border immediately, then hide cleanly.
  function showFinished(label = "Finished", holdMs = 1150) {
    clearLifecycleTimers();
    isActive = false;
    cursorWrap.classList.remove("visible");
    highlightBox.classList.remove("visible");
    cursorTag.textContent = "";
    cursorTag.classList.add("empty");

    if (!enabled || !root.classList.contains("active")) {
      root.classList.remove("active", "finished");
      return;
    }

    statusText.textContent = label || "Finished";
    root.classList.add("finished");
    const safeHold = Math.max(400, Math.min(Number(holdMs) || 1150, 3000));
    finishHideTimer = setTimeout(() => {
      finishHideTimer = null;
      root.classList.remove("active");
      finishCleanupTimer = setTimeout(() => {
        finishCleanupTimer = null;
        if (!isActive) root.classList.remove("finished");
      }, 240);
    }, safeHold);
  }

  const SPEED_MAP = {
    instant: 0,
    turbo: 18,
    fast: 50,
    normal: 130,
  };

  stopBtn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    setActive(false);
    try {
      chrome.runtime.sendMessage({ type: "AGY_USER_STOP" });
    } catch {
      // ignore
    }
  });

  function ensureMounted() {
    if (!host.isConnected) {
      const parent = document.documentElement || document.body;
      if (parent) parent.appendChild(host);
    }
  }

  function clampPoint(x, y) {
    const w = Math.max(10, window.innerWidth || 1200);
    const h = Math.max(10, window.innerHeight || 800);
    return [
      Math.round(Math.max(2, Math.min(w - 4, x))),
      Math.round(Math.max(2, Math.min(h - 4, y))),
    ];
  }

  function quickLabel(el) {
    if (!el || el.nodeType !== 1) return "";
    const raw =
      el.getAttribute("aria-label") ||
      el.getAttribute("placeholder") ||
      el.getAttribute("title") ||
      el.getAttribute("download") ||
      el.innerText ||
      el.value ||
      el.tagName.toLowerCase();
    const clean = String(raw || "").replace(/\s+/g, " ").trim();
    return clean.length > 36 ? clean.slice(0, 35) + "…" : clean;
  }

  function setActive(active, opts = {}) {
    ensureMounted();
    clearLifecycleTimers();
    if (typeof opts.enabled === "boolean") enabled = opts.enabled;
    if (opts.cursorSpeed && opts.cursorSpeed in SPEED_MAP) {
      speedMs = SPEED_MAP[opts.cursorSpeed];
    }
    if (opts.label) {
      statusText.textContent = opts.label;
    } else if (active) {
      statusText.textContent = "My Chrome active";
    }

    isActive = Boolean(active && enabled);

    if (!enabled) {
      root.classList.remove("active", "finished");
      cursorWrap.classList.remove("visible");
      highlightBox.classList.remove("visible");
      return;
    }

    if (active) {
      root.classList.remove("finished");
      root.classList.add("active");
      armIdleSafety();
    } else {
      root.classList.remove("active", "finished");
      cursorWrap.classList.remove("visible");
      highlightBox.classList.remove("visible");
    }
  }

  function setCursorLabel(label) {
    if (label) {
      cursorTag.textContent = label;
      cursorTag.classList.remove("empty");
      statusText.textContent = label;
    } else {
      cursorTag.textContent = "";
      cursorTag.classList.add("empty");
    }
  }

  function durationFor(tx, ty, overrideSpeedMs) {
    if (typeof overrideSpeedMs === "number") return overrideSpeedMs;
    if (speedMs <= 0) return 0;
    const dist = Math.hypot(tx - cursorX, ty - cursorY);
    if (dist < 3) return 0;
    // Turbo (Float-style): crisp 60fps visual glide (50-130ms) without blocking CDP dispatch!
    if (speedMs <= 20) {
      return Math.round(Math.min(130, 50 + dist * 0.11));
    }
    const base = speedMs <= 50 ? 90 : 170;
    const perPx = speedMs <= 50 ? 0.18 : 0.36;
    const cap = speedMs <= 50 ? 240 : 460;
    return Math.round(Math.min(cap, base + dist * perPx));
  }

  // Returns the glide duration (ms) so callers can wait until the cursor ARRIVES.
  function move(x, y, label, overrideSpeedMs, from) {
    if (!enabled) return 0;
    ensureMounted();
    clearLifecycleTimers();
    isActive = true;
    root.classList.remove("finished");
    root.classList.add("active");
    armIdleSafety();

    const [tx, ty] = clampPoint(x, y);
    const wasVisible = cursorWrap.classList.contains("visible");

    if (!wasVisible) {
      // Seed from last known position (survives navigation) else viewport center
      const [sx, sy] = clampPoint(
        from && typeof from[0] === "number" ? from[0] : (window.innerWidth || 1200) * 0.5,
        from && typeof from[1] === "number" ? from[1] : (window.innerHeight || 800) * 0.5
      );
      cursorX = sx;
      cursorY = sy;
      cursorWrap.style.transition = "none";
      cursorWrap.style.transform = `translate3d(${sx}px, ${sy}px, 0)`;
      cursorWrap.classList.add("visible");
      void cursorWrap.offsetWidth;
    }

    const ms = durationFor(tx, ty, overrideSpeedMs);
    cursorWrap.style.transition = `transform ${ms}ms cubic-bezier(0.25, 0.8, 0.3, 1), opacity 90ms ease`;
    cursorX = tx;
    cursorY = ty;
    cursorWrap.style.transform = `translate3d(${cursorX}px, ${cursorY}px, 0)`;
    if (label !== undefined) setCursorLabel(label);
    return ms;
  }

  function showHighlight(rect, durationMs = 420) {
    if (!enabled || !rect || rect.width <= 0 || rect.height <= 0) return;
    ensureMounted();
    clearTimeout(highlightTimer);
    highlightBox.style.left = `${Math.round(rect.left)}px`;
    highlightBox.style.top = `${Math.round(rect.top)}px`;
    highlightBox.style.width = `${Math.round(rect.width)}px`;
    highlightBox.style.height = `${Math.round(rect.height)}px`;
    highlightBox.classList.add("visible");
    highlightTimer = setTimeout(() => {
      highlightBox.classList.remove("visible");
    }, durationMs);
  }

  function spawnRipple(x, y, button = "left") {
    if (!enabled) return;
    const ripple = document.createElement("div");
    ripple.className = `agy-ripple${button === "right" ? " right" : ""}`;
    ripple.style.setProperty("--rx", `${Math.round(x)}px`);
    ripple.style.setProperty("--ry", `${Math.round(y)}px`);
    root.appendChild(ripple);
    setTimeout(() => ripple.remove(), 360);
  }

  function pulsePress() {
    clearTimeout(pressTimer);
    cursorWrap.classList.add("pressing");
    pressTimer = setTimeout(() => cursorWrap.classList.remove("pressing"), 85);
  }

  // Glide first, THEN press + ripple once the cursor has actually arrived.
  function animateClick(x, y, { button = "left", label, rect, from } = {}) {
    if (!enabled) return 0;
    lastExplicitTs = Date.now();
    if (rect && rect.width > 0 && rect.height > 0) showHighlight(rect, 380);
    const ms = move(x, y, label, undefined, from);
    const px = cursorX;
    const py = cursorY;
    setTimeout(() => {
      pulsePress();
      spawnRipple(px, py, button);
    }, ms);
    return ms;
  }

  function animateKey({ x, y, rect, label, from } = {}) {
    if (!enabled) return 0;
    lastExplicitTs = Date.now();
    let ms = 0;
    if (typeof x === "number" && typeof y === "number") {
      if (rect && rect.width > 0 && rect.height > 0) showHighlight(rect, 320);
      ms = move(x, y, label, undefined, from);
    } else {
      ensureMounted();
      clearLifecycleTimers();
      isActive = true;
      root.classList.remove("finished");
      root.classList.add("active");
      armIdleSafety();
      if (!cursorWrap.classList.contains("visible")) {
        ms = move(cursorX, cursorY, label, undefined, from);
      } else if (label !== undefined) {
        setCursorLabel(label);
      }
    }
    setTimeout(pulsePress, ms);
    return ms;
  }

  function setHidden(hidden) {
    host.style.display = hidden ? "none" : "";
  }

  // Passive capture tracking so programmatic clicks/focus/inputs from javascript_tool
  // (e.g. btn.click(), a.click(), input.focus()) also glide the cursor & show feedback!
  function trackSyntheticDomEvent(e, kind) {
    if (!enabled || !isActive) return;
    if (e.isTrusted) return; // Never chase the user's physical mouse/keyboard
    const now = Date.now();
    if (now - lastExplicitTs < 75 || now - lastAutoTrackTs < 35) return;

    const el = e.target;
    if (!el || el.nodeType !== 1 || el === host || host.contains(el)) return;

    lastAutoTrackTs = now;
    const rect = el.getBoundingClientRect();
    const lbl = quickLabel(el);

    if (rect.width >= 2 && rect.height >= 2) {
      const [cx, cy] = clampPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      if (kind === "click") {
        showHighlight(rect, 340);
        move(cx, cy, lbl ? `Click ${lbl}` : "Click");
        pulsePress();
        spawnRipple(cursorX, cursorY, "left");
      } else {
        showHighlight(rect, 280);
        move(cx, cy, lbl ? `${kind} ${lbl}` : kind);
      }
    } else if (kind === "click") {
      // Hidden dynamic element such as <a download="...">.click()
      const dl = el.getAttribute?.("download");
      if (dl) setCursorLabel(`Download ${dl}`);
      pulsePress();
      spawnRipple(cursorX, cursorY, "left");
    }
  }

  window.addEventListener("click", (e) => trackSyntheticDomEvent(e, "click"), {
    capture: true,
    passive: true,
  });
  window.addEventListener("focusin", (e) => trackSyntheticDomEvent(e, "Focus"), {
    capture: true,
    passive: true,
  });
  window.addEventListener("input", (e) => trackSyntheticDomEvent(e, "Input"), {
    capture: true,
    passive: true,
  });

  window.__agyOverlay = {
    setActive,
    showFinished,
    move,
    showHighlight,
    animateClick,
    animateKey,
    setHidden,
  };

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== "object") return false;
    if (msg.type === "OVERLAY_SET_ACTIVE") {
      setActive(Boolean(msg.active), msg);
      sendResponse({ ok: true });
      return false;
    }
    if (msg.type === "OVERLAY_FINISH") {
      showFinished(msg.label || "Finished", msg.holdMs ?? 1150);
      sendResponse({ ok: true });
      return false;
    }
    if (msg.type === "OVERLAY_PING_ALIVE") {
      if (isActive) armIdleSafety();
      sendResponse({ ok: true });
      return false;
    }
    if (msg.type === "OVERLAY_MOVE") {
      lastExplicitTs = Date.now();
      if (msg.rect) showHighlight(msg.rect, msg.durationMs || 380);
      const ms = move(msg.x, msg.y, msg.label, msg.speedMs, msg.from) || 0;
      if (msg.nonBlocking || speedMs <= 20) {
        sendResponse({ ok: true, ms: 0, visualMs: ms, pos: [cursorX, cursorY] });
        return false;
      }
      // Reply only after the glide finishes so background acts on arrival
      setTimeout(() => sendResponse({ ok: true, ms, pos: [cursorX, cursorY] }), ms + 16);
      return true;
    }
    if (msg.type === "OVERLAY_CLICK") {
      const ms = animateClick(msg.x, msg.y, msg) || 0;
      if (msg.nonBlocking || speedMs <= 20) {
        sendResponse({ ok: true, ms: 0, visualMs: ms, pos: [cursorX, cursorY] });
        return false;
      }
      setTimeout(() => sendResponse({ ok: true, ms, pos: [cursorX, cursorY] }), ms + 16);
      return true;
    }
    if (msg.type === "OVERLAY_KEY") {
      const ms = animateKey(msg) || 0;
      if (msg.nonBlocking || speedMs <= 20) {
        sendResponse({ ok: true, ms: 0, visualMs: ms, pos: [cursorX, cursorY] });
        return false;
      }
      setTimeout(() => sendResponse({ ok: true, ms, pos: [cursorX, cursorY] }), ms + 16);
      return true;
    }
    if (msg.type === "OVERLAY_HIGHLIGHT") {
      if (msg.rect) showHighlight(msg.rect, msg.durationMs || 420);
      if (msg.label) setCursorLabel(msg.label);
      sendResponse({ ok: true });
      return false;
    }
    if (msg.type === "OVERLAY_SET_HIDDEN") {
      setHidden(Boolean(msg.hidden));
      sendResponse({ ok: true });
      return false;
    }
    return false;
  });
})();
