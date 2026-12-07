/*
 * MobileInspect web viewer: opens an export or bug-report zip (or a .har) in the browser. The file never leaves the
 * page: no uploads, no network requests (see the Content-Security-Policy in index.html). Every value from the file is
 * inserted with textContent, never as HTML.
 */
(function () {
  'use strict';

  const { readZip } = window.MIZip;
  const P = window.MIParse;

  // ---------- tiny DOM helpers ----------
  function el(tag, attrs, ...children) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') e.className = v;
      else if (k === 'onclick') e.addEventListener('click', v);
      else if (k === 'oninput') e.addEventListener('input', v);
      else if (k === 'onchange') e.addEventListener('change', v);
      else e.setAttribute(k, v === true ? '' : String(v));
    }
    for (const c of children.flat()) {
      if (c == null || c === false) continue;
      e.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
    }
    return e;
  }
  const $ = (id) => document.getElementById(id);
  const clear = (node) => { while (node.firstChild) node.removeChild(node.firstChild); return node; };

  const pad = (n, w = 2) => String(n).padStart(w, '0');
  function clock(ms) {
    if (!ms) return '';
    const d = new Date(ms);
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
  }
  function bytes(n) {
    if (!n) return '0 B';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(1)} MB`;
  }
  const statusClass = (s) => (s === 0 ? 'st-err' : s >= 500 ? 'st-err' : s >= 400 ? 'st-warn' : s >= 300 ? 'st-redir' : 'st-ok');

  function badge(text, cls) { return el('span', { class: `badge ${cls || ''}` }, text); }

  function copyButton(getText) {
    const b = el('button', { class: 'small', type: 'button' }, 'Copy');
    b.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(getText()); b.textContent = 'Copied'; } catch (e) { b.textContent = 'Copy failed'; }
      setTimeout(() => { b.textContent = 'Copy'; }, 1200);
    });
    return b;
  }

  /** A body block with Pretty/Raw for JSON. */
  function bodyBlock(title, body, mime, encoding) {
    if (!body) return el('div', { class: 'section' }, el('h4', null, title), el('div', { class: 'muted' }, '(empty)'));
    if (encoding === 'base64') {
      return el('div', { class: 'section' }, el('h4', null, title), el('div', { class: 'muted' }, `Binary (${mime || 'base64'}), ${bytes(Math.floor(body.length * 3 / 4))}`));
    }
    const pretty = P.prettyJson(body);
    const pre = el('pre', { class: 'code' }, pretty || body);
    const head = el('h4', null, title, ' ', mime ? el('span', { class: 'muted' }, mime) : null, ' ', copyButton(() => body));
    if (pretty) {
      let raw = false;
      const toggle = el('button', { class: 'small', type: 'button' }, 'Raw');
      toggle.addEventListener('click', () => { raw = !raw; pre.textContent = raw ? body : pretty; toggle.textContent = raw ? 'Pretty' : 'Raw'; });
      head.appendChild(document.createTextNode(' '));
      head.appendChild(toggle);
    }
    return el('div', { class: 'section' }, head, pre);
  }

  function kvTable(rows) {
    if (!rows.length) return el('div', { class: 'muted' }, '(none)');
    return el('table', { class: 'kv' }, el('tbody', null, rows.map(([k, v]) => el('tr', null, el('th', null, k), el('td', null, v)))));
  }

  // ---------- state ----------
  let bundle = null;
  let screenshotUrl = null;
  const ui = { tab: 'report', netQuery: '', netErrors: false, selectedCall: -1, logQuery: '', logLevel: 'all', evQuery: '', evKind: 'all' };

  // ---------- tabs ----------
  function tabs() {
    const list = [];
    if (bundle.kind === 'bug report') list.push(['report', 'Report']);
    list.push(['network', `Network (${bundle.calls.length})`], ['console', `Console (${bundle.logs.length})`],
      ['events', `Events (${bundle.events.length})`], ['device', 'Device']);
    if (!list.some(([id]) => id === ui.tab)) ui.tab = list[0][0];
    return list;
  }

  function render() {
    const nav = clear($('tabs'));
    for (const [id, label] of tabs()) {
      nav.appendChild(el('button', { type: 'button', class: id === ui.tab ? 'tab active' : 'tab', onclick: () => { ui.tab = id; render(); } }, label));
    }
    const main = clear($('content'));
    ({ report: renderReport, network: renderNetwork, console: renderConsole, events: renderEvents, device: renderDevice })[ui.tab](main);
  }

  function renderReport(main) {
    const wrap = el('div', { class: 'report' });
    const md = el('div', { class: 'md' });
    let list = null;
    for (const b of bundle.report.blocks) {
      const content = b.spans.map((s) => (s.bold ? el('strong', null, s.text) : document.createTextNode(s.text)));
      if (b.type === 'li') {
        if (!list) { list = el('ul'); md.appendChild(list); }
        list.appendChild(el('li', null, content));
        continue;
      }
      list = null;
      md.appendChild(el(b.type === 'p' ? 'p' : b.type, null, content));
    }
    if (bundle.report.md) md.appendChild(el('div', { class: 'actions' }, copyButton(() => bundle.report.md), ' ', el('span', { class: 'muted' }, 'report.md')));
    wrap.appendChild(md);
    if (screenshotUrl) {
      wrap.appendChild(el('figure', { class: 'shot' }, el('img', { src: screenshotUrl, alt: 'Screenshot from the bug report' }),
        el('figcaption', { class: 'muted' }, bundle.report.json && bundle.report.json.screen ? `Screen: ${bundle.report.json.screen}` : 'screenshot.png')));
    }
    main.appendChild(wrap);
  }

  function renderNetwork(main) {
    const q = ui.netQuery.toLowerCase();
    const calls = bundle.calls.filter((c) => (!ui.netErrors || c.isError) && (!q || [c.url, c.method, String(c.status), c.statusText,
      c.requestBody, c.responseBody, c.graphql ? c.graphql.operation : '', ...c.requestHeaders.map((h) => `${h.name}: ${h.value}`),
      ...c.responseHeaders.map((h) => `${h.name}: ${h.value}`)].some((s) => s && s.toLowerCase().includes(q))));
    const bar = el('div', { class: 'toolbar' },
      el('input', { type: 'search', placeholder: 'Search URL, status, headers, bodies', value: ui.netQuery, oninput: (e) => { ui.netQuery = e.target.value; rerenderKeepFocus(e.target); } }),
      el('label', null, el('input', { type: 'checkbox', checked: ui.netErrors, onchange: (e) => { ui.netErrors = e.target.checked; render(); } }), ' Errors only'),
      el('span', { class: 'muted' }, `${calls.length} of ${bundle.calls.length}`));
    const rows = calls.map((c) => el('tr', { class: c.index === ui.selectedCall ? 'sel' : null, onclick: () => { ui.selectedCall = c.index; render(); } },
      el('td', { class: 'mono' }, clock(c.start)),
      el('td', null, badge(c.isWebSocket ? 'WS' : c.status === 0 ? 'ERR' : String(c.status), c.isWebSocket ? 'st-ws' : statusClass(c.status))),
      el('td', { class: 'mono' }, c.method),
      el('td', { class: 'url' }, c.graphql ? el('div', null, el('strong', null, c.graphql.operation), ' ', badge('GQL', 'gql')) : null,
        el('div', { class: c.graphql ? 'muted' : null }, c.host + c.path),
        c.mockRule ? badge('MOCK', 'mock') : null, c.sourceLayer === 'react-native' ? badge('RN', 'rn') : null),
      el('td', { class: 'num' }, `${c.durationMs} ms`),
      el('td', { class: 'num' }, c.isWebSocket ? `${c.messages.length} msg` : bytes(c.responseSize))));
    const table = el('table', { class: 'list' }, el('thead', null, el('tr', null, ['Time', 'Status', 'Method', 'URL', 'Duration', 'Size'].map((h) => el('th', null, h)))),
      el('tbody', null, rows));
    const selected = bundle.calls.find((c) => c.index === ui.selectedCall);
    main.appendChild(bar);
    main.appendChild(el('div', { class: selected ? 'split' : '' }, el('div', { class: 'pane' }, calls.length ? table : el('div', { class: 'empty' }, 'No calls')),
      selected ? callDetail(selected) : null));
  }

  function callDetail(c) {
    const parts = [
      el('div', { class: 'detail-head' }, el('button', { class: 'small', type: 'button', onclick: () => { ui.selectedCall = -1; render(); } }, 'Close'),
        ' ', badge(c.status === 0 ? 'ERR' : String(c.status), statusClass(c.status)), ' ', el('strong', null, c.method), ' ', el('span', { class: 'mono break' }, c.url)),
      kvTable([
        ['Started', c.startedDateTime], ['Duration', `${c.durationMs} ms`],
        ['Status', `${c.status} ${c.statusText}`.trim()], ['Size', bytes(c.responseSize)], ['Layer', c.sourceLayer],
        ...(c.graphql ? [['GraphQL', `${c.graphql.type || ''} ${c.graphql.operation}`.trim()]] : []),
        ...(c.mockRule ? [['Mock rule', c.mockRule]] : []),
        ...(c.timings ? [['Timings', Object.entries(c.timings).filter(([, v]) => v > 0).map(([k, v]) => `${k} ${Math.round(v)} ms`).join(', ') || '-']] : []),
      ]),
      el('div', { class: 'section' }, el('h4', null, 'Request headers'), kvTable(c.requestHeaders.map((h) => [h.name, h.value]))),
      bodyBlock('Request body', c.requestBody, c.requestMime),
      el('div', { class: 'section' }, el('h4', null, 'Response headers'), kvTable(c.responseHeaders.map((h) => [h.name, h.value]))),
    ];
    if (c.isWebSocket) {
      parts.push(el('div', { class: 'section' }, el('h4', null, `Messages (${c.messages.length})`),
        c.messages.length ? el('table', { class: 'list' }, el('tbody', null, c.messages.map((m) => el('tr', null,
          el('td', { class: 'mono nowrap' }, clock(m.time)), el('td', { class: 'nowrap' }, m.direction === 'sent' ? '↑ sent' : '↓ received'),
          el('td', null, el('pre', { class: 'code inline' }, P.prettyJson(m.data) || m.data)))))) : el('div', { class: 'muted' }, '(none)')));
    } else {
      parts.push(bodyBlock('Response body', c.responseBody, c.responseMime, c.responseEncoding));
    }
    return el('div', { class: 'pane detail' }, parts);
  }

  function renderConsole(main) {
    const q = ui.logQuery.toLowerCase();
    const levels = ['all', ...new Set(bundle.logs.map((l) => l.level))];
    const logs = bundle.logs.filter((l) => (ui.logLevel === 'all' || l.level === ui.logLevel) && (!q || `${l.tag} ${l.message}`.toLowerCase().includes(q)));
    main.appendChild(el('div', { class: 'toolbar' },
      el('input', { type: 'search', placeholder: 'Search messages and tags', value: ui.logQuery, oninput: (e) => { ui.logQuery = e.target.value; rerenderKeepFocus(e.target); } }),
      el('select', { onchange: (e) => { ui.logLevel = e.target.value; render(); } }, levels.map((l) => el('option', { value: l, selected: l === ui.logLevel }, l === 'all' ? 'All levels' : l))),
      el('span', { class: 'muted' }, `${logs.length} of ${bundle.logs.length}`)));
    if (!logs.length) { main.appendChild(el('div', { class: 'empty' }, 'No logs')); return; }
    const shown = logs.slice(-5000);
    if (logs.length > shown.length) main.appendChild(el('div', { class: 'muted' }, `Showing the newest ${shown.length}; search to narrow down.`));
    main.appendChild(el('table', { class: 'list logs' }, el('tbody', null, shown.map((l) => el('tr', { class: `row-${l.level}` },
      el('td', { class: 'mono nowrap' }, l.time.slice(11)), el('td', { class: 'nowrap' }, badge(l.level.toUpperCase(), `lv lv-${l.level}`)),
      el('td', { class: 'muted nowrap' }, l.sourceLayer === 'react-native' ? 'RN' : '', l.tag ? ` ${l.tag}` : ''),
      el('td', null, el('pre', { class: 'msg' }, l.message)))))));
  }

  function renderEvents(main) {
    const q = ui.evQuery.toLowerCase();
    const kinds = ['all', ...new Set(bundle.events.map((e) => e.kind))];
    const events = bundle.events.filter((e) => (ui.evKind === 'all' || e.kind === ui.evKind)
      && (!q || `${e.name} ${JSON.stringify(e.details)}`.toLowerCase().includes(q)));
    main.appendChild(el('div', { class: 'toolbar' },
      el('input', { type: 'search', placeholder: 'Search names and details', value: ui.evQuery, oninput: (e) => { ui.evQuery = e.target.value; rerenderKeepFocus(e.target); } }),
      el('select', { onchange: (e) => { ui.evKind = e.target.value; render(); } }, kinds.map((k) => el('option', { value: k, selected: k === ui.evKind }, k === 'all' ? 'All kinds' : k))),
      el('span', { class: 'muted' }, `${events.length} of ${bundle.events.length}`)));
    if (!events.length) { main.appendChild(el('div', { class: 'empty' }, 'No events')); return; }
    main.appendChild(el('table', { class: 'list' }, el('tbody', null, events.map((e) => el('tr', null,
      el('td', { class: 'mono nowrap' }, clock(e.timestamp)), el('td', { class: 'nowrap' }, badge(e.kind.toUpperCase(), `ev ev-${e.kind}`)),
      el('td', null, el('div', null, el('strong', null, e.name), e.sourceLayer === 'react-native' ? badge('RN', 'rn') : null),
        e.details != null ? el('pre', { class: 'code inline' }, typeof e.details === 'string' ? e.details : JSON.stringify(e.details, null, 2)) : null))))));
  }

  function renderDevice(main) {
    if (!bundle.deviceInfo.length) { main.appendChild(el('div', { class: 'empty' }, 'No device_info.json')); return; }
    for (const s of bundle.deviceInfo) main.appendChild(el('div', { class: 'section' }, el('h3', null, s.title), kvTable(s.rows)));
    if (bundle.otherFiles.length) main.appendChild(el('div', { class: 'section' }, el('h3', null, 'Other files'), el('div', { class: 'muted' }, bundle.otherFiles.join(', '))));
  }

  /** Re-render after typing without losing the caret. */
  function rerenderKeepFocus(input) {
    const ph = input.placeholder, pos = input.selectionStart;
    render();
    const again = [...document.querySelectorAll('input[type=search]')].find((i) => i.placeholder === ph);
    if (again) { again.focus(); again.setSelectionRange(pos, pos); }
  }

  // ---------- loading ----------
  async function open(file) {
    const status = $('status');
    status.textContent = `Opening ${file.name}…`;
    status.className = 'status';
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      let files;
      if (/\.(har|json)$/i.test(file.name) && buf[0] !== 0x50) files = new Map([['network.har', buf]]);
      else files = await readZip(buf);
      bundle = P.parseBundle(files);
      if (screenshotUrl) URL.revokeObjectURL(screenshotUrl);
      screenshotUrl = bundle.screenshot ? URL.createObjectURL(new Blob([bundle.screenshot], { type: 'image/png' })) : null;
      Object.assign(ui, { tab: bundle.kind === 'bug report' ? 'report' : 'network', selectedCall: -1, netQuery: '', logQuery: '', evQuery: '', logLevel: 'all', evKind: 'all', netErrors: false });
      const sdk = bundle.creator && bundle.creator.version ? ` · SDK ${bundle.creator.version}` : '';
      status.textContent = `${file.name} · ${bundle.kind}${sdk}`;
      document.body.classList.add('loaded');
      render();
    } catch (e) {
      status.textContent = `Could not open ${file.name}: ${e.message}`;
      status.className = 'status error';
    }
  }

  function init() {
    const input = $('file');
    input.addEventListener('change', () => { if (input.files[0]) open(input.files[0]); input.value = ''; });
    ['dragenter', 'dragover'].forEach((t) => document.addEventListener(t, (e) => { e.preventDefault(); document.body.classList.add('dragging'); }));
    ['dragleave', 'drop'].forEach((t) => document.addEventListener(t, (e) => { e.preventDefault(); if (t === 'drop' || e.target === document.documentElement) document.body.classList.remove('dragging'); }));
    document.addEventListener('drop', (e) => { const f = e.dataTransfer && e.dataTransfer.files[0]; if (f) open(f); });
  }

  document.addEventListener('DOMContentLoaded', init);
})();
