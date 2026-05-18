(() => {
  'use strict';

  // Don't double-inject (e.g., on extension reload).
  if (window.__btInjected) return;
  window.__btInjected = true;

  // ============================================================
  // Constants
  // ============================================================
  const PREFIX = '[block-tracker]';
  const BLOCK_SELECTOR =
    'p, li, blockquote, h1, h2, h3, h4, h5, h6, pre, code, dd, dt, td, th, figcaption';
  const EXCLUDE_SELECTOR =
    'nav, footer, header, aside, [role="navigation"], [role="banner"]';
  const MIN_CHARS = 30;
  const TICK_MS = 100;
  const FAST_SCROLL_PX = 2000;
  const FAST_SCROLL_WIN_MS = 500;
  const SKIMMED_VISIT_MS = 1000;
  const SKIMMED_DWELL_MS = 2000;
  const URL_POLL_MS = 1000;
  const STORAGE_PREFIX = 'bt:';

  const log = (...args) => console.log(PREFIX, ...args);

  // ============================================================
  // Session state (in-memory)
  // ============================================================
  const session = {
    active: false,
    startedAt: null,
    vizOn: true,
    blocks: new Map(),          // id -> block record
    observer: null,
    tickInterval: null,
    urlPollInterval: null,
    currentUrlKey: null,
    scrollSamples: [],          // [{ts, delta}] within FAST_SCROLL_WIN_MS
    lastScrollY: 0,
    fastScrolling: false,
    writeTimer: null,
    handlers: {},
    relativizedEls: [],         // [{el, prevPosition}]
    flashTimers: new Map(),
  };

  // ============================================================
  // Utilities
  // ============================================================
  function getUrlKey(url = location.href) {
    try {
      const u = new URL(url);
      return u.origin + u.pathname;
    } catch (e) {
      return url;
    }
  }

  function getOwnText(el) {
    // Clone to safely strip interactive chrome and our own badges
    // before computing text content / word count.
    const clone = el.cloneNode(true);
    clone
      .querySelectorAll('button, a, input, textarea, select, .bt-badge')
      .forEach((n) => n.remove());
    return (clone.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function getWordCount(text) {
    const t = text.trim();
    if (!t) return 0;
    return t.split(/\s+/).length;
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.offsetHeight <= 0) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    return true;
  }

  function isExcluded(el) {
    return !!el.closest(EXCLUDE_SELECTOR);
  }

  // Deterministic position-based ID: e.g. "DIV:0/ARTICLE:0/P:5"
  // Stable across reloads as long as the DOM structure is unchanged.
  function getBlockId(el) {
    const parts = [];
    let cur = el;
    while (cur && cur.parentElement && cur !== document.documentElement) {
      const tag = cur.tagName;
      const parent = cur.parentElement;
      let idx = 0;
      for (const sib of parent.children) {
        if (sib === cur) break;
        if (sib.tagName === tag) idx++;
      }
      parts.unshift(`${tag}:${idx}`);
      cur = parent;
    }
    return parts.join('/');
  }

  function computeThreshold(el, wordCount) {
    if (el.matches('pre, code')) return 5;
    return Math.max(3, (wordCount / 250) * 60);
  }

  function preview(text, n = 60) {
    if (text.length <= n) return text;
    return text.slice(0, n - 1) + '…';
  }

  function fmtHHMMSS(ts) {
    const d = new Date(ts);
    return d.toTimeString().slice(0, 8);
  }

  // ============================================================
  // Block discovery
  // ============================================================
  function scanBlocks() {
    const candidates = document.querySelectorAll(BLOCK_SELECTOR);
    const found = [];
    for (const el of candidates) {
      if (el.classList && el.classList.contains('bt-badge')) continue;
      if (isExcluded(el)) continue;
      if (!isVisible(el)) continue;
      const text = getOwnText(el);
      if (text.length < MIN_CHARS) continue;
      const id = getBlockId(el);
      const wordCount = getWordCount(text);
      const threshold = computeThreshold(el, wordCount);
      found.push({
        id,
        el,
        text,
        wordCount,
        threshold,
        tag: el.tagName.toLowerCase(),
      });
    }
    return found;
  }

  function buildBlockRecord(found, restored) {
    const rec = {
      id: found.id,
      el: found.el,
      tag: found.tag,
      wordCount: found.wordCount,
      threshold: found.threshold,
      preview: preview(found.text),
      state: 'unread',
      accumulatedDwell: 0,
      currentVisitDwell: 0,
      currentVisitEnterTs: 0,
      inViewport: false,
      _badge: null,
    };
    if (restored && typeof restored === 'object') {
      if (typeof restored.state === 'string') rec.state = restored.state;
      if (typeof restored.accumulatedDwell === 'number') {
        rec.accumulatedDwell = restored.accumulatedDwell;
      }
    }
    return rec;
  }

  // ============================================================
  // Visualization
  // ============================================================
  function applyVizClasses(b) {
    const el = b.el;
    el.classList.add('bt-tracked');
    for (const s of ['unread', 'reading', 'read', 'skimmed']) {
      el.classList.toggle(`bt-state-${s}`, b.state === s);
    }
    if (!el.dataset.btId) el.dataset.btId = b.id;

    // Ensure a positioning context so the badge anchors to this block.
    const cs = getComputedStyle(el);
    if (cs.position === 'static' && !el.dataset.btRelApplied) {
      const prev = el.style.position;
      el.style.position = 'relative';
      el.dataset.btRelApplied = '1';
      session.relativizedEls.push({ el, prevPosition: prev });
    }

    // Inject or reuse a badge span.
    let badge = b._badge;
    if (!badge || !badge.isConnected) {
      badge = el.querySelector(':scope > .bt-badge');
      if (!badge) {
        badge = document.createElement('span');
        badge.className = 'bt-badge';
        badge.setAttribute('aria-hidden', 'true');
        badge.dataset.btBadge = '1';
        el.appendChild(badge);
      }
      b._badge = badge;
    }
    renderBadge(b);
  }

  function renderBadge(b) {
    if (!b._badge) return;
    const dwell = b.accumulatedDwell.toFixed(1);
    const thr = b.threshold.toFixed(1);
    const text = `${b.state} · ${dwell}/${thr} · ${b.wordCount}w`;
    if (b._badge.textContent !== text) b._badge.textContent = text;
  }

  function refreshStateClass(b) {
    const el = b.el;
    for (const s of ['unread', 'reading', 'read', 'skimmed']) {
      el.classList.toggle(`bt-state-${s}`, b.state === s);
    }
  }

  function removeVizFromElement(el) {
    el.classList.remove(
      'bt-tracked',
      'bt-state-unread',
      'bt-state-reading',
      'bt-state-read',
      'bt-state-skimmed',
      'bt-flash'
    );
    delete el.dataset.btId;
    const badge = el.querySelector(':scope > .bt-badge');
    if (badge) badge.remove();
  }

  function clearAllViz() {
    for (const b of session.blocks.values()) {
      removeVizFromElement(b.el);
    }
    for (const { el, prevPosition } of session.relativizedEls) {
      if (!el || !el.isConnected) continue;
      if (prevPosition) el.style.position = prevPosition;
      else el.style.removeProperty('position');
      delete el.dataset.btRelApplied;
    }
    session.relativizedEls = [];
  }

  function toggleViz() {
    if (!session.active) return;
    session.vizOn = !session.vizOn;
    document.documentElement.classList.toggle('bt-viz-off', !session.vizOn);
    log('visualization toggled', session.vizOn ? 'ON' : 'OFF');
    scheduleWrite();
  }

  // ============================================================
  // State transitions
  // ============================================================
  function transition(b, to, reason) {
    if (b.state === to) return;
    const from = b.state;
    b.state = to;
    log(
      `state transition id=${b.id} ${from} → ${to} (${reason})`
    );
    refreshStateClass(b);
    renderBadge(b);
    scheduleWrite();
  }

  function onIntersect(entries) {
    for (const entry of entries) {
      const id = entry.target.dataset.btId;
      if (!id) continue;
      const b = session.blocks.get(id);
      if (!b) continue;

      const nowIn = entry.intersectionRatio >= 0.5;

      if (nowIn && !b.inViewport) {
        // Enter
        b.inViewport = true;
        b.currentVisitEnterTs = Date.now();
        b.currentVisitDwell = 0;
        if (b.state === 'unread' || b.state === 'skimmed') {
          transition(b, 'reading', 'entered viewport');
        }
        // `read` is terminal: re-entering a green block does NOT
        // bounce it back to reading. The user found that
        // confusing — once read, stay read.
      } else if (!nowIn && b.inViewport) {
        // Exit
        b.inViewport = false;
        const visitMs = Date.now() - b.currentVisitEnterTs;
        const dwellMs = b.accumulatedDwell * 1000;

        if (b.state === 'reading') {
          if (dwellMs < SKIMMED_DWELL_MS && visitMs < SKIMMED_VISIT_MS) {
            transition(
              b,
              'skimmed',
              `fast scroll (visit=${visitMs}ms, dwell=${Math.round(dwellMs)}ms)`
            );
          } else if (dwellMs >= SKIMMED_DWELL_MS) {
            transition(
              b,
              'unread',
              `partial read (dwell=${Math.round(dwellMs)}ms) — uncommitted`
            );
          } else {
            // Total dwell <2s but visit ≥1s — treat as uncommitted unread.
            transition(
              b,
              'unread',
              `incomplete (visit=${visitMs}ms, dwell=${Math.round(dwellMs)}ms)`
            );
          }
        }
        // `read` blocks exiting the viewport: no transition.
      }
    }
  }

  // ============================================================
  // Tick: dwell accumulation, fast-scroll detection, badge refresh
  // ============================================================
  function tick() {
    const now = Date.now();
    session.scrollSamples = session.scrollSamples.filter(
      (s) => now - s.ts < FAST_SCROLL_WIN_MS
    );
    const totalScroll = session.scrollSamples.reduce((s, x) => s + x.delta, 0);
    session.fastScrolling = totalScroll > FAST_SCROLL_PX;

    const tabVisible = document.visibilityState === 'visible';
    const canDwell = tabVisible && !session.fastScrolling;

    if (canDwell) {
      const inc = TICK_MS / 1000;
      for (const b of session.blocks.values()) {
        // Don't keep accumulating dwell on already-read blocks; their
        // badge value freezes at the dwell when they crossed threshold.
        if (b.inViewport && b.state !== 'read') {
          b.accumulatedDwell += inc;
          b.currentVisitDwell += inc;
          if (b.state === 'reading' && b.accumulatedDwell >= b.threshold) {
            transition(
              b,
              'read',
              `dwell threshold reached (${b.accumulatedDwell.toFixed(
                2
              )}s/${b.threshold.toFixed(2)}s)`
            );
          }
        }
      }
    }

    if (session.vizOn) {
      for (const b of session.blocks.values()) renderBadge(b);
    }
  }

  // ============================================================
  // Scroll listener (fast-scroll detection)
  // ============================================================
  function onScroll() {
    const y = window.scrollY || window.pageYOffset || 0;
    const delta = Math.abs(y - session.lastScrollY);
    session.lastScrollY = y;
    session.scrollSamples.push({ ts: Date.now(), delta });
  }

  // ============================================================
  // SPA navigation polling (always-on after boot)
  // ============================================================
  function pollUrl() {
    const k = getUrlKey();
    if (k !== session.currentUrlKey) {
      log('SPA navigation detected', {
        from: session.currentUrlKey,
        to: k,
      });
      const wasActive = session.active;
      if (wasActive) suspendSessionForNavigation();
      session.currentUrlKey = k;
      // Give the new page a moment to render.
      setTimeout(() => {
        if (wasActive) {
          startSession();
        } else {
          loadState((stored) => {
            if (stored && stored.active) startSession();
          });
        }
      }, 300);
    }
  }

  function startUrlPolling() {
    if (session.urlPollInterval) return;
    session.urlPollInterval = setInterval(pollUrl, URL_POLL_MS);
  }

  // ============================================================
  // Storage
  // ============================================================
  function persistState({ active } = {}) {
    const k = STORAGE_PREFIX + getUrlKey();
    const data = {
      active: typeof active === 'boolean' ? active : session.active,
      startedAt: session.startedAt,
      vizOn: session.vizOn,
      blocks: Array.from(session.blocks.values()).map((b) => ({
        id: b.id,
        tag: b.tag,
        wordCount: b.wordCount,
        threshold: b.threshold,
        state: b.state,
        accumulatedDwell: b.accumulatedDwell,
        preview: b.preview,
      })),
    };
    try {
      chrome.storage.local.set({ [k]: data }, () => {
        if (chrome.runtime.lastError) {
          log('storage write FAILED', chrome.runtime.lastError.message);
          return;
        }
        log(
          'storage write',
          k,
          `(${data.blocks.length} blocks, active=${data.active})`
        );
      });
    } catch (e) {
      log('storage write threw', e);
    }
  }

  function scheduleWrite() {
    if (session.writeTimer) return;
    session.writeTimer = setTimeout(() => {
      session.writeTimer = null;
      if (session.active) persistState();
    }, 2000);
  }

  function loadState(cb) {
    const k = STORAGE_PREFIX + getUrlKey();
    try {
      chrome.storage.local.get([k], (res) => {
        if (chrome.runtime.lastError) {
          log('storage read FAILED', chrome.runtime.lastError.message);
          cb(null);
          return;
        }
        cb(res[k] || null);
      });
    } catch (e) {
      log('storage read threw', e);
      cb(null);
    }
  }

  function clearStoredData() {
    const k = STORAGE_PREFIX + getUrlKey();
    chrome.storage.local.remove(k, () => {
      log('cleared storage for', k);
    });
  }

  // ============================================================
  // Session lifecycle
  // ============================================================
  function startSession() {
    if (session.active) return;
    loadState((stored) => {
      const restoredMap = new Map();
      if (stored && Array.isArray(stored.blocks)) {
        for (const b of stored.blocks) restoredMap.set(b.id, b);
      }

      session.active = true;
      session.startedAt = (stored && stored.startedAt) || Date.now();
      session.currentUrlKey = getUrlKey();
      session.vizOn =
        stored && typeof stored.vizOn === 'boolean' ? stored.vizOn : true;
      document.documentElement.classList.toggle(
        'bt-viz-off',
        !session.vizOn
      );

      const found = scanBlocks();
      let restoredCount = 0;
      let newCount = 0;
      for (const f of found) {
        const r = restoredMap.get(f.id);
        if (r) restoredCount++;
        else newCount++;
        const rec = buildBlockRecord(f, r);
        session.blocks.set(rec.id, rec);
      }

      // Graceful "fresh start" log when DOM diverges a lot from storage.
      if (
        stored &&
        Array.isArray(stored.blocks) &&
        stored.blocks.length > 5
      ) {
        const overlap = restoredCount / stored.blocks.length;
        if (overlap < 0.1) {
          log('DOM diverged from storage; effectively a fresh start', {
            overlap: overlap.toFixed(2),
          });
        }
      }

      log('session start', {
        url: location.href,
        urlKey: session.currentUrlKey,
        blocks: found.length,
        restored: restoredCount,
        new: newCount,
        vizOn: session.vizOn,
      });

      // Apply viz & log per-block discovery
      for (const b of session.blocks.values()) {
        applyVizClasses(b);
        log('block discovered', {
          id: b.id,
          tag: b.tag,
          wordCount: b.wordCount,
        });
      }

      // IntersectionObserver
      session.observer = new IntersectionObserver(onIntersect, {
        threshold: [0, 0.25, 0.5, 0.75, 1],
      });
      for (const b of session.blocks.values()) {
        session.observer.observe(b.el);
      }

      // Scroll listener
      session.lastScrollY = window.scrollY || window.pageYOffset || 0;
      session.handlers.scroll = onScroll;
      window.addEventListener('scroll', session.handlers.scroll, {
        passive: true,
      });

      // Tab visibility (logged only; tick checks it directly)
      session.handlers.visibility = () => {
        log('visibility change', document.visibilityState);
      };
      document.addEventListener(
        'visibilitychange',
        session.handlers.visibility
      );

      // Alt+Shift+R toggles visualization.
      session.handlers.keydown = (e) => {
        if (
          e.altKey &&
          e.shiftKey &&
          !e.ctrlKey &&
          !e.metaKey &&
          (e.code === 'KeyR' || e.key === 'R' || e.key === 'r')
        ) {
          e.preventDefault();
          e.stopPropagation();
          toggleViz();
        }
      };
      document.addEventListener(
        'keydown',
        session.handlers.keydown,
        true
      );

      // Tick loop
      session.tickInterval = setInterval(tick, TICK_MS);

      persistState({ active: true });
    });
  }

  function teardownSession() {
    if (session.observer) {
      session.observer.disconnect();
      session.observer = null;
    }
    if (session.tickInterval) {
      clearInterval(session.tickInterval);
      session.tickInterval = null;
    }
    if (session.handlers.scroll) {
      window.removeEventListener('scroll', session.handlers.scroll);
    }
    if (session.handlers.visibility) {
      document.removeEventListener(
        'visibilitychange',
        session.handlers.visibility
      );
    }
    if (session.handlers.keydown) {
      document.removeEventListener(
        'keydown',
        session.handlers.keydown,
        true
      );
    }
    session.handlers = {};
    clearAllViz();
    document.documentElement.classList.remove('bt-viz-off');
    for (const t of session.flashTimers.values()) clearTimeout(t);
    session.flashTimers.clear();
    session.blocks.clear();
    session.scrollSamples = [];
    session.fastScrolling = false;
  }

  function endSession() {
    if (!session.active) return;
    log('session end', { url: location.href });
    persistState({ active: false });
    session.active = false;
    session.startedAt = null;
    teardownSession();
  }

  function suspendSessionForNavigation() {
    if (!session.active) return;
    log('suspending session for SPA navigation');
    persistState({ active: true }); // preserve "active" so we resume on revisit
    session.active = false;
    teardownSession();
  }

  function rescanBlocks() {
    if (!session.active) return;
    log('re-scanning blocks');

    const found = scanBlocks();
    const foundMap = new Map(found.map((f) => [f.id, f]));

    // Drop blocks no longer present.
    for (const id of Array.from(session.blocks.keys())) {
      if (!foundMap.has(id)) {
        const b = session.blocks.get(id);
        if (b.el && session.observer) session.observer.unobserve(b.el);
        if (b.el) removeVizFromElement(b.el);
        session.blocks.delete(id);
        log('block removed (rescan)', { id });
      }
    }

    // Add new blocks or refresh existing ones (the element may have been re-rendered).
    for (const f of found) {
      let b = session.blocks.get(f.id);
      if (!b) {
        b = buildBlockRecord(f, null);
        session.blocks.set(b.id, b);
        applyVizClasses(b);
        if (session.observer) session.observer.observe(b.el);
        log('block discovered (rescan)', {
          id: b.id,
          tag: b.tag,
          wordCount: b.wordCount,
        });
      } else {
        // Refresh metadata & re-link the DOM node (it may have been replaced).
        const elChanged = b.el !== f.el;
        if (elChanged && session.observer) {
          if (b.el && b.el.isConnected) session.observer.unobserve(b.el);
        }
        b.el = f.el;
        b.wordCount = f.wordCount;
        b.threshold = f.threshold;
        b.preview = preview(f.text);
        b._badge = null;
        applyVizClasses(b);
        if (session.observer) session.observer.observe(b.el);
      }
    }
    scheduleWrite();
  }

  function scrollToBlock(id) {
    const b = session.blocks.get(id);
    if (!b || !b.el || !b.el.isConnected) return;
    try {
      b.el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    } catch {
      b.el.scrollIntoView();
    }
    b.el.classList.add('bt-flash');
    if (session.flashTimers.has(id)) {
      clearTimeout(session.flashTimers.get(id));
    }
    session.flashTimers.set(
      id,
      setTimeout(() => {
        if (b.el) b.el.classList.remove('bt-flash');
        session.flashTimers.delete(id);
      }, 1100)
    );
  }

  // ============================================================
  // Popup messaging
  // ============================================================
  function getStateForPopup() {
    const counts = { unread: 0, reading: 0, read: 0, skimmed: 0 };
    let totalWords = 0;
    let wordsRead = 0;
    const blocks = [];
    let idx = 0;
    for (const b of session.blocks.values()) {
      counts[b.state] = (counts[b.state] || 0) + 1;
      totalWords += b.wordCount;
      if (b.state === 'read') wordsRead += b.wordCount;
      blocks.push({
        idx: ++idx,
        id: b.id,
        state: b.state,
        accumulatedDwell: b.accumulatedDwell,
        threshold: b.threshold,
        wordCount: b.wordCount,
        preview: b.preview,
        tag: b.tag,
      });
    }
    return {
      ok: true,
      active: session.active,
      startedAt: session.startedAt,
      startedAtFormatted: session.startedAt
        ? fmtHHMMSS(session.startedAt)
        : null,
      vizOn: session.vizOn,
      url: location.href,
      urlKey: getUrlKey(),
      totalBlocks: session.blocks.size,
      stateCounts: counts,
      totalWords,
      wordsRead,
      fastScrolling: session.fastScrolling,
      tabVisible: document.visibilityState === 'visible',
      blocks,
    };
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || !msg.type) {
      sendResponse({ ok: false, error: 'no type' });
      return;
    }
    try {
      switch (msg.type) {
        case 'GET_STATE':
          sendResponse(getStateForPopup());
          break;
        case 'START_SESSION':
          startSession();
          sendResponse({ ok: true });
          break;
        case 'END_SESSION':
          endSession();
          sendResponse({ ok: true });
          break;
        case 'RESCAN':
          rescanBlocks();
          sendResponse({ ok: true });
          break;
        case 'CLEAR_DATA':
          endSession();
          clearStoredData();
          sendResponse({ ok: true });
          break;
        case 'SCROLL_TO_BLOCK':
          scrollToBlock(msg.id);
          sendResponse({ ok: true });
          break;
        case 'TOGGLE_VIZ':
          toggleViz();
          sendResponse({ ok: true, vizOn: session.vizOn });
          break;
        default:
          sendResponse({ ok: false, error: 'unknown message type' });
      }
    } catch (e) {
      log('message handler error', e);
      sendResponse({ ok: false, error: String(e) });
    }
    return true; // keep the channel open for async responses
  });

  // ============================================================
  // Boot
  // ============================================================
  function boot() {
    session.currentUrlKey = getUrlKey();
    startUrlPolling();
    loadState((stored) => {
      if (stored && stored.active) {
        log('auto-resume session from storage', { url: location.href });
        startSession();
      } else {
        log('content script ready; waiting for user to start session', {
          url: location.href,
        });
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
