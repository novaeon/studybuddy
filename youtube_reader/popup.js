// =============================================================================
// Popup — polls the active YouTube tab's content script and renders the
// tracker state. Transcript extraction is on-demand via a button.
// =============================================================================

(() => {
  'use strict';

  const REFRESH_MS = 500;

  const el = {
    dot:            document.getElementById('dot'),
    statusText:     document.getElementById('status-text'),
    clearBtn:       document.getElementById('clear-btn'),
    title:          document.getElementById('title'),
    meta:           document.getElementById('meta'),
    total:          document.getElementById('total'),
    unique:         document.getElementById('unique'),
    coverage:       document.getElementById('coverage'),
    intervals:      document.getElementById('intervals'),
    error:          document.getElementById('error'),
    langSelect:     document.getElementById('lang-select'),
    fetchBtn:       document.getElementById('fetch-btn'),
    copyBtn:        document.getElementById('copy-btn'),
    transcript:     document.getElementById('transcript'),
    transcriptMeta: document.getElementById('transcript-meta'),
  };

  let activeTabId = null;
  let lastVideoId = null;
  let transcriptState = null;
  let pollTimer = null;

  // ---------------------------------------------------------------------------
  // Formatting
  // ---------------------------------------------------------------------------

  function fmtTime(secs) {
    if (!isFinite(secs) || secs < 0) secs = 0;
    const m = Math.floor(secs / 60);
    const s = Math.floor(secs % 60);
    return `${m}:${s.toString().padStart(2, '0')}`;
  }

  const fmtMs = (ms) => fmtTime((ms || 0) / 1000);
  const fmtDelta = (secs) => `${secs.toFixed(1)}s`;

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // ---------------------------------------------------------------------------
  // Messaging
  // ---------------------------------------------------------------------------

  async function sendToActiveTab(message) {
    if (activeTabId == null) throw new Error('no active tab');
    return chrome.tabs.sendMessage(activeTabId, message);
  }

  // ---------------------------------------------------------------------------
  // Top-level UI state
  // ---------------------------------------------------------------------------

  function setError(text) {
    el.error.classList.toggle('hidden', !text);
    el.error.textContent = text || '';
  }

  function setIdle(msg) {
    el.dot.classList.remove('dot--on');
    el.dot.classList.add('dot--off');
    el.statusText.textContent = msg;
    el.title.textContent = '—';
    el.meta.textContent = '—';
    el.total.textContent = '0:00';
    el.unique.textContent = '0:00';
    el.coverage.textContent = '—';
    el.intervals.innerHTML = '<div class="empty">—</div>';
    el.clearBtn.disabled = true;
    resetTranscriptUi('—');
  }

  function statusFor(state) {
    if (state.isTracking) return 'tracking';
    if (state.isAd) return 'ad — paused';
    if (state.paused) return 'paused';
    if (state.playbackRate > 2) return `${state.playbackRate}× — not recording`;
    return 'idle';
  }

  function renderState(state) {
    setError('');
    el.clearBtn.disabled = !state.videoId;

    // Reset transcript UI when the video changes — cached cues are stale.
    if (state.videoId !== lastVideoId) {
      lastVideoId = state.videoId;
      resetTranscriptUi(state.videoId ? 'click Extract to fetch captions' : '—');
    }

    el.dot.classList.toggle('dot--on', state.isTracking);
    el.dot.classList.toggle('dot--off', !state.isTracking);
    el.statusText.textContent = statusFor(state);

    el.title.textContent = state.title || '(no title)';
    el.title.title = state.title || '';
    const metaParts = [state.videoId ? `id ${state.videoId}` : 'no video'];
    if (state.duration) metaParts.push(`${fmtTime(state.duration)} total`);
    if (state.playbackRate && state.playbackRate !== 1) metaParts.push(`${state.playbackRate}×`);
    el.meta.textContent = metaParts.join(' · ');

    const intervals = Array.isArray(state.intervals) ? state.intervals : [];
    // After merge, total === unique by construction; we show both per spec.
    const totalSecs = intervals.reduce((s, iv) => s + (iv.end - iv.start), 0);
    el.total.textContent = fmtTime(totalSecs);
    el.unique.textContent = fmtTime(totalSecs);
    el.coverage.textContent = state.duration > 0
      ? `${Math.min(100, (totalSecs / state.duration) * 100).toFixed(1)}%`
      : '—';

    if (!intervals.length) {
      el.intervals.innerHTML = '<div class="empty">no intervals recorded</div>';
      return;
    }
    // Highlight the merged span containing currentTime as the "live" one.
    const liveEnd = state.isTracking ? state.currentTime : null;
    el.intervals.innerHTML = intervals.map((iv) => {
      const isLive = liveEnd !== null && iv.start <= liveEnd && iv.end >= liveEnd - 0.5;
      return (
        `<div class="iv-row${isLive ? ' open' : ''}">`
        + `<span>${fmtTime(iv.start)} – ${fmtTime(iv.end)}</span>`
        + `<span class="iv-delta">(Δ ${fmtDelta(iv.end - iv.start)})</span>`
        + `</div>`
      );
    }).join('');
  }

  async function poll() {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab) return setIdle('no active tab');
      activeTabId = tab.id;

      if (!/^https:\/\/www\.youtube\.com\//.test(tab.url || '')) {
        return setIdle('not a YouTube tab');
      }
      let resp;
      try { resp = await sendToActiveTab({ type: 'GET_STATE' }); }
      catch { return setIdle('tracker not loaded'); }
      if (!resp?.ok) return setIdle('no response');
      if (!resp.videoId) return setIdle('open a /watch page');
      renderState(resp);
    } catch (e) {
      setError(String(e?.message || e));
    }
  }

  // ---------------------------------------------------------------------------
  // Transcript section
  // ---------------------------------------------------------------------------

  function resetTranscriptUi(message) {
    transcriptState = null;
    el.langSelect.innerHTML = '<option value="">—</option>';
    el.langSelect.disabled = true;
    el.copyBtn.disabled = true;
    el.fetchBtn.disabled = false;
    el.fetchBtn.textContent = 'Extract';
    el.transcript.classList.add('empty');
    el.transcript.textContent = message || 'click Extract to fetch captions';
    el.transcriptMeta.textContent = '';
  }

  function renderTranscript() {
    const r = transcriptState;
    if (!r) return;
    if (!r.ok) {
      el.transcript.classList.add('empty');
      el.transcript.textContent = 'error: ' + (r.error || 'unknown');
      el.copyBtn.disabled = true;
      return;
    }

    const tracks = Array.isArray(r.tracks) ? r.tracks : [];
    if (tracks.length) {
      el.langSelect.innerHTML = tracks.map((t) => {
        const tag = t.kind === 'asr' ? ' (auto)' : '';
        const label = `${t.languageCode || '?'}${tag}${t.name ? ' · ' + t.name : ''}`;
        const selected = t.key === r.selected ? ' selected' : '';
        return `<option value="${escapeHtml(t.key)}"${selected}>${escapeHtml(label)}</option>`;
      }).join('');
      el.langSelect.disabled = false;
    } else {
      el.langSelect.innerHTML = '<option value="">no tracks</option>';
      el.langSelect.disabled = true;
    }

    const cues = Array.isArray(r.watchedCues) ? r.watchedCues : [];
    el.copyBtn.disabled = !cues.length;

    if (!tracks.length && !r.totalCues) {
      return setTranscriptEmpty('this video has no caption tracks');
    }
    if (!r.totalCues) {
      return setTranscriptEmpty(
        'no captions could be loaded — open YouTube\'s "Show transcript" panel manually, then retry'
      );
    }
    if (!r.intervals?.length) {
      return setTranscriptEmpty('no watched intervals yet — watch something first',
        `${r.totalCues} cues available`);
    }
    if (!cues.length) {
      return setTranscriptEmpty('no caption cues fall inside watched intervals',
        `${r.totalCues} cues available`);
    }

    el.transcript.classList.remove('empty');
    el.transcript.innerHTML = cues.map((c) => (
      `<div class="cue">`
      + `<span class="ts">${fmtMs(c.startMs)}</span>`
      + `<span class="tx">${escapeHtml(c.text)}</span>`
      + `</div>`
    )).join('');

    const watchedSecs = cues.reduce((s, c) => s + (c.durMs / 1000), 0);
    const sourceLabel = {
      innertube: ' · via Innertube',
      panel: ' · via transcript panel (panel briefly opens)',
    }[r.source] || '';
    el.transcriptMeta.textContent =
      `${cues.length} of ${r.totalCues} cues${sourceLabel} · ~${watchedSecs.toFixed(1)}s captioned`;
  }

  function setTranscriptEmpty(text, meta = '') {
    el.transcript.classList.add('empty');
    el.transcript.textContent = text;
    el.transcriptMeta.textContent = meta;
  }

  async function fetchTranscript(lang) {
    el.fetchBtn.disabled = true;
    el.fetchBtn.textContent = 'Loading…';
    el.transcript.classList.add('empty');
    el.transcript.textContent = 'fetching captions…';
    el.transcriptMeta.textContent = '';
    try {
      transcriptState = await sendToActiveTab({ type: 'GET_TRANSCRIPT', lang });
      renderTranscript();
    } catch (e) {
      transcriptState = null;
      setTranscriptEmpty('fetch failed: ' + (e?.message || e));
    } finally {
      el.fetchBtn.disabled = false;
      el.fetchBtn.textContent = 'Extract';
    }
  }

  // ---------------------------------------------------------------------------
  // Event wiring
  // ---------------------------------------------------------------------------

  el.clearBtn.addEventListener('click', async () => {
    try { await sendToActiveTab({ type: 'CLEAR_DATA' }); }
    catch (e) { setError('clear failed: ' + (e?.message || e)); return; }
    resetTranscriptUi('intervals cleared — click Extract to refetch');
    poll();
  });

  el.fetchBtn.addEventListener('click', () => fetchTranscript(el.langSelect.value || null));
  el.langSelect.addEventListener('change', () => fetchTranscript(el.langSelect.value || null));

  el.copyBtn.addEventListener('click', async () => {
    const cues = transcriptState?.watchedCues;
    if (!cues?.length) return;
    const text = cues.map((c) => `[${fmtMs(c.startMs)}] ${c.text}`).join('\n');
    try {
      await navigator.clipboard.writeText(text);
      const original = el.copyBtn.textContent;
      el.copyBtn.textContent = 'copied!';
      setTimeout(() => { el.copyBtn.textContent = original; }, 900);
    } catch (e) {
      setError('copy failed: ' + (e?.message || e));
    }
  });

  window.addEventListener('unload', () => {
    if (pollTimer) clearInterval(pollTimer);
  });

  // ---------------------------------------------------------------------------
  // Boot
  // ---------------------------------------------------------------------------

  poll();
  pollTimer = setInterval(poll, REFRESH_MS);
})();
