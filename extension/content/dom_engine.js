(() => {
  if (window.__agyDomEngineLoaded) return;
  window.__agyDomEngineLoaded = true;

  const refMap = new Map();
  const elemToRef = new WeakMap();
  let nextRefNum = 1;

  const hasNativeCheckVisibility =
    typeof Element !== "undefined" && typeof Element.prototype.checkVisibility === "function";

  const INTERACTIVE_ROLES = new Set([
    "button",
    "link",
    "listitem",
    "row",
    "gridcell",
    "menuitem",
    "menuitemcheckbox",
    "menuitemradio",
    "option",
    "radio",
    "switch",
    "tab",
    "textbox",
    "searchbox",
    "combobox",
    "listbox",
    "slider",
    "spinbutton",
    "checkbox",
    "treeitem",
  ]);

  const INTERACTIVE_TAGS = new Set([
    "A",
    "BUTTON",
    "INPUT",
    "SELECT",
    "TEXTAREA",
    "SUMMARY",
    "OPTION",
  ]);

  const STRUCTURAL_TAGS = new Set([
    "MAIN",
    "NAV",
    "HEADER",
    "FOOTER",
    "ASIDE",
    "ARTICLE",
    "SECTION",
    "DIALOG",
    "FORM",
    "TABLE",
    "THEAD",
    "TBODY",
    "TR",
    "UL",
    "OL",
    "LI",
    "H1",
    "H2",
    "H3",
    "H4",
    "H5",
    "H6",
    "IMG",
  ]);

  const CSS_SELECTOR_HINT_RE = /^[#.\[]|[,>+~:]|\[.*\]/;

  const hasWeakRef = typeof WeakRef === "function";

  function sweepDeadRefs() {
    if (!hasWeakRef || refMap.size <= 2000) return;
    for (const [k, wr] of refMap.entries()) {
      const el = wr && typeof wr.deref === "function" ? wr.deref() : wr;
      if (!el || !el.isConnected) refMap.delete(k);
    }
  }

  function getRef(el) {
    let ref = elemToRef.get(el);
    if (!ref) {
      ref = `ref_${nextRefNum++}`;
      elemToRef.set(el, ref);
      if ((nextRefNum & 511) === 0) sweepDeadRefs();
    }
    refMap.set(ref, hasWeakRef ? new WeakRef(el) : el);
    return ref;
  }

  function resolveRefElement(ref) {
    if (!ref) return null;
    const raw = refMap.get(ref);
    const el = raw && typeof raw.deref === "function" ? raw.deref() : raw;
    if (!el || !el.isConnected) {
      refMap.delete(ref);
      return null;
    }
    return el;
  }

  function clampCoord(x, y) {
    const maxX = Math.max(2, (window.innerWidth || 1200) - 2);
    const maxY = Math.max(2, (window.innerHeight || 800) - 2);
    return [
      Math.round(Math.max(2, Math.min(maxX, x))),
      Math.round(Math.max(2, Math.min(maxY, y))),
    ];
  }

  function serializeRect(rect) {
    return {
      left: Math.round(rect.left),
      top: Math.round(rect.top),
      width: Math.max(1, Math.round(rect.width)),
      height: Math.max(1, Math.round(rect.height)),
    };
  }

  function getElemWindow(el) {
    return el?.ownerDocument?.defaultView || window;
  }

  function getElemStyle(el) {
    try {
      return getElemWindow(el).getComputedStyle(el);
    } catch {
      return window.getComputedStyle(el);
    }
  }

  function getFrameOffset(el) {
    let ox = 0;
    let oy = 0;
    try {
      let win = el?.ownerDocument?.defaultView;
      while (win && win !== window && win.frameElement) {
        const r = win.frameElement.getBoundingClientRect();
        ox += r.left;
        oy += r.top;
        win = win.parent;
      }
    } catch {
      // cross-origin boundary
    }
    return [ox, oy];
  }

  function isViewportCollapsed() {
    return (window.innerWidth || 0) < 10 || (window.innerHeight || 0) < 10;
  }

  function isScrollableOverflow(val) {
    return val === "auto" || val === "scroll" || val === "overlay";
  }

  function intersectBounds(a, b) {
    if (!a) return b;
    if (!b) return a;
    return {
      left: Math.max(a.left, b.left),
      top: Math.max(a.top, b.top),
      right: Math.min(a.right, b.right),
      bottom: Math.min(a.bottom, b.bottom),
    };
  }

  function rectsIntersect(r, bounds) {
    if (!bounds) return true;
    return !(
      r.bottom <= bounds.top ||
      r.right <= bounds.left ||
      r.top >= bounds.bottom ||
      r.left >= bounds.right
    );
  }

  function isInViewportRect(rect, scrollClip = null) {
    const vw = window.innerWidth || 0;
    const vh = window.innerHeight || 0;
    if (vw < 10 || vh < 10) return true;
    const vp = { left: 0, top: 0, right: vw, bottom: vh };
    if (!rectsIntersect(rect, vp)) return false;
    if (scrollClip && scrollClip.right > scrollClip.left && scrollClip.bottom > scrollClip.top) {
      return rectsIntersect(rect, scrollClip);
    }
    return true;
  }

  // Visibility + bounding box check that supports Shadow DOM, same-origin iframes,
  // display:contents, scrollable inner containers, and active:false background tabs.
  function getVisibleRect(el, requireInViewport = false, opts = {}) {
    if (!el || !el.isConnected) return null;
    const {
      backgroundTab = false,
      allowZeroRect = false,
      offsetX = null,
      offsetY = null,
      scrollClip = null,
      style: preStyle = null,
      ancestorZeroOpacity = false,
    } = opts;

    const style = preStyle || getElemStyle(el);
    if (!style) return null;
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      style.visibility === "collapse"
    ) {
      return null;
    }

    const collapsedVp = isViewportCollapsed();
    const skipViewportFilter = Boolean(backgroundTab) || collapsedVp;
    if (!allowZeroRect && (ancestorZeroOpacity || parseFloat(style.opacity || "1") === 0)) {
      return null;
    }
    if (allowZeroRect && parseFloat(style.opacity || "1") === 0) {
      return null;
    }

    let ox = offsetX;
    let oy = offsetY;
    if (ox === null || oy === null) {
      [ox, oy] = getFrameOffset(el);
    }

    let raw = el.getBoundingClientRect();
    if ((raw.width < 1 || raw.height < 1) && style.display === "contents") {
      const clientRects = el.getClientRects?.();
      if (clientRects && clientRects.length > 0 && clientRects[0].width >= 1 && clientRects[0].height >= 1) {
        raw = clientRects[0];
      } else if (el.firstElementChild) {
        raw = el.firstElementChild.getBoundingClientRect();
      }
    }

    let rect = {
      left: raw.left + ox,
      top: raw.top + oy,
      right: raw.right + ox,
      bottom: raw.bottom + oy,
      width: raw.width,
      height: raw.height,
    };

    if (rect.width < 1 || rect.height < 1) {
      if (allowZeroRect || collapsedVp) {
        // Background tabs (active: false) may zero out layout rects before paint; keep CSS-visible elements.
        rect = { left: ox, top: oy, right: ox + 1, bottom: oy + 1, width: 1, height: 1 };
      } else {
        return null;
      }
    }

    if (requireInViewport && !skipViewportFilter) {
      const effectiveClip = style.position === "fixed" ? null : scrollClip;
      if (!isInViewportRect(rect, effectiveClip)) {
        return null;
      }
    }

    return rect;
  }

  function getRole(el) {
    const explicit = el.getAttribute("role");
    if (explicit) return explicit.toLowerCase();
    const tag = el.tagName;
    if (tag === "A" && el.hasAttribute("href")) return "link";
    if (tag === "BUTTON") return "button";
    if (tag === "SELECT") return "combobox";
    if (tag === "TEXTAREA") return "textbox";
    if (tag === "IMG") return "img";
    if (tag === "NAV") return "navigation";
    if (tag === "MAIN") return "main";
    if (tag === "DIALOG") return "dialog";
    if (/^H[1-6]$/.test(tag)) return "heading";
    if (tag === "INPUT") {
      const t = (el.getAttribute("type") || "text").toLowerCase();
      if (t === "checkbox") return "checkbox";
      if (t === "radio") return "radio";
      if (t === "submit" || t === "button" || t === "reset") return "button";
      if (t === "range") return "slider";
      if (t === "search") return "searchbox";
      return "textbox";
    }
    if (el.isContentEditable) return "textbox";
    return tag.toLowerCase();
  }

  function cleanText(str, maxLen = 110) {
    if (!str) return "";
    const normalized = String(str).replace(/\s+/g, " ").trim();
    if (normalized.length <= maxLen) return normalized;
    return normalized.slice(0, maxLen - 1) + "…";
  }

  function getLabel(el) {
    const aria = el.getAttribute("aria-label");
    if (aria) return cleanText(aria);

    const rootNode = el.getRootNode ? el.getRootNode() : document;
    const ownerDoc = el.ownerDocument || document;

    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const text = labelledBy
        .split(/\s+/)
        .map((id) => {
          const target =
            (rootNode && typeof rootNode.getElementById === "function"
              ? rootNode.getElementById(id)
              : null) || ownerDoc.getElementById(id);
          return target?.innerText || target?.textContent || "";
        })
        .join(" ")
        .trim();
      if (text) return cleanText(text);
    }

    if (el.id) {
      try {
        const escaped = CSS.escape(el.id);
        const lbl =
          (rootNode && typeof rootNode.querySelector === "function"
            ? rootNode.querySelector(`label[for="${escaped}"]`)
            : null) || ownerDoc.querySelector(`label[for="${escaped}"]`);
        if (lbl?.innerText || lbl?.textContent) return cleanText(lbl.innerText || lbl.textContent);
      } catch {
        // ignore invalid escape
      }
    }

    const parentLabel = el.closest("label");
    if (parentLabel && parentLabel !== el) {
      const cloneText = cleanText(parentLabel.innerText || parentLabel.textContent);
      if (cloneText) return cloneText;
    }

    const placeholder = el.getAttribute("placeholder");
    if (placeholder) return cleanText(placeholder);

    const title = el.getAttribute("title");
    if (title) return cleanText(title);

    const alt = el.getAttribute("alt");
    if (alt) return cleanText(alt);

    if (el.tagName === "INPUT") {
      const t = (el.getAttribute("type") || "").toLowerCase();
      if (t === "submit" || t === "button" || t === "reset") {
        return cleanText(el.value || t);
      }
    }

    // Avoid O(N^2) synchronous layout reflows from calling innerText on large container subtrees!
    const childCount = el.children ? el.children.length : 0;
    if (childCount > 4) {
      let direct = "";
      for (let n = el.firstChild; n && direct.length < 140; n = n.nextSibling) {
        if (n.nodeType === 3 && n.nodeValue) direct += " " + n.nodeValue;
      }
      const trimmedDirect = cleanText(direct, 110);
      if (trimmedDirect) return trimmedDirect;
      const rawTc = el.textContent || "";
      return cleanText(rawTc.length > 260 ? rawTc.slice(0, 260) : rawTc, 110);
    }

    const rawTc = el.textContent || "";
    if (rawTc.length > 600) {
      return cleanText(rawTc.slice(0, 260), 110);
    }
    return cleanText(el.innerText || rawTc, 110);
  }

  // Fast <0.2ms check for visible cross-origin (or opaque sandboxed) iframes so background.js
  // skips expensive multi-frame discovery completely on the ~95% of pages without them.
  function hasVisibleCrossOriginIframes() {
    if (window !== window.top) return false;
    const checkRoot = (root, depth = 0) => {
      if (!root || depth > 5) return false;
      const iframes = root.querySelectorAll ? root.querySelectorAll("iframe") : [];
      for (const fr of iframes) {
        let isCross = false;
        try {
          if (!fr.contentDocument) isCross = true;
        } catch {
          isCross = true;
        }
        if (isCross) {
          const r = fr.getBoundingClientRect();
          if (r.width >= 20 && r.height >= 20) return true;
        }
      }
      // Check open shadow roots of custom elements (bounded fast scan)
      if (depth < 2 && root.querySelectorAll) {
        const all = root.getElementsByTagName ? root.getElementsByTagName("*") : [];
        const lim = Math.min(all.length, 600);
        for (let i = 0; i < lim; i++) {
          const sr = all[i].shadowRoot;
          if (sr && checkRoot(sr, depth + 1)) return true;
        }
      }
      return false;
    };
    return checkRoot(document, 0);
  }

  function isInteractive(el, { style = null, rect = null, insideInteractive = false } = {}) {
    if (!el || el.nodeType !== 1) return false;
    if (el.id === "__agy_chrome_overlay_host__") return false;
    const ownerDoc = el.ownerDocument || document;
    if (el === ownerDoc.body || el === ownerDoc.documentElement) return false;

    const tag = el.tagName;
    if (INTERACTIVE_TAGS.has(tag)) {
      if (tag === "INPUT" && (el.getAttribute("type") || "").toLowerCase() === "hidden") {
        return false;
      }
      if (
        tag === "A" &&
        !el.hasAttribute("href") &&
        !el.hasAttribute("onclick") &&
        el.getAttribute("tabindex") === null
      ) {
        return false;
      }
      return true;
    }

    const role = (el.getAttribute("role") || "").toLowerCase();
    if (role && INTERACTIVE_ROLES.has(role)) return true;

    if (
      el.isContentEditable ||
      el.getAttribute("contenteditable") === "true" ||
      el.getAttribute("contenteditable") === "" ||
      el.getAttribute("contenteditable") === "plaintext-only"
    ) {
      return true;
    }

    const tabindex = el.getAttribute("tabindex");
    if (tabindex !== null && tabindex !== "-1") return true;

    if (el.hasAttribute("onclick")) return true;
    if (el.hasAttribute("jsaction") && el.children.length <= 8) return true;

    // Clickable div/span/li/custom web components with cursor: pointer
    if (
      (tag === "DIV" || tag === "SPAN" || tag === "LI" || tag.includes("-")) &&
      el.children.length <= 10
    ) {
      const computed = style || getElemStyle(el);
      if (computed?.cursor === "pointer") {
        const hasOwnLabel = Boolean(el.getAttribute("aria-label") || el.getAttribute("title"));
        // Avoid duplicating inner spans that merely inherit cursor:pointer from an interactive parent
        if (insideInteractive && !hasOwnLabel) return false;
        const vw = window.innerWidth || 1200;
        const vh = window.innerHeight || 800;
        const isPageSized = rect && rect.width > vw * 0.92 && rect.height > vh * 0.85;
        if (isPageSized) return false;
        if (hasOwnLabel || cleanText(el.innerText || el.textContent, 80).length > 0) {
          return true;
        }
      }
    }
    return false;
  }

  function getChildEntries(node, offsetX = 0, offsetY = 0) {
    const entries = [];
    if (node.shadowRoot) {
      for (const c of node.shadowRoot.children) {
        entries.push({ el: c, offsetX, offsetY });
      }
    }
    if (node.children) {
      for (const c of node.children) {
        entries.push({ el: c, offsetX, offsetY });
      }
    }
    if (node.tagName === "IFRAME") {
      try {
        const frameDoc = node.contentDocument;
        const frameRoot = frameDoc?.body || frameDoc?.documentElement;
        if (frameRoot) {
          const ir = node.getBoundingClientRect();
          entries.push({ el: frameRoot, offsetX: offsetX + ir.left, offsetY: offsetY + ir.top });
        }
      } catch {
        // cross-origin iframe
      }
    }
    return entries;
  }

  function getChildElements(node) {
    return getChildEntries(node, 0, 0).map((e) => e.el);
  }

  function formatLine(el, role, indentLevel, cachedRect) {
    const ref = getRef(el);
    const rect = cachedRect || el.getBoundingClientRect();
    const [cx, cy] = clampCoord(rect.left + rect.width / 2, rect.top + rect.height / 2);
    const label = getLabel(el);
    const indent = "  ".repeat(Math.min(indentLevel, 8));
    const parts = [`${indent}[${ref}] ${role}`];
    if (label) parts.push(`"${label.replace(/"/g, '\\"')}"`);

    if (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT") {
      const type = (el.getAttribute("type") || "").toLowerCase();
      if (type === "checkbox" || type === "radio") {
        parts.push(`checked=${Boolean(el.checked)}`);
      } else if (type === "password") {
        parts.push(`value=${el.value ? `"***(${el.value.length})"` : '""'}`);
      } else if (el.value) {
        parts.push(`val="${cleanText(el.value, 60).replace(/"/g, '\\"')}"`);
      }
    }

    if (el.tagName === "A") {
      const href = el.getAttribute("href");
      if (href && !href.startsWith("javascript:")) {
        parts.push(`href="${cleanText(href, 70).replace(/"/g, '\\"')}"`);
      }
    }

    if (el.disabled || el.getAttribute("aria-disabled") === "true") {
      parts.push("disabled");
    }
    if (el.getAttribute("aria-expanded") !== null) {
      parts.push(`expanded=${el.getAttribute("aria-expanded")}`);
    }

    parts.push(`@${cx},${cy}`);
    return parts.join(" ");
  }

  function readPage({
    filter = "interactive",
    depth = 30,
    refId = null,
    maxChars = 10000,
    visibleOnly = false,
    backgroundTab = false,
    allowZeroRect = false,
  } = {}) {
    const startNode = refId ? resolveRefElement(refId) : document.body || document.documentElement;
    if (!startNode) {
      return {
        error: refId ? `Reference "${refId}" is no longer attached to the DOM.` : "No document root found.",
      };
    }

    const collapsedVp = isViewportCollapsed();
    const effectiveVisibleOnly = Boolean(visibleOnly) && !backgroundTab && !collapsedVp;
    const effectiveAllowZero = Boolean(allowZeroRect) || collapsedVp;
    const lines = [];
    let totalChars = 0;
    let truncated = false;
    let count = 0;
    const visited = new Set();

    const [startOx, startOy] = refId ? getFrameOffset(startNode) : [0, 0];

    function walk(el, currentDepth, visualIndent, offsetX, offsetY, scrollClip, insideInteractive, ancestorZeroOpacity) {
      if (truncated || currentDepth > depth) return;
      if (!el || el.nodeType !== 1 || visited.has(el)) return;
      if (el.id === "__agy_chrome_overlay_host__") return;
      visited.add(el);

      const tag = el.tagName;
      if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "TEMPLATE") {
        return;
      }

      const style = getElemStyle(el);
      // Only prune entire subtree on display:none — NEVER prune on 0x0 wrapper or display:contents!
      if (!style || style.display === "none") return;

      const ownZeroOpacity = parseFloat(style.opacity || "1") === 0;
      const zeroOpacity = ancestorZeroOpacity || ownZeroOpacity;

      // Skip SVG internals unless the SVG itself is explicitly interactive
      const isSvg = tag === "SVG" || el instanceof SVGElement;
      if (isSvg && !el.hasAttribute("role") && !el.hasAttribute("onclick") && el.getAttribute("tabindex") === null) {
        return;
      }

      const rect = getVisibleRect(el, false, {
        backgroundTab: Boolean(backgroundTab),
        allowZeroRect: effectiveAllowZero,
        offsetX,
        offsetY,
        scrollClip,
        style,
        ancestorZeroOpacity: zeroOpacity,
      });

      const interactive = rect
        ? isInteractive(el, { style, rect, insideInteractive })
        : false;
      const role = interactive || filter !== "interactive" ? getRole(el) : "";
      const isStructural = filter !== "interactive" && (STRUCTURAL_TAGS.has(tag) || el.hasAttribute("role"));
      const effectiveClip = style.position === "fixed" ? null : scrollClip;
      const inViewport =
        !effectiveVisibleOnly || (rect !== null && isInViewportRect(rect, effectiveClip));

      let include = false;
      if (rect && inViewport) {
        if (filter === "interactive") {
          include = interactive;
        } else {
          include =
            interactive ||
            isStructural ||
            (el.children.length === 0 && cleanText(el.innerText || el.textContent, 100).length > 0);
        }
      }

      let nextIndent = visualIndent;
      if (include) {
        const line = formatLine(el, role, visualIndent, rect);
        if (totalChars + line.length + 1 > maxChars) {
          truncated = true;
          return;
        }
        lines.push(line);
        totalChars += line.length + 1;
        count++;
        nextIndent = visualIndent + 1;
      }

      if (isSvg) return;

      // Track scrollable container bounds cleanly without clipping on 0x0 wrappers
      let nextScrollClip = scrollClip;
      if (
        effectiveVisibleOnly &&
        rect &&
        rect.width > 16 &&
        rect.height > 16 &&
        (isScrollableOverflow(style.overflowY) || isScrollableOverflow(style.overflowX)) &&
        (el.scrollHeight > el.clientHeight + 2 || el.scrollWidth > el.clientWidth + 2)
      ) {
        const containerBounds = {
          left: rect.left,
          top: rect.top,
          right: rect.right,
          bottom: rect.bottom,
        };
        if (isInViewportRect(rect, null)) {
          nextScrollClip = intersectBounds(scrollClip, containerBounds);
        }
      }

      const nextInsideInteractive = insideInteractive || interactive;
      const kids = getChildEntries(el, offsetX, offsetY);
      for (const child of kids) {
        if (truncated) break;
        walk(
          child.el,
          currentDepth + 1,
          nextIndent,
          child.offsetX,
          child.offsetY,
          nextScrollClip,
          nextInsideInteractive,
          zeroOpacity
        );
      }
    }

    walk(startNode, 0, 0, startOx, startOy, null, false, false);

    // If a background/occluded tab had zeroed layout rects or paused CSS entrance animations
    // (e.g., WhatsApp Web wrapper paused at opacity:0 while hidden), retry once with CSS-only visibility.
    if (count === 0 && (backgroundTab || document.hidden) && !effectiveAllowZero && !refId) {
      return readPage({
        filter,
        depth,
        refId,
        maxChars,
        visibleOnly: false,
        backgroundTab: true,
        allowZeroRect: true,
      });
    }

    if (truncated) {
      lines.push("... [output truncated at maxChars; pass refId or narrower filter/depth]");
    }

    return {
      url: window.location.href,
      title: document.title,
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
        scrollX: Math.round(window.scrollX),
        scrollY: Math.round(window.scrollY),
        scrollHeight: Math.round((document.documentElement || document.body)?.scrollHeight || 0),
      },
      elementCount: count,
      truncated,
      hasCrossOriginFrames: hasVisibleCrossOriginIframes(),
      tree: lines.join("\n"),
    };
  }

  async function waitForSettle(maxMs = 200) {
    // 1. Ensure document has finished initial parsing
    if (document.readyState === "loading") {
      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          document.removeEventListener("DOMContentLoaded", finish);
          clearTimeout(t);
          resolve();
        };
        const t = setTimeout(finish, 2500);
        document.addEventListener("DOMContentLoaded", finish, { once: true });
      });
    }

    // 2. Wait for 2 animation frames raced with maxMs so background tabs (throttled rAF) never hang
    const waitMs = Math.max(40, Math.min(Number(maxMs) || 200, 1000));
    await Promise.race([
      new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      }),
      new Promise((resolve) => setTimeout(resolve, waitMs)),
    ]);

    // 3. Synchronously flush layout before measuring
    try {
      void (document.body || document.documentElement)?.offsetHeight;
    } catch {
      // ignore
    }
  }

  async function readPageWithSettle(opts = {}) {
    if (opts.settle && document.readyState === "loading") {
      await waitForSettle(opts.settleMs ?? 120);
    } else if (opts.settle) {
      try {
        void (document.body || document.documentElement)?.offsetHeight;
      } catch {
        // ignore
      }
    }
    // Zero-delay first attempt: return immediately in 0ms when interactive elements are already mounted!
    let res = readPage(opts);
    if (opts.settle && !res.error && res.elementCount === 0) {
      await waitForSettle(Math.min(Number(opts.settleMs) || 90, 110));
      res = readPage(opts);
      if (!res.error && res.elementCount === 0) {
        await new Promise((r) => setTimeout(r, 130));
        try {
          void (document.body || document.documentElement)?.offsetHeight;
        } catch {
          // ignore
        }
        res = readPage(opts);
      }
    }
    return res;
  }

  function querySelectorVisible(selector, maxResults = 12, backgroundTab = false) {
    const out = [];
    const seen = new Set();
    const visitedRoots = new Set();

    const collectFromRoot = (root, offsetX, offsetY) => {
      if (!root || out.length >= maxResults || visitedRoots.has(root)) return;
      visitedRoots.add(root);
      let list;
      try {
        list = root.querySelectorAll(selector);
      } catch {
        return;
      }
      for (const el of list) {
        if (out.length >= maxResults) return;
        if (seen.has(el) || el.id === "__agy_chrome_overlay_host__") continue;
        const rect = getVisibleRect(el, false, { backgroundTab, offsetX, offsetY });
        if (rect) {
          seen.add(el);
          out.push({ el, rect });
        }
      }
    };

    // Recursively walk open shadow roots AND same-origin iframes
    const walkDeep = (node, offsetX, offsetY) => {
      if (!node || out.length >= maxResults) return;
      if (node.id === "__agy_chrome_overlay_host__") return;
      if (node.shadowRoot) {
        collectFromRoot(node.shadowRoot, offsetX, offsetY);
        for (const c of node.shadowRoot.children) walkDeep(c, offsetX, offsetY);
      }
      if (node.tagName === "IFRAME") {
        try {
          const frameDoc = node.contentDocument;
          if (frameDoc) {
            const ir = node.getBoundingClientRect();
            const fx = offsetX + ir.left;
            const fy = offsetY + ir.top;
            collectFromRoot(frameDoc, fx, fy);
            const fRoot = frameDoc.body || frameDoc.documentElement;
            if (fRoot) walkDeep(fRoot, fx, fy);
          }
        } catch {
          // cross-origin iframe
        }
      }
      for (const c of node.children || []) walkDeep(c, offsetX, offsetY);
    };

    collectFromRoot(document, 0, 0);
    if (out.length < maxResults) {
      walkDeep(document.body || document.documentElement, 0, 0);
    }
    return out;
  }

  function collectAllElements(root, out = [], offsetX = 0, offsetY = 0, visited = new Set()) {
    if (!root || root.nodeType !== 1 || visited.has(root)) return out;
    if (root.id === "__agy_chrome_overlay_host__") return out;
    visited.add(root);
    const tag = root.tagName;
    if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "TEMPLATE" || tag === "SVG") {
      return out;
    }
    const style = getElemStyle(root);
    if (!style || style.display === "none") return out;
    out.push({ el: root, offsetX, offsetY, style });
    for (const child of getChildEntries(root, offsetX, offsetY)) {
      collectAllElements(child.el, out, child.offsetX, child.offsetY, visited);
    }
    return out;
  }

  const SEMANTIC_CANDIDATE_SELECTOR =
    "a,button,input,select,textarea,summary,option,label,h1,h2,h3,h4,h5,h6,[role],[contenteditable],[tabindex],[aria-label],[placeholder],[title],[onclick],[jsaction]";

  function findElements({ query, maxResults = 12, highlightTop = false, backgroundTab = false } = {}) {
    const hasCrossOriginFrames = hasVisibleCrossOriginIframes();
    const q = String(query || "").trim();
    if (!q) return { url: window.location.href, title: document.title, matches: [], hasCrossOriginFrames };
    const qLower = q.toLowerCase();

    const matches = [];
    const seen = new Set();
    const looksLikeExplicitCss = CSS_SELECTOR_HINT_RE.test(q) || INTERACTIVE_TAGS.has(q.toUpperCase());

    // Fast path: CSS selector lookup ONLY when query looks like an explicit CSS selector or interactive tag
    if (looksLikeExplicitCss) {
      try {
        document.querySelector(q);
        const direct = querySelectorVisible(q, maxResults, backgroundTab);
        for (const { el, rect } of direct) {
          seen.add(el);
          matches.push({
            ref: getRef(el),
            score: 100,
            role: getRole(el),
            tag: el.tagName.toLowerCase(),
            name: getLabel(el),
            rect: serializeRect(rect),
            center: clampCoord(rect.left + rect.width / 2, rect.top + rect.height / 2),
          });
        }
      } catch {
        // Not a valid CSS selector, fall back to semantic search
      }

      if (matches.length > 0) {
        if (highlightTop && matches[0] && window.__agyOverlay) {
          window.__agyOverlay.move(
            matches[0].center[0],
            matches[0].center[1],
            `Found ${matches[0].name || matches[0].tag}`
          );
          window.__agyOverlay.showHighlight(matches[0].rect, 340);
        }
        return {
          url: window.location.href,
          title: document.title,
          hasCrossOriginFrames,
          matches,
        };
      }
    }

    const deadline = performance.now() + 120;
    const scored = [];
    const tokens = qLower.split(/\s+/).filter(Boolean);

    const scoreCandidate = (el, offsetX, offsetY, preStyle = null) => {
      if (seen.has(el) || el.id === "__agy_chrome_overlay_host__") return;
      if (hasNativeCheckVisibility && !backgroundTab && !el.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true })) {
        const st = preStyle || getElemStyle(el);
        if (!st || st.display !== "contents") return;
      }
      const style = preStyle || getElemStyle(el);
      const rect = getVisibleRect(el, false, { backgroundTab, offsetX, offsetY, style });
      if (!rect) return;
      seen.add(el);

      const label = getLabel(el);
      const role = getRole(el);
      const placeholder = el.getAttribute("placeholder") || "";
      const nameAttr = el.getAttribute("name") || "";
      const href = el.getAttribute("href") || "";
      const idAttr = el.id || "";

      const haystack = `${label} ${role} ${placeholder} ${nameAttr} ${idAttr} ${href}`.toLowerCase();
      if (!haystack.trim()) return;

      let score = 0;
      const labelLower = label.toLowerCase();
      if (labelLower === qLower) score += 95;
      else if (labelLower.startsWith(qLower)) score += 75;
      else if (labelLower.includes(qLower)) score += 55;
      else if (haystack.includes(qLower)) score += 35;
      else if (tokens.length > 1 && tokens.every((t) => haystack.includes(t))) score += 28;

      if (score <= 0) return;
      if (isInteractive(el, { style, rect })) score += 15;
      if (el.children.length > 6) score -= 12;

      scored.push({ el, score, role, label, rect });
    };

    // Tier 1: Fast targeted interactive/semantic elements across Light DOM + Shadow DOM + same-origin iframes
    const scanRoots = (root, ox, oy, visitedRoots) => {
      if (!root || visitedRoots.has(root) || performance.now() > deadline) return;
      visitedRoots.add(root);
      if (root.querySelectorAll) {
        const cands = root.querySelectorAll(SEMANTIC_CANDIDATE_SELECTOR);
        for (let i = 0; i < cands.length; i++) {
          if ((i & 31) === 0 && performance.now() > deadline) return;
          scoreCandidate(cands[i], ox, oy);
        }
      }
      const walkSub = (node) => {
        if (!node || performance.now() > deadline) return;
        if (node.shadowRoot) {
          scanRoots(node.shadowRoot, ox, oy, visitedRoots);
          for (const c of node.shadowRoot.children) walkSub(c);
        }
        if (node.tagName === "IFRAME") {
          try {
            if (node.contentDocument) {
              const ir = node.getBoundingClientRect();
              scanRoots(node.contentDocument, ox + ir.left, oy + ir.top, visitedRoots);
            }
          } catch {
            // cross-origin
          }
        }
        const kids = node.children;
        if (kids) {
          for (let k = 0; k < kids.length; k++) walkSub(kids[k]);
        }
      };
      walkSub(root.body || root.documentElement || root);
    };

    scanRoots(document, 0, 0, new Set());

    // Tier 2: Only scan leaf/clickable div/span/custom elements if Tier 1 didn't already find strong matches
    const strongHits = scored.filter((s) => s.score >= 70).length;
    if (strongHits < maxResults && performance.now() <= deadline) {
      const all = collectAllElements(document.body || document.documentElement);
      for (let i = 0; i < all.length; i++) {
        if ((i & 31) === 0 && performance.now() > deadline) break;
        const { el, offsetX, offsetY, style } = all[i];
        if (el.children && el.children.length > 8) continue;
        scoreCandidate(el, offsetX, offsetY, style);
      }
    }

    scored.sort((a, b) => b.score - a.score);
    for (const item of scored) {
      if (matches.length >= maxResults) break;
      matches.push({
        ref: getRef(item.el),
        score: item.score,
        role: item.role,
        tag: item.el.tagName.toLowerCase(),
        name: item.label,
        rect: serializeRect(item.rect),
        center: clampCoord(
          item.rect.left + item.rect.width / 2,
          item.rect.top + item.rect.height / 2
        ),
      });
    }

    if (highlightTop && matches[0] && window.__agyOverlay) {
      window.__agyOverlay.move(
        matches[0].center[0],
        matches[0].center[1],
        `Found ${matches[0].name || matches[0].tag}`
      );
      window.__agyOverlay.showHighlight(matches[0].rect, 340);
    }

    return {
      url: window.location.href,
      title: document.title,
      hasCrossOriginFrames,
      matches,
    };
  }

  // Universal element lookup supporting ref, CSS selector, OR semantic query
  function resolveTargetElement({ ref, selector, query } = {}) {
    if (ref) {
      const el = resolveRefElement(ref);
      if (el) return el;
    }
    if (selector) {
      try {
        const found = querySelectorVisible(selector, 1);
        if (found.length > 0) return found[0].el;
      } catch {
        // invalid CSS selector; fall through to query if provided
      }
    }
    const q = query || (!ref && selector ? selector : null);
    if (q) {
      const res = findElements({ query: q, maxResults: 1 });
      if (res.matches?.length > 0) {
        return resolveRefElement(res.matches[0].ref);
      }
    }
    return null;
  }

  function getPageText({ maxChars = 30000, selector = null } = {}) {
    let target = null;
    if (selector) {
      try {
        target = document.querySelector(selector);
      } catch (err) {
        return { error: `Invalid CSS selector "${selector}": ${err.message}` };
      }
      if (!target) {
        const deep = querySelectorVisible(selector, 1, true);
        if (deep.length > 0) target = deep[0].el;
      }
      if (!target) {
        return { error: `No element matched selector "${selector}".` };
      }
    } else {
      const candidates = [
        document.querySelector("main"),
        document.querySelector("article"),
        document.querySelector('[role="main"]'),
        document.body,
        document.documentElement,
      ];
      target =
        candidates.find((c) => c && (c.innerText || c.textContent || "").trim().length > 0) ||
        document.body ||
        document.documentElement;
    }

    const raw = (target?.innerText || target?.textContent || "").replace(/\n{3,}/g, "\n\n").trim();
    const truncated = raw.length > maxChars;
    const text = truncated ? raw.slice(0, maxChars) : raw;

    return {
      url: window.location.href,
      title: document.title,
      charCount: raw.length,
      truncated,
      hasCrossOriginFrames: hasVisibleCrossOriginIframes(),
      text,
    };
  }

  // Double/triple click must land on a real word: the middle of a paragraph's box is often blank
  // (short last line, gap between lines), which selects nothing. Links are avoided, they would navigate.
  // Returns viewport coordinates of the word nearest to the box centre, or null to keep the centre.
  function findTextPoint(el, cx, cy, ox, oy) {
    if (/^(INPUT|TEXTAREA|SELECT|CANVAS|IMG|VIDEO|IFRAME)$/.test(el.tagName)) return null;
    const doc = el.ownerDocument;
    const root = el.getRootNode?.()?.elementFromPoint ? el.getRootNode() : doc;
    const distTo = (r) =>
      Math.hypot(
        Math.max(r.left + ox - cx, 0, cx - r.right - ox),
        Math.max(r.top + oy - cy, 0, cy - r.bottom - oy)
      );
    const nearest = (range) => {
      let best = null;
      for (const r of range.getClientRects()) {
        if (r.width < 1 || r.height < 1) continue;
        const d = distTo(r);
        if (!best || d < best.d) best = { d, r };
      }
      return best;
    };

    const range = doc.createRange();
    const nodes = [];
    const walker = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(), i = 0; n && i < 1500; n = walker.nextNode(), i++) {
      if (!n.data.trim()) continue;
      range.selectNodeContents(n);
      const hit = nearest(range);
      if (!hit) continue;
      const link = n.parentElement?.closest("a[href], button, [role='button'], [role='link']");
      nodes.push({ n, d: hit.d, inLink: Boolean(link && link !== el && el.contains(link)) });
    }
    nodes.sort((a, b) => a.inLink - b.inLink || a.d - b.d);

    for (const { n } of nodes.slice(0, 5)) {
      const words = [];
      for (const m of n.data.slice(0, 20000).matchAll(/[\p{L}\p{M}\p{N}]+/gu)) {
        range.setStart(n, m.index);
        range.setEnd(n, m.index + m[0].length);
        const w = nearest(range);
        if (w) words.push(w);
        if (words.length >= 1500) break;
      }
      words.sort((a, b) => a.d - b.d);
      for (const { r } of words.slice(0, 12)) {
        const x = r.left + r.width / 2;
        const y = r.top + r.height / 2;
        if (x + ox < 2 || y + oy < 2 || x + ox > window.innerWidth - 2 || y + oy > window.innerHeight - 2) continue;
        const top = root.elementFromPoint(x, y);
        if (top && (el.contains(top) || top.contains(el))) return [x + ox, y + oy];
      }
    }
    return null;
  }

  // Text the user would copy with Ctrl+C right now. null = unknown (cross-origin frame, password field).
  function getSelectedText() {
    let doc = document;
    let active = doc.activeElement;
    while (active?.tagName === "IFRAME") {
      let inner = null;
      try {
        inner = active.contentDocument;
      } catch {
        // cross-origin
      }
      if (!inner) return null;
      doc = inner;
      active = doc.activeElement;
    }
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    if (active && /^(INPUT|TEXTAREA)$/.test(active.tagName)) {
      if (active.type === "password") return null;
      try {
        if (typeof active.selectionStart === "number") {
          return active.value.slice(active.selectionStart, active.selectionEnd);
        }
      } catch {
        // this input type has no text selection
      }
      return null;
    }
    return String(doc.getSelection?.() || "");
  }

  async function resolveRefCoords({ ref, selector, query, scrollIntoView = true, padding = 0, aimAtText = false } = {}) {
    const el = resolveTargetElement({ ref, selector, query });
    if (!el) {
      const targetDesc = ref || selector || query || "target";
      return {
        error: `Element "${targetDesc}" not found or not visible. Run find/read_page or use wait_for.`,
      };
    }

    if (scrollIntoView) {
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    }

    // getBoundingClientRect() synchronously flushes layout — never await requestAnimationFrame
    // because Chrome throttles/pauses rAF on background tabs for 10-40s!
    const raw = el.getBoundingClientRect();
    const [ox, oy] = getFrameOffset(el);
    const rect = {
      left: raw.left + ox,
      top: raw.top + oy,
      right: raw.right + ox,
      bottom: raw.bottom + oy,
      width: raw.width,
      height: raw.height,
    };
    const pad = Math.max(0, Number(padding) || 0);
    const left = Math.max(0, Math.floor(rect.left - pad));
    const top = Math.max(0, Math.floor(rect.top - pad));
    const right = Math.min(window.innerWidth, Math.ceil(rect.right + pad));
    const bottom = Math.min(window.innerHeight, Math.ceil(rect.bottom + pad));
    const resolvedRef = getRef(el);
    let center = clampCoord(rect.left + rect.width / 2, rect.top + rect.height / 2);
    if (aimAtText) {
      try {
        const point = findTextPoint(el, center[0], center[1], ox, oy);
        if (point) center = clampCoord(point[0], point[1]);
      } catch {
        // keep the box centre
      }
    }

    return {
      ok: true,
      ref: resolvedRef,
      tag: el.tagName.toLowerCase(),
      label: getLabel(el) || el.tagName.toLowerCase(),
      center,
      rect: serializeRect(rect),
      clipRect: {
        x: left,
        y: top,
        width: Math.max(1, right - left),
        height: Math.max(1, bottom - top),
      },
      frameInfo: {
        isTop: window === window.top,
        href: window.location.href,
        title: document.title,
        width: window.innerWidth || 0,
        height: window.innerHeight || 0,
      },
    };
  }

  // Locate a cross-origin <iframe> element in this document to compute its viewport offset.
  function findIframeRect({ href = "", width = 0, height = 0, title = "" } = {}) {
    const frames = [];
    const collect = (root, ox, oy, visited) => {
      if (!root || visited.has(root)) return;
      visited.add(root);
      const list = root.querySelectorAll ? root.querySelectorAll("iframe") : [];
      for (const fr of list) {
        const r = fr.getBoundingClientRect();
        if (r.width < 10 || r.height < 10) continue;
        frames.push({
          el: fr,
          left: r.left + ox,
          top: r.top + oy,
          width: r.width,
          height: r.height,
          src: fr.getAttribute("src") || fr.src || "",
          title: fr.getAttribute("title") || "",
        });
      }
      // Recurse open shadow roots & same-origin iframes
      const walk = (node) => {
        if (!node) return;
        if (node.shadowRoot) {
          collect(node.shadowRoot, ox, oy, visited);
          for (const c of node.shadowRoot.children) walk(c);
        }
        if (node.tagName === "IFRAME") {
          try {
            if (node.contentDocument) {
              const ir = node.getBoundingClientRect();
              collect(node.contentDocument, ox + ir.left, oy + ir.top, visited);
            }
          } catch {
            // cross-origin iframe
          }
        }
        for (const c of node.children || []) walk(c);
      };
      walk(root.body || root.documentElement || root);
    };
    collect(document, 0, 0, new Set());
    if (frames.length === 0) return { ok: false };

    let best = null;
    let bestScore = -1;
    const normHref = String(href || "").split("#")[0];
    let hrefHost = "";
    try {
      hrefHost = normHref ? new URL(normHref).host : "";
    } catch {
      hrefHost = "";
    }

    for (const f of frames) {
      let score = 0;
      const fSrc = String(f.src || "").split("#")[0];
      if (normHref && fSrc && (fSrc === normHref || fSrc.startsWith(normHref) || normHref.startsWith(fSrc))) {
        score += 100;
      } else if (hrefHost && fSrc.includes(hrefHost)) {
        score += 45;
      }
      if (title && f.title && f.title.toLowerCase() === title.toLowerCase()) {
        score += 35;
      }
      if (width > 0 && height > 0) {
        const dw = Math.abs(f.width - width);
        const dh = Math.abs(f.height - height);
        if (dw <= 4 && dh <= 4) score += 60;
        else if (dw <= 25 && dh <= 25) score += 25;
      }
      if (score > bestScore) {
        bestScore = score;
        best = f;
      }
    }

    if (!best || (bestScore < 25 && frames.length > 1)) {
      return { ok: false, count: frames.length };
    }
    return {
      ok: true,
      left: Math.round(best.left),
      top: Math.round(best.top),
      width: Math.round(best.width),
      height: Math.round(best.height),
      score: bestScore,
    };
  }

  function getActiveTarget() {
    const ae = document.activeElement;
    if (!ae || ae === document.body || ae === document.documentElement) {
      return { ok: false };
    }
    const rect = getVisibleRect(ae, false);
    if (!rect) return { ok: false };
    return {
      ok: true,
      ref: getRef(ae),
      tag: ae.tagName.toLowerCase(),
      label: getLabel(ae) || ae.tagName.toLowerCase(),
      center: clampCoord(rect.left + rect.width / 2, rect.top + rect.height / 2),
      rect: serializeRect(rect),
    };
  }

  async function waitForTarget({
    selector = null,
    query = null,
    text = null,
    state = "visible",
    timeoutMs = 8000,
  } = {}) {
    const maxWait = Math.max(50, Math.min(25000, Number(timeoutMs) || 8000));
    const startedAt = Date.now();
    const wantHidden = state === "hidden";

    function checkNow() {
      if (selector || query) {
        const el = resolveTargetElement({ selector, query });
        if (wantHidden) {
          return !el ? { ok: true, state: "hidden", elapsedMs: Date.now() - startedAt } : null;
        }
        if (el) {
          const rect = el.getBoundingClientRect();
          const center = clampCoord(rect.left + rect.width / 2, rect.top + rect.height / 2);
          const sRect = serializeRect(rect);
          const label = getLabel(el) || el.tagName.toLowerCase();
          if (window.__agyOverlay) {
            window.__agyOverlay.move(center[0], center[1], `Ready: ${label}`);
            window.__agyOverlay.showHighlight(sRect, 320);
          }
          return {
            ok: true,
            ref: getRef(el),
            tag: el.tagName.toLowerCase(),
            label,
            center,
            rect: sRect,
            elapsedMs: Date.now() - startedAt,
          };
        }
        return null;
      }

      if (text) {
        const needle = String(text).toLowerCase();
        const bodyText = (document.body?.innerText || "").toLowerCase();
        const present = bodyText.includes(needle);
        if (wantHidden ? !present : present) {
          return { ok: true, matchedText: text, elapsedMs: Date.now() - startedAt };
        }
        return null;
      }

      return { error: "wait_for requires selector, query, or text." };
    }

    const immediate = checkNow();
    if (immediate) return immediate;

    return await new Promise((resolve) => {
      let done = false;
      let throttleTimer = null;

      const finish = (res) => {
        if (done) return;
        done = true;
        observer.disconnect();
        clearInterval(poller);
        clearTimeout(deadlineTimer);
        clearTimeout(throttleTimer);
        resolve(res);
      };

      const runCheck = () => {
        if (done) return;
        const hit = checkNow();
        if (hit) finish(hit);
      };

      const observer = new MutationObserver(() => {
        if (throttleTimer) return;
        throttleTimer = setTimeout(() => {
          throttleTimer = null;
          runCheck();
        }, 30);
      });

      observer.observe(document.documentElement || document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        characterData: Boolean(text),
      });

      const poller = setInterval(runCheck, 90);
      const deadlineTimer = setTimeout(() => {
        const finalHit = checkNow();
        if (finalHit) {
          finish(finalHit);
        } else {
          finish({
            ok: false,
            error: `Timed out after ${maxWait}ms waiting for ${
              selector || query || text || "condition"
            } (${state}).`,
            elapsedMs: Date.now() - startedAt,
          });
        }
      }, maxWait);
    });
  }

  function setNativeValue(el, value) {
    const proto =
      el.tagName === "TEXTAREA"
        ? HTMLTextAreaElement.prototype
        : el.tagName === "SELECT"
        ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
    if (descriptor && typeof descriptor.set === "function") {
      descriptor.set.call(el, value);
    } else {
      el.value = value;
    }
  }

  // ---- Typing helpers: make sure keystrokes actually land in an editable ----
  const TEXT_INPUT_TYPES = new Set([
    "", "text", "search", "email", "url", "tel", "password", "number",
    "date", "datetime-local", "month", "time", "week",
  ]);

  function isEditable(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.tagName === "TEXTAREA") return !el.disabled && !el.readOnly;
    if (el.tagName === "INPUT") {
      const t = (el.getAttribute("type") || "").toLowerCase();
      return TEXT_INPUT_TYPES.has(t) && !el.disabled && !el.readOnly;
    }
    return Boolean(el.isContentEditable);
  }

  function deepActiveElement() {
    let ae = document.activeElement;
    while (ae && ae.shadowRoot && ae.shadowRoot.activeElement) ae = ae.shadowRoot.activeElement;
    return ae;
  }

  function findEditableNear(el) {
    if (!el) return null;
    if (isEditable(el)) return el;
    if (el.tagName === "LABEL" && el.control && isEditable(el.control)) return el.control;
    const inner = Array.from(
      el.querySelectorAll(
        'textarea, input, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]'
      )
    ).find((c) => isEditable(c) && c.offsetParent !== null);
    if (inner) return inner;
    const up = el.closest('[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]');
    return up && isEditable(up) ? up : null;
  }

  function isGoogleSheetsPage() {
    return (
      /(^|\.)docs\.google\.com$/i.test(window.location.hostname) &&
      /^\/spreadsheets\b/i.test(window.location.pathname)
    );
  }

  function isCanvasEditorHost() {
    return /(^|\.)(docs\.google\.com|figma\.com|canva\.com|miro\.com|excalidraw\.com)$/i.test(
      window.location.hostname
    );
  }

  function isStandardSheetsUiInput(el) {
    if (!el || !isEditable(el)) return false;
    if (el.id === "t-name-box" || el.closest?.("#t-name-box, #t-formula-bar-input, .modal-dialog, [role='dialog']")) {
      return true;
    }
    // Visible regular input/textarea (e.g., rename sheet, search bar, filter input)
    if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
      const r = el.getBoundingClientRect();
      return r.width >= 20 && r.height >= 12 && r.left >= -50 && r.top >= -50;
    }
    return false;
  }

  function isCanvasOrSheetsCell(ae, clickedTarget) {
    const sheets = isGoogleSheetsPage();
    if (sheets) {
      // If user explicitly focused the name box, formula bar, or a dialog input, treat as normal editable
      if (isStandardSheetsUiInput(ae)) return { canvas: false, sheetsCell: false };
      if (
        clickedTarget?.tagName === "CANVAS" ||
        clickedTarget?.closest?.(".grid-container, #waffle-grid-container, .grid-table-container") ||
        ae?.tagName === "CANVAS" ||
        ae?.classList?.contains("docs-texteventtarget-iframe") ||
        ae?.classList?.contains("cell-input") ||
        ae?.closest?.("#waffle-rich-text-editor, .cell-input, .grid-container") ||
        !isEditable(ae)
      ) {
        return { canvas: true, sheetsCell: true };
      }
    }
    if (clickedTarget?.tagName === "CANVAS" || ae?.tagName === "CANVAS") {
      return { canvas: true, sheetsCell: false };
    }
    if (
      isCanvasEditorHost() &&
      (ae?.classList?.contains("docs-texteventtarget-iframe") ||
        (!isEditable(ae) && (ae?.tagName === "IFRAME" || ae === document.body)))
    ) {
      return { canvas: true, sheetsCell: sheets };
    }
    return { canvas: false, sheetsCell: false };
  }

  function editSnapshot(clickedTarget = null) {
    const ae = deepActiveElement();
    const { canvas, sheetsCell } = isCanvasOrSheetsCell(ae, clickedTarget);
    if (canvas) {
      return {
        editable: false,
        iframe: ae?.tagName === "IFRAME" || ae?.tagName === "FRAME",
        canvas: true,
        sheetsCell,
        sig: null,
        tag: ae?.tagName?.toLowerCase() || "canvas",
      };
    }
    if (!ae || ae === document.body || ae === document.documentElement) {
      return { editable: false, iframe: false, canvas: false, sheetsCell: false, sig: null };
    }
    if (ae.tagName === "IFRAME" || ae.tagName === "FRAME") {
      // Docs/Sheets/embedded editors: focus is inside a frame we can't see — trust CDP
      return { editable: false, iframe: true, canvas: false, sheetsCell: false, sig: null };
    }
    if (!isEditable(ae)) {
      return {
        editable: false,
        iframe: false,
        canvas: false,
        sheetsCell: false,
        sig: null,
        tag: ae.tagName.toLowerCase(),
      };
    }
    const v = "value" in ae && !ae.isContentEditable ? String(ae.value || "") : String(ae.textContent || "");
    return {
      editable: true,
      iframe: false,
      canvas: false,
      sheetsCell: false,
      sig: `${v.length}:${v.slice(-40)}`,
      ref: getRef(ae),
    };
  }

  function prepareTyping({ ref, selector, query, point } = {}) {
    let target = null;
    if (ref || selector || query) target = resolveTargetElement({ ref, selector, query });
    if (!target && Array.isArray(point)) {
      const [px, py] = clampCoord(point[0], point[1]);
      target = document.elementFromPoint(px, py);
    }
    const ae = deepActiveElement();
    const canvasInfo = isCanvasOrSheetsCell(ae, target);
    // On Canvas/Sheets grid cells, do NOT steal focus away to some unrelated editable element
    if (canvasInfo.canvas) {
      return editSnapshot(target);
    }
    const wanted = findEditableNear(target);
    const aeOk = isEditable(ae) && (!wanted || ae === wanted || wanted.contains(ae) || ae.contains(wanted));
    if (!aeOk && wanted) {
      try {
        wanted.focus({ preventScroll: true });
      } catch {
        // ignore
      }
      if (wanted.isContentEditable) {
        const sel = window.getSelection();
        if (sel && !wanted.contains(sel.anchorNode)) {
          const range = document.createRange();
          range.selectNodeContents(wanted);
          range.collapse(false);
          sel.removeAllRanges();
          sel.addRange(range);
        }
      }
    }
    return editSnapshot(target);
  }

  // Insert at caret the way a real user edit does (fires beforeinput/input that React/Lexical/ProseMirror honor)
  function insertAtCaret(el, text, replaceAll = false) {
    try {
      el.focus({ preventScroll: true });
      if (replaceAll) {
        if (el.isContentEditable) {
          const range = document.createRange();
          range.selectNodeContents(el);
          const sel = window.getSelection();
          sel.removeAllRanges();
          sel.addRange(range);
        } else if (typeof el.select === "function") {
          el.select();
        }
      }
      if (replaceAll && text === "") return document.execCommand("delete", false);
      return document.execCommand("insertText", false, text);
    } catch {
      return false;
    }
  }

  async function fillSingleField(el, value) {
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    const rect = el.getBoundingClientRect();
    const [cx, cy] = clampCoord(rect.left + rect.width / 2, rect.top + rect.height / 2);

    if (window.__agyOverlay) {
      window.__agyOverlay.animateClick(cx, cy, {
        rect: serializeRect(rect),
        label: `Fill ${getLabel(el) || el.tagName.toLowerCase()}`,
      });
    }

    el.focus();

    if (el.tagName === "INPUT") {
      const type = (el.getAttribute("type") || "text").toLowerCase();
      if (type === "checkbox" || type === "radio") {
        const desired = Boolean(value);
        if (el.checked !== desired) {
          el.click();
          if (el.checked !== desired) {
            el.checked = desired;
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
          }
        }
        return { ok: true, checked: el.checked };
      }

      const strVal = String(value ?? "");
      el.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "a" }));
      setNativeValue(el, strVal);
      el.dispatchEvent(
        new InputEvent("input", { bubbles: true, cancelable: true, data: strVal, inputType: "insertText" })
      );
      el.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, cancelable: true, key: "a" }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true, value: el.value };
    }

    if (el.tagName === "TEXTAREA") {
      const strVal = String(value ?? "");
      el.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "a" }));
      setNativeValue(el, strVal);
      el.dispatchEvent(
        new InputEvent("input", { bubbles: true, cancelable: true, data: strVal, inputType: "insertText" })
      );
      el.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, cancelable: true, key: "a" }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true, value: el.value };
    }

    if (el.tagName === "SELECT") {
      const strVal = String(value ?? "");
      let matched = Array.from(el.options).find((o) => o.value === strVal);
      if (!matched) {
        const lower = strVal.toLowerCase();
        matched = Array.from(el.options).find(
          (o) => o.text.trim().toLowerCase() === lower || o.value.toLowerCase() === lower
        );
      }
      if (!matched) {
        return { error: `No option matching "${strVal}" in select.` };
      }
      setNativeValue(el, matched.value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true, value: el.value };
    }

    if (el.isContentEditable) {
      const strVal = String(value ?? "");
      // execCommand keeps rich editors' internal state in sync (textContent= breaks them)
      if (!insertAtCaret(el, strVal, true) || (strVal && !String(el.textContent || "").includes(strVal.slice(0, 20)))) {
        el.textContent = strVal;
        el.dispatchEvent(
          new InputEvent("input", { bubbles: true, cancelable: true, data: strVal, inputType: "insertText" })
        );
      }
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true, value: el.textContent };
    }

    return { error: `Element <${el.tagName.toLowerCase()}> is not a fillable form field.` };
  }

  async function formInput({ fields = [], submit = false } = {}) {
    const results = [];
    let lastEl = null;

    for (const item of fields) {
      const el = resolveTargetElement({
        ref: item.ref,
        selector: item.selector,
        query: item.query,
      });
      if (!el) {
        results.push({
          ref: item.ref || item.selector || item.query,
          ok: false,
          error: "Target field not found or detached.",
        });
        continue;
      }
      lastEl = el;
      const res = await fillSingleField(el, item.value);
      results.push({ ref: getRef(el), ...res });
    }

    if (submit && lastEl) {
      const form = lastEl.closest("form");
      if (form && typeof form.requestSubmit === "function") {
        form.requestSubmit();
      } else {
        lastEl.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true })
        );
        lastEl.dispatchEvent(
          new KeyboardEvent("keyup", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true })
        );
      }
    }

    return { ok: results.every((r) => r.ok !== false), results };
  }

  // Scrolls whatever a mouse wheel at (x, y) would scroll: the innermost box that can still move, else the page.
  function scrollAtPoint(x, y, dx, dy) {
    let doc = document;
    let el = doc.elementFromPoint(x, y);
    for (let i = 0; el && i < 20; i++) {
      let inner = null;
      if (el.tagName === "IFRAME") {
        try {
          inner = el.contentDocument;
        } catch {
          // cross-origin
        }
        if (!inner) break;
        const r = el.getBoundingClientRect();
        x -= r.left;
        y -= r.top;
        doc = inner;
      } else {
        inner = el.shadowRoot;
      }
      const next = inner?.elementFromPoint(x, y);
      if (!next || next === el) break;
      el = next;
    }
    const tryScroll = (box) => {
      const before = [box.scrollLeft, box.scrollTop];
      box.scrollBy({ left: dx, top: dy, behavior: "instant" });
      return box.scrollLeft !== before[0] || box.scrollTop !== before[1];
    };
    for (let i = 0; i < 300; i++) {
      while (el && el !== doc.body && el !== doc.documentElement) {
        const style = doc.defaultView.getComputedStyle(el);
        const canScroll = dy
          ? el.scrollHeight > el.clientHeight && /auto|scroll|overlay/.test(style.overflowY)
          : el.scrollWidth > el.clientWidth && /auto|scroll|overlay/.test(style.overflowX);
        if (canScroll && tryScroll(el)) return true;
        el = el.parentElement || el.getRootNode()?.host || null;
      }
      if (doc.scrollingElement && tryScroll(doc.scrollingElement)) return true;
      if (doc.body && doc.body !== doc.scrollingElement && tryScroll(doc.body)) return true;
      if (doc === document) return false;
      el = doc.defaultView.frameElement;
      doc = el.ownerDocument;
    }
    return false;
  }

  async function domFallbackAction(msg) {
    const { action, ref, selector, query, coordinate, text, scrollDirection, scrollAmount = 5 } = msg;

    if (action === "scroll") {
      const px = (Number(scrollAmount) || 5) * 120;
      const dx = scrollDirection === "left" ? -px : scrollDirection === "right" ? px : 0;
      const dy = scrollDirection === "up" ? -px : scrollDirection === "down" ? px : 0;
      const px0 = coordinate?.[0] ?? Math.round(window.innerWidth / 2);
      const py0 = coordinate?.[1] ?? Math.round(window.innerHeight / 2);
      const moved = scrollAtPoint(px0, py0, dx, dy);
      return { ok: true, moved, scrollX: Math.round(window.scrollX), scrollY: Math.round(window.scrollY) };
    }

    if (action === "scroll_to" && (ref || selector || query)) {
      const el = resolveTargetElement({ ref, selector, query });
      if (!el) return { error: `Element "${ref || selector || query}" not found.` };
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      return { ok: true, ref: getRef(el) };
    }

    let target = ref || selector || query ? resolveTargetElement({ ref, selector, query }) : null;
    let x = coordinate?.[0];
    let y = coordinate?.[1];

    if (target) {
      target.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      const rect = target.getBoundingClientRect();
      [x, y] = clampCoord(rect.left + rect.width / 2, rect.top + rect.height / 2);
    } else if (typeof x === "number" && typeof y === "number") {
      [x, y] = clampCoord(x, y);
      target = document.elementFromPoint(x, y);
    }

    if (action === "type") {
      if (target) prepareTyping({ point: [x, y], ref: getRef(target) });
      const active = findEditableNear(target) || deepActiveElement();
      if (active && isEditable(active)) {
        // Append at caret like real typing; fall back to value-set if the page blocks execCommand
        const before = editSnapshot().sig;
        insertAtCaret(active, text || "");
        if (editSnapshot().sig !== before || !text) return { ok: true, mode: "execCommand" };
        return await fillSingleField(active, text || "");
      }
      return { error: "No editable focused element for fallback type. Click the input first or use form_input." };
    }

    if (action === "key") {
      const active = document.activeElement || document.body;
      active.dispatchEvent(
        new KeyboardEvent("keydown", { key: text || "Enter", bubbles: true, cancelable: true })
      );
      active.dispatchEvent(
        new KeyboardEvent("keyup", { key: text || "Enter", bubbles: true, cancelable: true })
      );
      return { ok: true };
    }

    if (!target) {
      return { error: "Target element not found for fallback DOM action." };
    }

    if (action === "hover") {
      target.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, clientX: x, clientY: y }));
      target.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false, clientX: x, clientY: y }));
      target.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: x, clientY: y }));
      return { ok: true };
    }

    if (action === "left_click" || action === "double_click" || action === "right_click") {
      const button = action === "right_click" ? 2 : 0;
      target.dispatchEvent(
        new MouseEvent("mousedown", { bubbles: true, cancelable: true, clientX: x, clientY: y, button })
      );
      target.dispatchEvent(
        new MouseEvent("mouseup", { bubbles: true, cancelable: true, clientX: x, clientY: y, button })
      );
      if (action === "right_click") {
        target.dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: x,
            clientY: y,
            button: 2,
          })
        );
      } else {
        target.click();
        if (action === "double_click") {
          target.dispatchEvent(
            new MouseEvent("dblclick", { bubbles: true, cancelable: true, clientX: x, clientY: y })
          );
        }
      }
      return { ok: true };
    }

    return { error: `Unsupported fallback action: ${action}` };
  }

  // O(1) passive DOM mutation counter — replaces O(N) full-page body.textContent serialization
  // inside getPageState() before/after every click!
  let domMutationSeq = 0;
  try {
    const mutRoot = document.documentElement || document.body;
    if (mutRoot) {
      const pageStateObserver = new MutationObserver(() => {
        domMutationSeq = (domMutationSeq + 1) >>> 0;
      });
      pageStateObserver.observe(mutRoot, {
        childList: true,
        subtree: true,
        attributes: true,
        characterData: true,
      });
    }
  } catch {
    // ignore
  }

  function getPageState() {
    const dialogs = [];
    const dialogEls = document.querySelectorAll(
      'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]'
    );
    for (const el of dialogEls) {
      if (dialogs.length >= 3) break;
      if (el.closest("#__agy_chrome_overlay_host__") || !getVisibleRect(el, true)) continue;
      dialogs.push({
        ref: getRef(el),
        text: cleanText(getLabel(el) || el.innerText || "", 160),
      });
    }

    let focused = null;
    const ae = document.activeElement;
    if (ae && ae !== document.body && ae !== document.documentElement) {
      focused = {
        ref: getRef(ae),
        role: getRole(ae),
        label: cleanText(getLabel(ae) || "", 80),
      };
    }

    const sig = `${domMutationSeq}:${document.title.length}:${document.body?.childElementCount || 0}`;

    return { url: window.location.href, title: document.title, sig, dialogs, focused };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== "object") return false;

    if (msg.type === "AGY_PING") {
      sendResponse({ ok: true, readyState: document.readyState, url: window.location.href });
      return false;
    }

    if (msg.type === "DOM_STAMP_NAV") {
      window.__agyNavToken = msg.token || String(Date.now());
      sendResponse({ ok: true, token: window.__agyNavToken, url: window.location.href });
      return false;
    }

    if (msg.type === "DOM_READY_STATE") {
      sendResponse({
        ok: true,
        readyState: document.readyState,
        url: window.location.href,
        title: document.title,
        hidden: Boolean(document.hidden),
        navToken: window.__agyNavToken || null,
      });
      return false;
    }

    if (msg.type === "DOM_MARK_UPLOAD_TARGET") {
      const el = resolveRefElement(msg.ref);
      if (!el) {
        sendResponse({ ok: false, error: `Reference "${msg.ref}" not found or detached.` });
        return false;
      }
      let target = el;
      if (!(el.tagName === "INPUT" && (el.getAttribute("type") || "").toLowerCase() === "file")) {
        const inner =
          el.querySelector?.('input[type="file"]') ||
          el.shadowRoot?.querySelector?.('input[type="file"]') ||
          el.closest?.("label")?.querySelector?.('input[type="file"]');
        if (inner) target = inner;
      }
      const token = String(msg.token || Date.now());
      target.setAttribute("data-agy-upload-target", token);
      sendResponse({ ok: true, token, tag: target.tagName.toLowerCase() });
      return false;
    }

    if (msg.type === "DOM_READ_PAGE") {
      if (msg.settle) {
        readPageWithSettle(msg).then(sendResponse);
        return true;
      }
      sendResponse(readPage(msg));
      return false;
    }

    if (msg.type === "DOM_FIND") {
      if (msg.settle) {
        (async () => {
          if (document.readyState === "loading") {
            await waitForSettle(msg.settleMs ?? 110);
          }
          let found = findElements(msg);
          if (!found.matches?.length) {
            await waitForSettle(Math.min(Number(msg.settleMs) || 100, 120));
            found = findElements(msg);
          }
          sendResponse(found);
        })();
        return true;
      }
      sendResponse(findElements(msg));
      return false;
    }

    if (msg.type === "DOM_GET_PAGE_TEXT") {
      sendResponse(getPageText(msg));
      return false;
    }

    if (msg.type === "DOM_RESOLVE_REF") {
      resolveRefCoords(msg).then(sendResponse);
      return true;
    }

    if (msg.type === "DOM_FIND_IFRAME_RECT") {
      sendResponse(findIframeRect(msg));
      return false;
    }

    if (msg.type === "DOM_SELECTED_TEXT") {
      sendResponse({ ok: true, text: getSelectedText() });
      return false;
    }

    if (msg.type === "DOM_ACTIVE_TARGET") {
      sendResponse(getActiveTarget());
      return false;
    }

    if (msg.type === "DOM_PREP_TYPE") {
      sendResponse(prepareTyping(msg));
      return false;
    }

    if (msg.type === "DOM_EDIT_SNAPSHOT") {
      sendResponse(editSnapshot());
      return false;
    }

    if (msg.type === "DOM_WAIT_FOR") {
      waitForTarget(msg).then(sendResponse);
      return true;
    }

    if (msg.type === "DOM_FORM_INPUT") {
      formInput(msg).then(sendResponse);
      return true;
    }

    if (msg.type === "DOM_FALLBACK_ACTION") {
      domFallbackAction(msg).then(sendResponse);
      return true;
    }

    if (msg.type === "DOM_PAGE_STATE") {
      try {
        sendResponse(getPageState());
      } catch (e) {
        sendResponse({ url: window.location.href, title: document.title, error: String(e) });
      }
      return false;
    }

    if (msg.type === "DOM_GET_VIEWPORT") {
      sendResponse({
        width: window.innerWidth,
        height: window.innerHeight,
        hidden: document.visibilityState === "hidden",
        devicePixelRatio: window.devicePixelRatio || 1,
        url: window.location.href,
        title: document.title,
      });
      return false;
    }

    return false;
  });

  // Notify background immediately on DOMContentLoaded / document_end (top frame only)
  // so waitForLoad never has to block on slow ads/trackers waiting for full window.onload.
  function notifyDomReady() {
    if (window !== window.top) return;
    try {
      chrome.runtime
        .sendMessage({
          type: "AGY_DOM_READY",
          url: window.location.href,
          readyState: document.readyState,
        })
        .catch(() => {});
    } catch {
      // ignore
    }
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", notifyDomReady, { once: true });
  } else {
    notifyDomReady();
  }
})();
