/*
 * Turns the files of a MobileInspect export or bug report into plain objects for the viewer. Pure functions, no DOM,
 * so they run in Node tests too. File formats: see docs/ARCHITECTURE.md (same on Android and iOS).
 */
(function (root) {
  'use strict';

  const KNOWN_FILES = ['report.md', 'report.json', 'screenshot.png', 'network.har', 'console.log', 'events.json', 'device_info.json'];

  function text(bytes) {
    return bytes ? new TextDecoder('utf-8').decode(bytes) : null;
  }

  function json(bytes) {
    const t = text(bytes);
    if (t == null || t.trim() === '') return null;
    try { return JSON.parse(t); } catch (e) { return null; }
  }

  function headerList(list) {
    return Array.isArray(list) ? list.map((h) => ({ name: String(h.name ?? ''), value: String(h.value ?? '') })) : [];
  }

  /** HAR 1.2 (+ MobileInspect `_` fields) -> calls sorted by start time. */
  function parseHar(har) {
    const entries = har && har.log && Array.isArray(har.log.entries) ? har.log.entries : [];
    return entries.map((e, i) => {
      const req = e.request || {};
      const res = e.response || {};
      const content = res.content || {};
      let host = '', path = req.url || '';
      try { const u = new URL(req.url); host = u.host; path = u.pathname + u.search; } catch (err) { /* keep raw */ }
      const status = Number(res.status) || 0;
      const ws = Array.isArray(e._webSocketMessages);
      return {
        index: i,
        start: Date.parse(e.startedDateTime) || 0,
        startedDateTime: e.startedDateTime || '',
        durationMs: Number(e.time) || 0,
        method: req.method || '',
        url: req.url || '',
        host, path,
        status,
        statusText: res.statusText || '',
        isError: status === 0 || status >= 400,
        requestHeaders: headerList(req.headers),
        responseHeaders: headerList(res.headers),
        requestBody: req.postData && typeof req.postData.text === 'string' ? req.postData.text : '',
        requestMime: (req.postData && req.postData.mimeType) || '',
        responseBody: typeof content.text === 'string' ? content.text : '',
        responseEncoding: content.encoding || '',
        responseMime: content.mimeType || '',
        responseSize: Number(content.size ?? res.bodySize) || 0,
        sourceLayer: e._sourceLayer || 'native',
        mockRule: e._mockRule || null,
        graphql: e._graphql && e._graphql.operation ? { operation: e._graphql.operation, type: e._graphql.type || null } : null,
        isWebSocket: ws || e._resourceType === 'websocket',
        messages: ws ? e._webSocketMessages.map((m) => ({
          direction: m.type === 'send' ? 'sent' : 'received',
          time: Math.round(Number(m.time) * 1000) || 0,
          opcode: m.opcode,
          data: typeof m.data === 'string' ? m.data : '',
        })) : [],
        timings: e.timings || null,
      };
    }).sort((a, b) => a.start - b.start || a.index - b.index);
  }

  // "2026-12-06 14:10:59.442 [ERROR] [native] Tag: message"; the tag (no spaces) is optional.
  const LINE = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}) \[([A-Z]+)\] \[([A-Za-z0-9_-]+)\](?: (\S+):)? ?(.*)$/;

  /** console.log -> entries; lines that do not start a new entry (stack traces) belong to the previous one. */
  function parseConsole(t) {
    const out = [];
    if (!t) return out;
    for (const line of t.split(/\r?\n/)) {
      const m = LINE.exec(line);
      if (m) {
        out.push({ time: m[1], level: m[2].toLowerCase(), sourceLayer: m[3], tag: m[4] || '', message: m[5] });
      } else if (out.length) {
        out[out.length - 1].message += '\n' + line;
      } else if (line.trim() !== '') {
        out.push({ time: '', level: 'info', sourceLayer: '', tag: '', message: line });
      }
    }
    return out;
  }

  /** events.json -> events sorted by time. */
  function parseEvents(list) {
    if (!Array.isArray(list)) return [];
    return list.map((e) => ({
      id: String(e.id ?? ''),
      timestamp: Number(e.timestamp) || 0,
      kind: String(e.kind ?? ''),
      name: String(e.name ?? ''),
      sourceLayer: String(e.sourceLayer ?? 'native'),
      details: e.details === undefined ? null : e.details,
    })).sort((a, b) => a.timestamp - b.timestamp);
  }

  /** device_info.json -> sections (object values) plus the flat 0.1 keys as "Summary". */
  function parseDeviceInfo(info) {
    if (!info || typeof info !== 'object') return [];
    const flat = [], sections = [];
    for (const key of Object.keys(info)) {
      const v = info[key];
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        sections.push({ title: key.charAt(0).toUpperCase() + key.slice(1), rows: Object.keys(v).map((k) => [k, String(v[k])]) });
      } else {
        flat.push([key, String(v)]);
      }
    }
    return flat.length ? sections.concat([{ title: 'Summary', rows: flat }]) : sections;
  }

  /**
   * report.md -> blocks for safe rendering (no HTML is ever interpreted):
   * {type:'h1'|'h2'|'p'|'li', spans:[{text, bold}]}
   */
  function parseReportMd(md) {
    const blocks = [];
    if (!md) return blocks;
    const spans = (s) => s.split(/(\*\*[^*]+\*\*)/).filter((x) => x !== '').map((x) =>
      x.startsWith('**') && x.endsWith('**') && x.length > 4 ? { text: x.slice(2, -2), bold: true } : { text: x, bold: false });
    let para = [];
    const flush = () => { if (para.length) { blocks.push({ type: 'p', spans: spans(para.join('\n')) }); para = []; } };
    for (const line of md.split(/\r?\n/)) {
      if (line.startsWith('## ')) { flush(); blocks.push({ type: 'h2', spans: spans(line.slice(3)) }); }
      else if (line.startsWith('# ')) { flush(); blocks.push({ type: 'h1', spans: spans(line.slice(2)) }); }
      else if (line.startsWith('- ')) { flush(); blocks.push({ type: 'li', spans: spans(line.slice(2)) }); }
      else if (line.trim() === '') flush();
      else para.push(line);
    }
    flush();
    return blocks;
  }

  /** Map of zip entries (or a single HAR) -> everything the viewer shows. Unknown files are listed, not opened. */
  function parseBundle(files) {
    const get = (n) => files.get(n) || files.get([...files.keys()].find((k) => k.split('/').pop() === n));
    const reportJson = json(get('report.json'));
    return {
      kind: get('report.md') || reportJson ? 'bug report' : files.size === 1 && get('network.har') ? 'HAR' : 'session export',
      report: { md: text(get('report.md')), blocks: parseReportMd(text(get('report.md'))), json: reportJson },
      screenshot: get('screenshot.png') || null,
      calls: parseHar(json(get('network.har'))),
      logs: parseConsole(text(get('console.log'))),
      events: parseEvents(json(get('events.json'))),
      deviceInfo: parseDeviceInfo(json(get('device_info.json'))),
      otherFiles: [...files.keys()].filter((k) => !KNOWN_FILES.includes(k.split('/').pop())),
      creator: (json(get('network.har')) || {}).log?.creator || null,
    };
  }

  /** JSON pretty-printed with 2 spaces, or null if `s` is not JSON. */
  function prettyJson(s) {
    if (typeof s !== 'string') return null;
    const t = s.trim();
    if (!(t.startsWith('{') || t.startsWith('['))) return null;
    try { return JSON.stringify(JSON.parse(t), null, 2); } catch (e) { return null; }
  }

  const api = { parseHar, parseConsole, parseEvents, parseDeviceInfo, parseReportMd, parseBundle, prettyJson, KNOWN_FILES };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.MIParse = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
