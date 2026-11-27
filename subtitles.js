/* Subtitle decoding and parsing: SRT, WebVTT, ASS/SSA, MicroDVD.
 * Each parser returns cues: { start, end, html, top } sorted by start (seconds). */
(function (global) {
  "use strict";

  // ---------- Text decoding (handles UTF-8, UTF-16 and legacy encodings) ----------
  function decode(buffer) {
    const bytes = new Uint8Array(buffer);
    if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
    if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch (_) {
      // Not valid UTF-8: fall back to Windows-1252 (most common legacy encoding)
      return new TextDecoder("windows-1252").decode(bytes);
    }
  }

  // ---------- Helpers ----------
  function esc(s) {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  const SAFE_COLOR = /^(#[0-9a-f]{3,8}|[a-z]{3,20}|rgba?\([\d\s.,%]+\))$/i;

  // Convert SRT/VTT inline markup into safe HTML (only i/b/u and font color survive).
  function markupToHtml(text) {
    let top = false;
    // ASS-style position tags often found in SRT: {\an8} = top
    text = text.replace(/\{\\an?(\d+)\}/g, (_, n) => {
      if (["7", "8", "9"].includes(n) || n === "6" /* \a6 = top center in legacy */) top = true;
      return "";
    });
    text = text.replace(/\{\\[^}]*\}/g, ""); // other override blocks
    let html = esc(text);
    html = html
      .replace(/&lt;(\/?)(i|b|u)&gt;/gi, "<$1$2>")
      .replace(/&lt;font\s+[^&]*?color=(?:&quot;|')?([^&'\s]+?)(?:&quot;|')?(?:\s[^&]*)?&gt;/gi, (m, c) =>
        SAFE_COLOR.test(c) ? `<span style="color:${c}">` : "<span>")
      .replace(/&lt;\/font&gt;/gi, "</span>")
      // WebVTT voice/class/timestamp tags: drop
      .replace(/&lt;\/?(?:v|c|lang|ruby|rt)(?:[.\s][^&]*)?&gt;/gi, "")
      .replace(/&lt;\d{1,2}:\d{2}(?::\d{2})?[.,]\d{1,3}&gt;/g, "")
      // stray unknown tags like <font> without color
      .replace(/&lt;\/?font[^&]*&gt;/gi, "");
    return { html: balance(html), top };
  }

  // Close any unbalanced i/b/u/span tags so one cue cannot style the next.
  function balance(html) {
    const stack = [];
    html.replace(/<(\/?)(i|b|u|span)\b[^>]*>/gi, (m, close, tag) => {
      tag = tag.toLowerCase();
      if (!close) stack.push(tag);
      else {
        const idx = stack.lastIndexOf(tag);
        if (idx !== -1) stack.splice(idx, 1);
      }
      return m;
    });
    return html + stack.reverse().map((t) => `</${t}>`).join("");
  }

  function parseTimestamp(s) {
    // 01:02:03,456 | 02:03.456 | 1:02:03.45
    const m = s.trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:[.,:](\d{1,3}))?$/);
    if (!m) return NaN;
    const h = +(m[1] || 0), mi = +m[2], se = +m[3];
    const frac = m[4] ? +(m[4] + "00").slice(0, 3) / 1000 : 0;
    return h * 3600 + mi * 60 + se + frac;
  }

  // ---------- SRT & WebVTT ----------
  function parseSrtVtt(text) {
    const cues = [];
    const lines = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n").split("\n");
    const arrow = /^\s*([\d:.,]+)\s*-->\s*([\d:.,]+)/;
    let i = 0;
    while (i < lines.length) {
      const m = lines[i].match(arrow);
      if (!m) {
        // skip VTT NOTE / STYLE / REGION blocks
        if (/^(NOTE|STYLE|REGION)\b/.test(lines[i])) {
          while (i < lines.length && lines[i].trim() !== "") i++;
        }
        i++;
        continue;
      }
      const start = parseTimestamp(m[1]);
      const end = parseTimestamp(m[2]);
      const settings = lines[i].slice(m[0].length);
      i++;
      const body = [];
      while (i < lines.length && lines[i].trim() !== "" && !arrow.test(lines[i])) {
        body.push(lines[i]);
        i++;
      }
      // Drop a trailing numeric index that belongs to the next SRT cue
      if (body.length && /^\d+$/.test(body[body.length - 1].trim()) && i < lines.length && arrow.test(lines[i] || "")) body.pop();
      if (isNaN(start) || isNaN(end) || !body.length) continue;
      const { html, top } = markupToHtml(body.join("\n"));
      const vttTop = /line:\s*([0-9.]+)%/.exec(settings);
      cues.push({ start, end, html, top: top || (vttTop && parseFloat(vttTop[1]) < 40) });
    }
    return cues;
  }

  // Convert one ASS dialogue text field to safe HTML. Returns null for empty/drawing lines.
  function assTextToHtml(t) {
    if (/\{[^}]*\\p[1-9]/.test(t)) return null; // vector drawings
    let top = /\{[^}]*\\an?[789]/.test(t) || /\{[^}]*\\a[567]\b/.test(t);
    // Convert italic/bold overrides into tags, drop all other overrides
    let html = "";
    let italic = false, bold = false;
    const tokens = t.split(/(\{[^}]*\})/);
    for (const tok of tokens) {
      if (tok.startsWith("{") && tok.endsWith("}")) {
        const ib = tok.match(/\\i([01])/);
        const bb = tok.match(/\\b(\d+)/);
        if (ib) {
          const on = ib[1] === "1";
          if (on && !italic) html += "<i>"; else if (!on && italic) html += "</i>";
          italic = on;
        }
        if (bb) {
          const on = bb[1] !== "0";
          if (on && !bold) html += "<b>"; else if (!on && bold) html += "</b>";
          bold = on;
        }
        if (/\\r\b|\\r[}\\]/.test(tok)) {
          if (italic) html += "</i>";
          if (bold) html += "</b>";
          italic = bold = false;
        }
        continue;
      }
      html += esc(tok.replace(/\\[Nn]/g, "\n").replace(/\\h/g, " "));
    }
    if (italic) html += "</i>";
    if (bold) html += "</b>";
    if (!html.replace(/<[^>]+>/g, "").trim()) return null;
    return { html: balance(html), top };
  }

  // ---------- ASS / SSA ----------
  function parseAss(text) {
    const cues = [];
    const lines = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n").split("\n");
    let inEvents = false;
    let format = ["layer", "start", "end", "style", "name", "marginl", "marginr", "marginv", "effect", "text"];
    for (const raw of lines) {
      const line = raw.trim();
      if (/^\[.*\]$/.test(line)) { inEvents = /^\[events\]$/i.test(line); continue; }
      if (!inEvents) continue;
      if (/^format\s*:/i.test(line)) {
        format = line.replace(/^format\s*:/i, "").split(",").map((s) => s.trim().toLowerCase());
        continue;
      }
      if (!/^dialogue\s*:/i.test(line)) continue;
      const rest = line.replace(/^dialogue\s*:/i, "");
      const parts = [];
      let idx = 0;
      for (let f = 0; f < format.length - 1; f++) {
        const comma = rest.indexOf(",", idx);
        if (comma === -1) break;
        parts.push(rest.slice(idx, comma).trim());
        idx = comma + 1;
      }
      parts.push(rest.slice(idx));
      const get = (k) => parts[format.indexOf(k)];
      const start = parseTimestamp(get("start") || "");
      const end = parseTimestamp(get("end") || "");
      let t = get("text") || "";
      if (isNaN(start) || isNaN(end)) continue;

      const conv = assTextToHtml(t);
      if (!conv) continue;
      const { html, top } = conv;
      cues.push({ start, end, html, top });
    }
    // Merge identical simultaneous lines (common with layered karaoke/effects)
    return cues;
  }

  // ---------- MicroDVD (.sub) ----------
  function parseMicroDvd(text, fps) {
    const cues = [];
    const lines = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n").split("\n");
    for (const line of lines) {
      const m = line.match(/^\{(\d+)\}\{(\d+)\}(.*)$/);
      if (!m) continue;
      if (+m[1] === 1 && +m[2] === 1 && /^[\d.]+$/.test(m[3].trim())) { fps = parseFloat(m[3]); continue; }
      let body = m[3].replace(/\{[^}]*\}/g, "").replace(/\|/g, "\n");
      const italic = /\{y:i\}/i.test(m[3]);
      let html = esc(body);
      if (italic) html = `<i>${html}</i>`;
      cues.push({ start: +m[1] / fps, end: +m[2] / fps, html, top: false });
    }
    return cues;
  }

  function parse(text, filename) {
    const name = (filename || "").toLowerCase();
    let cues;
    if (/\.(ass|ssa)$/.test(name) || /^\s*\[script info\]/i.test(text.replace(/^﻿/, ""))) cues = parseAss(text);
    else if (/^\s*\{\d+\}\{\d+\}/m.test(text) && !/-->/.test(text)) cues = parseMicroDvd(text, 23.976);
    else cues = parseSrtVtt(text);
    cues = cues.filter((c) => c.end > c.start).sort((a, b) => a.start - b.start || a.end - b.end);
    // Dedupe exact duplicates
    const out = [];
    for (const c of cues) {
      const p = out[out.length - 1];
      if (p && p.start === c.start && p.end === c.end && p.html === c.html) continue;
      out.push(c);
    }
    return out;
  }

  // Active cues at time t. Uses binary search; cues sorted by start.
  function activeCues(cues, t) {
    let lo = 0, hi = cues.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cues[mid].start <= t) lo = mid + 1; else hi = mid;
    }
    const res = [];
    for (let i = lo - 1, n = 0; i >= 0 && n < 60; i--, n++) {
      if (cues[i].end > t) res.push(cues[i]);
    }
    return res.reverse();
  }

  global.Subs = { decode, parse, activeCues, parseTimestamp, markupToHtml, assTextToHtml };
})(window);
