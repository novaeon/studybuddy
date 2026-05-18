(() => {
  'use strict';

  const REFRESH_MS = 500;

  let refreshTimer = null;
  let lastState = null;

  const $ = (sel) => document.querySelector(sel);

  // ============================================================
  // Messaging helpers
  // ============================================================
  async function getActiveTab() {
    const [tab] = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    });
    return tab || null;
  }

  async function send(type, payload = {}) {
    const tab = await getActiveTab();
    if (!tab || !tab.id) return null;
    // If the URL isn't http(s), the content script isn't injected.
    if (!/^https?:/i.test(tab.url || '')) return null;
    try {
      return await chrome.tabs.sendMessage(tab.id, { type, ...payload });
    } catch (e) {
      return null;
    }
  }

  // ============================================================
  // Rendering
  // ============================================================
  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function renderUnavailable(msg) {
    lastState = null;
    $('#status').textContent = msg || 'not available on this page';
    $('#status').dataset.state = 'unavailable';
    $('#btn-toggle').disabled = true;
    $('#btn-rescan').disabled = true;
    $('#btn-clear').disabled = true;
    $('#btn-toggle').textContent = 'Start session';
    $('#meta').textContent =
      'The extension only runs on http:// and https:// pages.';
    $('#stats').innerHTML = '';
    $('#word-stats').innerHTML = '';
    $('#blocks-tbody').replaceChildren();
  }

  function render(state) {
    if (!state || !state.ok) {
      renderUnavailable();
      return;
    }
    lastState = state;

    $('#btn-toggle').disabled = false;
    $('#btn-rescan').disabled = !state.active;
    $('#btn-clear').disabled = false;

    if (state.active) {
      $('#status').textContent = `active since ${state.startedAtFormatted}`;
      $('#status').dataset.state = 'active';
      $('#btn-toggle').textContent = 'End session';
      $('#btn-toggle').classList.remove('primary');
      $('#btn-toggle').classList.add('danger');
    } else {
      $('#status').textContent = 'inactive';
      $('#status').dataset.state = 'inactive';
      $('#btn-toggle').textContent = 'Start session';
      $('#btn-toggle').classList.remove('danger');
      $('#btn-toggle').classList.add('primary');
    }

    const flags = [];
    if (state.active && state.fastScrolling) flags.push('fast-scrolling');
    if (state.active && !state.tabVisible) flags.push('tab-hidden');
    if (state.active && !state.vizOn) flags.push('viz-off');
    $('#meta').textContent = state.urlKey + (flags.length ? '  ·  ' + flags.join(', ') : '');

    const c = state.stateCounts || {};
    $('#stats').innerHTML =
      `<span class="pill total">${state.totalBlocks} blocks</span>` +
      `<span class="pill p-unread">${c.unread || 0} unread</span>` +
      `<span class="pill p-reading">${c.reading || 0} reading</span>` +
      `<span class="pill p-read">${c.read || 0} read</span>` +
      `<span class="pill p-skimmed">${c.skimmed || 0} skimmed</span>`;

    const pct =
      state.totalWords > 0
        ? Math.round((state.wordsRead / state.totalWords) * 100)
        : 0;
    $('#word-stats').innerHTML =
      `<strong>${state.wordsRead}</strong> / ${state.totalWords} words read` +
      ` <span class="muted">(${pct}%)</span>`;

    renderTable(state.blocks || []);
  }

  function renderTable(blocks) {
    const tbody = $('#blocks-tbody');
    const frag = document.createDocumentFragment();
    for (const b of blocks) {
      const tr = document.createElement('tr');
      tr.className = `row state-${b.state}`;
      tr.dataset.id = b.id;

      const dwellLabel = `${b.accumulatedDwell.toFixed(1)}s`;
      const thresholdLabel = `${b.threshold.toFixed(1)}s`;

      tr.innerHTML =
        `<td class="col-idx">${b.idx}</td>` +
        `<td class="col-state"><span class="dot dot-${b.state}"></span>${b.state}</td>` +
        `<td class="col-num">${dwellLabel}</td>` +
        `<td class="col-num">${thresholdLabel}</td>` +
        `<td class="col-num">${b.wordCount}</td>` +
        `<td class="col-preview" title="${escapeHtml(b.preview)}">${escapeHtml(
          b.preview
        )}</td>`;

      tr.addEventListener('click', () => {
        send('SCROLL_TO_BLOCK', { id: b.id });
      });
      frag.appendChild(tr);
    }
    tbody.replaceChildren(frag);
  }

  // ============================================================
  // Refresh loop
  // ============================================================
  async function refresh() {
    const state = await send('GET_STATE');
    if (state === null) {
      renderUnavailable();
    } else {
      render(state);
    }
  }

  // ============================================================
  // Button handlers
  // ============================================================
  $('#btn-toggle').addEventListener('click', async () => {
    const tab = await getActiveTab();
    if (!tab || !/^https?:/i.test(tab.url || '')) return;
    if (lastState && lastState.active) {
      await send('END_SESSION');
    } else {
      await send('START_SESSION');
    }
    // Refresh quickly so the UI feels responsive.
    setTimeout(refresh, 80);
  });

  $('#btn-rescan').addEventListener('click', async () => {
    await send('RESCAN');
    setTimeout(refresh, 80);
  });

  $('#btn-clear').addEventListener('click', async () => {
    if (!confirm('Clear all stored reading data for this URL? This also ends the current session.')) return;
    await send('CLEAR_DATA');
    setTimeout(refresh, 80);
  });

  // ============================================================
  // Lifecycle
  // ============================================================
  refresh();
  refreshTimer = setInterval(refresh, REFRESH_MS);
  window.addEventListener('beforeunload', () => {
    if (refreshTimer) clearInterval(refreshTimer);
  });
})();
