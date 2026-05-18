// =============================================================================
// YouTube Watched-Intervals Tracker — content script.
//
// Records which seconds of a YouTube video the user actually watches,
// persists them per video-id in chrome.storage.local, and on demand extracts
// the subset of the closed-captions / transcript that overlaps those
// intervals. Communicates with the popup via chrome.runtime messages.
// =============================================================================

(() => {
  'use strict';

  // ---------------------------------------------------------------------------
  // Constants
  // ---------------------------------------------------------------------------

  const LOG = '[watched-intervals]';
  const SAMPLE_MS = 250;             // currentTime poll cadence while playing
  const URL_POLL_MS = 500;           // SPA-nav belt-and-suspenders
  const SEEK_TOLERANCE_S = 0.5;      // currentTime jump vs wall-clock×rate → seek
  const MERGE_GAP_S = 0.5;           // intervals within this gap fuse
  const MIN_INTERVAL_LEN_S = 0.1;    // ignore intervals shorter than this
  const MAX_PLAYBACK_RATE = 2.0;     // above this, skim — don't record

  const log = (...a) => console.log(LOG, ...a);
  const warn = (...a) => console.warn(LOG, ...a);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---------------------------------------------------------------------------
  // Generic utilities
  // ---------------------------------------------------------------------------

  function videoIdFromUrl(href) {
    try {
      const u = new URL(href);
      return u.hostname === 'www.youtube.com' && u.pathname === '/watch'
        ? u.searchParams.get('v')
        : null;
    } catch { return null; }
  }

  // Iterative depth-first walk. visit(node) may return a non-undefined value
  // to short-circuit the walk and have it returned from `walk`.
  function walk(root, visit) {
    const stack = [root];
    while (stack.length) {
      const cur = stack.pop();
      if (!cur || typeof cur !== 'object') continue;
      const out = visit(cur);
      if (out !== undefined) return out;
      if (Array.isArray(cur)) { for (const v of cur) stack.push(v); continue; }
      for (const k in cur) stack.push(cur[k]);
    }
    return undefined;
  }

  // Extract a brace-balanced JSON object starting at `start`. Skips strings
  // and escapes so braces inside string values don't break the count.
  function extractBracedObject(s, start) {
    if (s[start] !== '{') return null;
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < s.length; i++) {
      const c = s[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
      } else if (c === '"') inStr = true;
      else if (c === '{') depth++;
      else if (c === '}' && --depth === 0) return s.substring(start, i + 1);
    }
    return null;
  }

  function getCookie(name) {
    const re = new RegExp('(?:^|; )' + name.replace(/[.$?*|{}()[\]\\\/+^]/g, '\\$&') + '=([^;]*)');
    const m = document.cookie.match(re);
    return m ? decodeURIComponent(m[1]) : null;
  }

  // ---------------------------------------------------------------------------
  // Interval math
  // ---------------------------------------------------------------------------

  function mergeIntervals(arr) {
    const sorted = arr
      .filter((iv) => iv && iv.end > iv.start)
      .map((iv) => ({ start: iv.start, end: iv.end }))
      .sort((a, b) => a.start - b.start);
    const out = [];
    for (const iv of sorted) {
      const last = out[out.length - 1];
      if (last && iv.start - last.end <= MERGE_GAP_S) {
        last.end = Math.max(last.end, iv.end);
      } else {
        out.push(iv);
      }
    }
    return out;
  }

  // O(n+m) sweep: include any cue whose [start, end) overlaps any interval.
  // Both inputs are time-sorted.
  function filterCuesByIntervals(cues, ivs) {
    if (!ivs.length || !cues.length) return [];
    const out = [];
    let j = 0;
    for (const cue of cues) {
      const s = cue.startMs / 1000;
      const e = s + cue.durMs / 1000;
      while (j < ivs.length && ivs[j].end <= s) j++;
      if (j < ivs.length && ivs[j].start < e) out.push(cue);
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // chrome.storage helpers
  // ---------------------------------------------------------------------------

  const storageKey = (id) => `watched:${id}`;

  async function loadIntervals(id) {
    if (!id) return [];
    try {
      const obj = await chrome.storage.local.get(storageKey(id));
      const val = obj[storageKey(id)];
      return Array.isArray(val) ? val : [];
    } catch (e) { warn('storage read failed', e); return []; }
  }

  async function saveIntervals(id, intervals) {
    if (!id) return;
    try {
      await chrome.storage.local.set({ [storageKey(id)]: intervals });
      log('storage write', id, intervals.length, 'intervals');
    } catch (e) { warn('storage write failed', e); }
  }

  async function dropStoredIntervals(id) {
    if (!id) return;
    try {
      await chrome.storage.local.remove(storageKey(id));
      log('storage cleared for', id);
    } catch (e) { warn('storage clear failed', e); }
  }

  // ---------------------------------------------------------------------------
  // Caption parsers — every wire format reduces to {startMs, durMs, text}.
  // ---------------------------------------------------------------------------

  function parseJson3(json) {
    if (!json || !Array.isArray(json.events)) return [];
    const cues = [];
    for (const ev of json.events) {
      if (typeof ev.tStartMs !== 'number') continue;
      const segs = Array.isArray(ev.segs) ? ev.segs : [];
      const text = segs.map((s) => (s && typeof s.utf8 === 'string' ? s.utf8 : '')).join('')
        .replace(/\s+/g, ' ').trim();
      if (text) {
        cues.push({
          startMs: ev.tStartMs,
          durMs: typeof ev.dDurationMs === 'number' ? ev.dDurationMs : 0,
          text,
        });
      }
    }
    return cues;
  }

  const XML_NAMED_ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" };

  function decodeXmlEntities(s) {
    return s
      .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(parseInt(n, 10)))
      .replace(/&#x([0-9a-fA-F]+);/g, (_, n) => String.fromCharCode(parseInt(n, 16)))
      .replace(/&(?:amp|lt|gt|quot|apos);/g, (m) => XML_NAMED_ENTITIES[m]);
  }

  function parseAttrs(s) {
    const out = {};
    for (const m of s.matchAll(/(\w+)="([^"]*)"/g)) out[m[1]] = m[2];
    return out;
  }

  function stripXmlText(inner) {
    return decodeXmlEntities(inner.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
  }

  // Legacy `<text start dur>` (srv1) first; if none, srv3's `<p t d>`.
  function parseXmlCaptions(xml) {
    const extract = (tag, startAttr, durAttr, scale) => {
      const re = new RegExp(`<${tag}\\b([^>]*)>([\\s\\S]*?)</${tag}>`, 'g');
      const cues = [];
      let m;
      while ((m = re.exec(xml)) !== null) {
        const a = parseAttrs(m[1]);
        if (a[startAttr] == null) continue;
        const text = stripXmlText(m[2]);
        if (!text) continue;
        cues.push({
          startMs: Math.round(parseFloat(a[startAttr]) * scale),
          durMs: a[durAttr] ? Math.round(parseFloat(a[durAttr]) * scale) : 0,
          text,
        });
      }
      return cues;
    };
    const legacy = extract('text', 'start', 'dur', 1000);
    return legacy.length ? legacy : extract('p', 't', 'd', 1);
  }

  // Sniff format by first non-whitespace character, then parse.
  function parseCaptionBody(body) {
    const trimmed = (body || '').trim();
    if (!trimmed) return [];
    if (trimmed[0] === '{') {
      try { return parseJson3(JSON.parse(trimmed)); } catch { return []; }
    }
    if (trimmed[0] === '<') {
      // Could be an HTML error page; bail out fast.
      if (/^<(?:!DOCTYPE|html\b)/i.test(trimmed)) return [];
      return parseXmlCaptions(trimmed);
    }
    return [];
  }

  function parseInnertubeTranscript(json) {
    const cues = [];
    walk(json, (node) => {
      if (!node.transcriptSegmentRenderer) return;
      const seg = node.transcriptSegmentRenderer;
      const startMs = parseInt(seg.startMs, 10);
      const endMs = parseInt(seg.endMs, 10);
      const runs = Array.isArray(seg.snippet?.runs) ? seg.snippet.runs : [];
      const text = (runs.map((r) => r?.text || '').join('') || seg.snippet?.simpleText || '')
        .replace(/\s+/g, ' ').trim();
      if (!isNaN(startMs) && text) {
        cues.push({
          startMs,
          durMs: !isNaN(endMs) && endMs > startMs ? endMs - startMs : 3000,
          text,
        });
      }
    });
    cues.sort((a, b) => a.startMs - b.startMs);
    return cues;
  }

  // ---------------------------------------------------------------------------
  // Watch-page extraction
  //
  // Three blobs live in the watch HTML:
  //   - ytInitialPlayerResponse  → caption track URLs
  //   - ytInitialData            → engagement-panel transcript params
  //   - ytcfg                    → INNERTUBE_API_KEY / CONTEXT / version
  //
  // We fetch the HTML once per video, parse all three, and cache the bundle.
  // ---------------------------------------------------------------------------

  function extractAssignedObject(html, namePattern) {
    const re = new RegExp(`${namePattern}\\s*=\\s*\\{`, 'g');
    let m;
    while ((m = re.exec(html)) !== null) {
      const json = extractBracedObject(html, m.index + m[0].length - 1);
      if (!json) continue;
      try { return JSON.parse(json); } catch { /* try next match */ }
    }
    return null;
  }

  function extractYtcfg(html) {
    // ytcfg.set() is called repeatedly; merge them so later calls win.
    const merged = {};
    for (const m of html.matchAll(/ytcfg\.set\s*\(\s*\{/g)) {
      const json = extractBracedObject(html, m.index + m[0].length - 1);
      if (!json) continue;
      try { Object.assign(merged, JSON.parse(json)); } catch { /* skip */ }
    }
    return merged;
  }

  function normalizeCaptionTracks(playerResponse) {
    const list = playerResponse?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
    if (!Array.isArray(list)) return [];
    return list.map((t) => ({
      baseUrl: t.baseUrl || '',
      languageCode: t.languageCode || '',
      kind: t.kind || '',       // 'asr' = auto-generated, '' = manual
      vssId: t.vssId || '',     // e.g. '.en', 'a.en'
      name: t.name?.simpleText
        || (Array.isArray(t.name?.runs) ? t.name.runs.map((r) => r.text || '').join('') : '')
        || '',
    })).filter((t) => t.baseUrl);
  }

  function findTranscriptParams(ytData) {
    return walk(ytData, (n) => n.getTranscriptEndpoint?.params || undefined) || null;
  }

  const watchPageCache = new Map(); // videoId → { tracks, ytcfg, transcriptParams }

  async function getWatchPageData(videoId) {
    if (!videoId) return null;
    if (watchPageCache.has(videoId)) return watchPageCache.get(videoId);

    log('fetching watch HTML for', videoId);
    const resp = await fetch(location.href, { credentials: 'include' });
    if (!resp.ok) throw new Error('watch HTTP ' + resp.status);
    const html = await resp.text();

    const playerResponse = extractAssignedObject(html, 'ytInitialPlayerResponse');
    const ytData = extractAssignedObject(html, '(?:var\\s+)?ytInitialData');
    const data = {
      tracks: playerResponse ? normalizeCaptionTracks(playerResponse) : [],
      ytcfg: extractYtcfg(html),
      transcriptParams: findTranscriptParams(ytData),
    };
    watchPageCache.set(videoId, data);
    log('watch HTML parsed; tracks:', data.tracks.length,
        '; transcript-params:', !!data.transcriptParams);
    return data;
  }

  function dropWatchPageCache(videoId) {
    if (videoId) watchPageCache.delete(videoId);
  }

  // ---------------------------------------------------------------------------
  // SAPISIDHASH — proof-of-session header that Innertube needs from a
  // logged-in browser. Without it, /youtubei/v1/get_transcript returns 400
  // because our request carries auth cookies but no matching SHA1 hash.
  // ---------------------------------------------------------------------------

  async function buildSapisidHash(origin) {
    const sapisid = getCookie('__Secure-3PAPISID')
                 || getCookie('__Secure-1PAPISID')
                 || getCookie('SAPISID');
    if (!sapisid) return null;
    const ts = Math.floor(Date.now() / 1000);
    const buf = new TextEncoder().encode(`${ts} ${sapisid} ${origin}`);
    const hashBuf = await crypto.subtle.digest('SHA-1', buf);
    const hex = Array.from(new Uint8Array(hashBuf))
      .map((b) => b.toString(16).padStart(2, '0')).join('');
    return `SAPISIDHASH ${ts}_${hex}`;
  }

  // ---------------------------------------------------------------------------
  // Transcript source 1: /api/timedtext URL from ytInitialPlayerResponse.
  // Fastest and language-aware. Increasingly gated by a Proof-of-Origin
  // token we can't compute, in which case the body comes back empty.
  // ---------------------------------------------------------------------------

  function pickBestTrack(tracks, preferKey) {
    if (!tracks.length) return null;
    if (preferKey) {
      const hit = tracks.find((t) => t.vssId === preferKey)
               || tracks.find((t) => t.languageCode === preferKey);
      if (hit) return hit;
    }
    const isEn = (t) => (t.languageCode || '').toLowerCase().startsWith('en');
    return tracks.find((t) => !t.kind && isEn(t))
        || tracks.find((t) => !t.kind)
        || tracks.find((t) => isEn(t))
        || tracks[0];
  }

  async function fetchCuesFromTimedText(track) {
    if (!track) return [];
    // Try fmt=json3 (clean parser path), then the URL exactly as signed.
    const json3 = new URL(track.baseUrl, location.origin);
    json3.searchParams.set('fmt', 'json3');
    const attempts = [json3.toString(), track.baseUrl];

    for (let i = 0; i < attempts.length; i++) {
      try {
        log('timedtext attempt', i + 1, '→', track.languageCode, track.kind || 'manual');
        const resp = await fetch(attempts[i], { credentials: 'include' });
        if (!resp.ok) continue;
        const body = await resp.text();
        const cues = parseCaptionBody(body);
        if (cues.length) { log('timedtext parsed', cues.length, 'cues'); return cues; }
      } catch (e) { warn('timedtext threw', e); }
    }
    warn('timedtext: no cues for', track.vssId || track.languageCode);
    return [];
  }

  // ---------------------------------------------------------------------------
  // Transcript source 2: /youtubei/v1/get_transcript (Innertube).
  // Same call the in-page transcript panel makes — invisible, no DOM.
  // ---------------------------------------------------------------------------

  async function fetchCuesFromInnertube(ytcfg, params) {
    const apiKey = ytcfg.INNERTUBE_API_KEY;
    const context = ytcfg.INNERTUBE_CONTEXT;
    const clientVersion = ytcfg.INNERTUBE_CONTEXT_CLIENT_VERSION
                       || ytcfg.INNERTUBE_CLIENT_VERSION || '';
    if (!apiKey || !context) {
      warn('innertube: missing creds (apiKey:', !!apiKey, ', context:', !!context, ')');
      return [];
    }
    if (!params) { warn('innertube: no transcript params'); return []; }

    const headers = {
      'Content-Type': 'application/json',
      'X-YouTube-Client-Name': '1',
      'X-YouTube-Client-Version': clientVersion,
      'X-Origin': location.origin,
    };
    const visitor = context.client?.visitorData || ytcfg.VISITOR_DATA;
    if (visitor) headers['X-Goog-Visitor-Id'] = visitor;
    const auth = await buildSapisidHash(location.origin).catch(() => null);
    if (auth) headers['Authorization'] = auth;

    const url = `${location.origin}/youtubei/v1/get_transcript`
              + `?key=${encodeURIComponent(apiKey)}&prettyPrint=false`;
    log('innertube: POST get_transcript');
    const resp = await fetch(url, {
      method: 'POST',
      credentials: 'include',
      headers,
      body: JSON.stringify({ context, params }),
    });
    const text = await resp.text();
    if (!resp.ok) {
      warn('innertube HTTP', resp.status, '—', text.slice(0, 500));
      return [];
    }
    let data;
    try { data = JSON.parse(text); }
    catch { warn('innertube non-JSON:', text.slice(0, 200)); return []; }
    const cues = parseInnertubeTranscript(data);
    if (cues.length) log('innertube parsed', cues.length, 'cues');
    else warn('innertube: 0 cues. Top keys:', Object.keys(data || {}));
    return cues;
  }

  // ---------------------------------------------------------------------------
  // Transcript source 3: DOM scrape of the engagement panel.
  // Last resort — visible fallback if both APIs fail. We camouflage the
  // expand with CSS that keeps related-videos visible and yanks the panel
  // out of layout flow while leaving it in the viewport (so segments still
  // render under YouTube's IntersectionObserver).
  // ---------------------------------------------------------------------------

  const PANEL_SELECTOR =
    'ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-searchable-transcript"]';

  const SEGMENT_SELECTORS = [
    'ytd-transcript-segment-renderer',
    'ytm-transcript-segment-renderer',
    '[class*="transcript-segment-renderer"]',
  ];

  const HIDE_STYLE_ID = '__wi_hide_transcript_panel';

  const findPanel = () => document.querySelector(PANEL_SELECTOR);

  function isPanelExpanded() {
    const p = findPanel();
    return !!p && (p.getAttribute('visibility') || '').toUpperCase().includes('EXPANDED');
  }

  function findSegmentNodes() {
    const panel = findPanel();
    if (!panel) return [];
    for (const sel of SEGMENT_SELECTORS) {
      const els = panel.querySelectorAll(sel);
      if (els.length) return Array.from(els);
    }
    return [];
  }

  function findShowTranscriptButton() {
    const hosts = document.querySelectorAll(
      'button, yt-button-shape, ytd-button-renderer, ytd-menu-service-item-renderer, tp-yt-paper-item'
    );
    for (const el of hosts) {
      const label = (el.getAttribute('aria-label') || el.textContent || '').toLowerCase().trim();
      if (/show transcript/.test(label)) return el;
    }
    return null;
  }

  function parseClockTimestamp(s) {
    if (!s) return -1;
    const parts = s.split(':').map((p) => parseInt(p, 10));
    if (parts.some(isNaN)) return -1;
    return parts.reduce((acc, p) => acc * 60 + p, 0) * 1000;
  }

  async function waitForSegments(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (findSegmentNodes().length) return true;
      await sleep(120);
    }
    return false;
  }

  function readSegmentNodes() {
    const segs = findSegmentNodes();
    if (!segs.length) {
      const panel = findPanel();
      const tags = panel
        ? [...new Set([...panel.querySelectorAll('*')].map((e) => e.tagName.toLowerCase()))]
          .slice(0, 30).join(',')
        : '<no panel>';
      warn('no segments matched; panel tags:', tags);
      return [];
    }
    const cues = [];
    for (const seg of segs) {
      const ts = seg.querySelector('.segment-timestamp, [class*="segment-timestamp"], [class*="timestamp"]');
      const tx = seg.querySelector('.segment-text, yt-formatted-string.segment-text, yt-formatted-string, [class*="segment-text"]');
      if (!ts || !tx) continue;
      const startMs = parseClockTimestamp(ts.textContent.trim());
      const text = tx.textContent.replace(/\s+/g, ' ').trim();
      if (startMs < 0 || !text) continue;
      cues.push({ startMs, durMs: 0, text });
    }
    cues.sort((a, b) => a.startMs - b.startMs);
    // Durations aren't exposed in the panel; estimate from next start.
    for (let i = 0; i < cues.length; i++) {
      cues[i].durMs = i + 1 < cues.length
        ? Math.max(500, cues[i + 1].startMs - cues[i].startMs)
        : 3000;
    }
    return cues;
  }

  async function openTranscriptPanel(timeoutMs) {
    if (findSegmentNodes().length) return true;

    // 1. Directly expand the engagement-panel element if YouTube has it.
    const panel = findPanel();
    if (panel) {
      try { panel.setAttribute('visibility', 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED'); } catch {}
      if (await waitForSegments(timeoutMs)) return true;
    }

    // 2. Click any visible "Show transcript" button.
    const btn1 = findShowTranscriptButton();
    if (btn1) {
      try { btn1.click(); } catch {}
      if (await waitForSegments(timeoutMs)) return true;
    }

    // 3. Newer layouts hide the button under the description "...more".
    const expand = document.querySelector('#description #expand')
                || document.querySelector('tp-yt-paper-button#expand');
    if (expand) {
      try { expand.click(); } catch {}
      await sleep(200);
      const btn2 = findShowTranscriptButton();
      if (btn2) {
        try { btn2.click(); } catch {}
        if (await waitForSegments(timeoutMs)) return true;
      }
    }

    return false;
  }

  function applyPanelHideStyle() {
    if (document.getElementById(HIDE_STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = HIDE_STYLE_ID;
    style.textContent = `
      ytd-watch-next-secondary-results-renderer,
      ytd-watch-next-secondary-results-renderer[hidden],
      #related, #related[hidden] {
        display: block !important;
        visibility: visible !important;
        opacity: 1 !important;
      }
      ${PANEL_SELECTOR} {
        position: fixed !important;
        top: 0 !important;
        left: 0 !important;
        width: 426px !important;
        height: 100vh !important;
        opacity: 0 !important;
        pointer-events: none !important;
        z-index: -1 !important;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function removePanelHideStyle() {
    document.getElementById(HIDE_STYLE_ID)?.remove();
  }

  async function fetchCuesFromPanel() {
    const wasOpen = isPanelExpanded();
    if (!wasOpen) applyPanelHideStyle();
    try {
      const opened = wasOpen || await openTranscriptPanel(5000);
      if (!opened) return [];
      await waitForSegments(4000);
      await sleep(300);
      return readSegmentNodes();
    } finally {
      if (!wasOpen) {
        const p = findPanel();
        if (p) try { p.setAttribute('visibility', 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN'); } catch {}
        await sleep(120);
        removePanelHideStyle();
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Transcript orchestration — try sources in fallback order.
  // ---------------------------------------------------------------------------

  async function extractTranscript(videoId, preferLang) {
    if (!videoId) return { ok: false, error: 'no active video' };

    let watch;
    try { watch = await getWatchPageData(videoId); }
    catch (e) { warn('watch page fetch failed', e); watch = { tracks: [], ytcfg: {}, transcriptParams: null }; }

    const track = pickBestTrack(watch.tracks, preferLang);

    const sources = [
      ['api',       () => track ? fetchCuesFromTimedText(track) : []],
      ['innertube', () => fetchCuesFromInnertube(watch.ytcfg, watch.transcriptParams)],
      ['panel',     () => fetchCuesFromPanel()],
    ];

    let cues = [], source = 'api';
    for (const [name, fn] of sources) {
      try {
        const r = await fn();
        if (r && r.length) { cues = r; source = name; break; }
      } catch (e) { warn(name, 'source threw', e); }
    }

    return {
      ok: true,
      videoId,
      source,
      tracks: watch.tracks.map((t) => ({
        key: t.vssId || t.languageCode,
        languageCode: t.languageCode,
        kind: t.kind,
        name: t.name,
      })),
      selected: track ? (track.vssId || track.languageCode) : null,
      cues,
    };
  }

  // ---------------------------------------------------------------------------
  // Tracker — the recording state machine.
  // ---------------------------------------------------------------------------

  const tracker = {
    videoEl: null,
    playerEl: null,
    videoId: null,
    title: '',
    intervals: [],       // committed, merged, sorted, non-overlapping
    open: null,          // currently-open interval or null
    sampleTimer: null,
    lastSampleTime: 0,
    lastSampleWall: 0,
    adShowing: false,
    adObserver: null,
    videoSearchObserver: null,
  };

  function canRecord() {
    const v = tracker.videoEl;
    if (!v || v.paused || v.ended) return false;
    if (document.visibilityState !== 'visible') return false;
    if (tracker.adShowing) return false;
    if (v.playbackRate > MAX_PLAYBACK_RATE) return false;
    if (v.readyState < 3) return false; // HAVE_FUTURE_DATA — i.e. enough buffered
    return true;
  }

  function liveIntervals() {
    if (tracker.open && tracker.open.end > tracker.open.start) {
      return mergeIntervals([...tracker.intervals, tracker.open]);
    }
    return tracker.intervals.slice();
  }

  function openInterval(reason) {
    if (tracker.open || !canRecord()) return;
    const t = tracker.videoEl.currentTime;
    tracker.open = { start: t, end: t };
    tracker.lastSampleTime = t;
    tracker.lastSampleWall = Date.now();
    log('interval opened at', t.toFixed(3), 'reason=' + reason);
    if (tracker.sampleTimer == null) {
      tracker.sampleTimer = setInterval(sampleTick, SAMPLE_MS);
    }
  }

  function closeInterval(reason) {
    if (tracker.sampleTimer != null) {
      clearInterval(tracker.sampleTimer);
      tracker.sampleTimer = null;
    }
    if (!tracker.open) return;
    const closed = tracker.open;
    tracker.open = null;
    const len = closed.end - closed.start;
    if (len < MIN_INTERVAL_LEN_S) {
      log('interval discarded (too short)', closed, 'reason=' + reason);
      return;
    }
    tracker.intervals = mergeIntervals([...tracker.intervals, closed]);
    log('interval closed', closed.start.toFixed(3), '->', closed.end.toFixed(3),
        '(Δ', len.toFixed(3) + ')', 'reason=' + reason);
    saveIntervals(tracker.videoId, tracker.intervals.slice());
  }

  function sampleTick() {
    if (!tracker.open || !tracker.videoEl) return;
    const now = Date.now();
    const t = tracker.videoEl.currentTime;
    const expected = ((now - tracker.lastSampleWall) / 1000) * (tracker.videoEl.playbackRate || 1);
    const actual = t - tracker.lastSampleTime;
    if (Math.abs(actual - expected) > SEEK_TOLERANCE_S) {
      // Jump bigger than wall-clock×rate would justify — treat as a seek.
      closeInterval('seek-jump');
      return;
    }
    if (t > tracker.open.end) tracker.open.end = t;
    tracker.lastSampleTime = t;
    tracker.lastSampleWall = now;
  }

  // ---- video element binding ------------------------------------------------

  const videoEventHandlers = {
    play:       () => openInterval('play'),
    playing:    () => openInterval('playing'),
    pause:      () => closeInterval('pause'),
    ended:      () => closeInterval('end'),
    waiting:    () => closeInterval('buffer'),
    seeking:    () => closeInterval('seek'),
    seeked:     () => { if (tracker.videoEl && !tracker.videoEl.paused) openInterval('seeked'); },
    ratechange: () => {
      const v = tracker.videoEl;
      if (!v) return;
      if (v.playbackRate > MAX_PLAYBACK_RATE) closeInterval('speed');
      else if (!v.paused) openInterval('rate-normal');
    },
  };

  function bindVideoElement(v) {
    if (tracker.videoEl === v) return;
    if (tracker.videoEl) {
      for (const [evt, fn] of Object.entries(videoEventHandlers)) {
        tracker.videoEl.removeEventListener(evt, fn);
      }
    }
    tracker.videoEl = v;
    for (const [evt, fn] of Object.entries(videoEventHandlers)) {
      v.addEventListener(evt, fn);
    }
    log('video element found');
  }

  // ---- ad detection ---------------------------------------------------------
  // YouTube toggles `.ad-showing` on .html5-video-player while an ad runs.

  function syncAdState() {
    const was = tracker.adShowing;
    tracker.adShowing = !!tracker.playerEl
      && tracker.playerEl.classList.contains('ad-showing');
    if (tracker.adShowing && !was) closeInterval('ad');
    else if (!tracker.adShowing && was && tracker.videoEl && !tracker.videoEl.paused) {
      openInterval('ad-end');
    }
  }

  function setupAdObserver() {
    const p = document.querySelector('.html5-video-player');
    if (p === tracker.playerEl && tracker.adObserver) return;
    tracker.adObserver?.disconnect();
    tracker.adObserver = null;
    tracker.playerEl = p;
    if (!p) return;
    syncAdState();
    tracker.adObserver = new MutationObserver(syncAdState);
    tracker.adObserver.observe(p, { attributes: true, attributeFilter: ['class'] });
  }

  // ---- discovery + SPA navigation ------------------------------------------

  function ensureVideoElement() {
    const v = document.querySelector('video');
    if (v) { bindVideoElement(v); return true; }
    if (tracker.videoSearchObserver) return false;
    tracker.videoSearchObserver = new MutationObserver(() => {
      if (ensureVideoElement()) {
        tracker.videoSearchObserver.disconnect();
        tracker.videoSearchObserver = null;
        initForCurrentVideo();
      }
    });
    tracker.videoSearchObserver.observe(document.documentElement, { childList: true, subtree: true });
    return false;
  }

  async function initForCurrentVideo() {
    const id = videoIdFromUrl(location.href);
    if (!id) {
      // Off a /watch page — flush any open interval and clear state.
      closeInterval('not-watch-page');
      tracker.videoId = null;
      tracker.intervals = [];
      return;
    }
    if (id !== tracker.videoId) {
      // Close any interval from the previous video (still saves under the
      // old id because closeInterval runs before videoId is swapped).
      closeInterval('video-change');
      dropWatchPageCache(tracker.videoId);
      tracker.videoId = id;
      tracker.intervals = await loadIntervals(id);
      log('video id changed →', id, '(loaded', tracker.intervals.length, 'stored intervals)');
    }
    // Idempotent re-binds for late-appearing / SPA-recreated nodes.
    setupAdObserver();
    if (tracker.videoEl && !tracker.videoEl.paused && !tracker.videoEl.ended) {
      openInterval('init');
    }
  }

  function onVisibilityChange() {
    if (document.visibilityState !== 'visible') closeInterval('blur');
    else if (tracker.videoEl && !tracker.videoEl.paused) openInterval('focus');
  }

  let lastHref = location.href;
  function onMaybeNavigated() {
    if (location.href === lastHref) return;
    lastHref = location.href;
    initForCurrentVideo();
  }

  // ---------------------------------------------------------------------------
  // Message API — popup ↔ content
  // ---------------------------------------------------------------------------

  const messageHandlers = {
    GET_STATE() {
      const newTitle = document.title.replace(/ - YouTube$/, '').trim();
      if (newTitle) tracker.title = newTitle;
      const v = tracker.videoEl;
      return {
        ok: true,
        videoId: tracker.videoId,
        title: tracker.title,
        duration: v && isFinite(v.duration) ? v.duration : 0,
        currentTime: v ? v.currentTime : 0,
        playbackRate: v ? v.playbackRate : 1,
        isTracking: tracker.open !== null,
        isAd: tracker.adShowing,
        paused: v ? v.paused : true,
        intervals: liveIntervals(),
      };
    },
    async GET_TRANSCRIPT(msg) {
      const result = await extractTranscript(tracker.videoId, msg.lang);
      if (!result.ok) return result;
      const ivs = liveIntervals();
      return {
        ok: true,
        videoId: result.videoId,
        source: result.source,
        tracks: result.tracks,
        selected: result.selected,
        intervals: ivs,
        watchedCues: filterCuesByIntervals(result.cues, ivs),
        totalCues: result.cues.length,
      };
    },
    async CLEAR_DATA() {
      const id = tracker.videoId;
      closeInterval('manual-clear');
      tracker.intervals = [];
      if (id) dropStoredIntervals(id);
      if (tracker.videoEl && !tracker.videoEl.paused && !tracker.videoEl.ended) {
        openInterval('after-clear');
      }
      return { ok: true };
    },
  };

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    const handler = msg && messageHandlers[msg.type];
    if (!handler) return;
    let result;
    try { result = handler(msg); }
    catch (e) { sendResponse({ ok: false, error: String(e?.message || e) }); return; }
    if (result && typeof result.then === 'function') {
      result.then(sendResponse,
        (e) => sendResponse({ ok: false, error: String(e?.message || e) }));
      return true; // async — keep the channel open
    }
    sendResponse(result);
  });

  // ---------------------------------------------------------------------------
  // Boot
  // ---------------------------------------------------------------------------

  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('yt-navigate-finish', onMaybeNavigated);
  setInterval(onMaybeNavigated, URL_POLL_MS);
  window.addEventListener('pagehide', () => closeInterval('pagehide'));
  window.addEventListener('beforeunload', () => closeInterval('unload'));

  ensureVideoElement();
  initForCurrentVideo();
})();
