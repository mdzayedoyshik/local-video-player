/* Matroska / WebM embedded subtitle extraction.
 *
 * Streams the file in chunks (never loads it whole), reads the track list, then walks
 * every Cluster and pulls out the blocks that belong to subtitle tracks.
 *
 * Supported subtitle codecs:
 *   S_TEXT/UTF8 (SRT), S_TEXT/ASS, S_TEXT/SSA, S_TEXT/WEBVTT  -> text cues { start, end, html, top }
 *   S_HDMV/PGS (Blu-ray image subs)                            -> image cues { start, end, pgs }
 * Not supported (listed but disabled): S_VOBSUB, S_DVBSUB, S_HDMV/TEXTST, others.
 */
(function (global) {
  "use strict";

  const ID = {
    EBML: 0x1a45dfa3, Segment: 0x18538067,
    Info: 0x1549a966, TimecodeScale: 0x2ad7b1,
    Tracks: 0x1654ae6b, TrackEntry: 0xae, TrackNumber: 0xd7, TrackType: 0x83, CodecID: 0x86,
    CodecPrivate: 0x63a2, Language: 0x22b59c, LanguageBCP47: 0x22b59d, Name: 0x536e,
    FlagDefault: 0x88, FlagForced: 0x55aa, FlagEnabled: 0xb9,
    ContentEncodings: 0x6d80, ContentEncoding: 0x6240, ContentEncodingType: 0x5033,
    ContentCompression: 0x5034, ContentCompAlgo: 0x4254, ContentCompSettings: 0x4255,
    Cluster: 0x1f43b675, Timecode: 0xe7, SimpleBlock: 0xa3, BlockGroup: 0xa0, Block: 0xa1, BlockDuration: 0x9b,
  };
  const CHUNK = 16 * 1024 * 1024;
  const TEXT_CODECS = ["S_TEXT/UTF8", "S_TEXT/ASS", "S_TEXT/SSA", "S_TEXT/WEBVTT", "S_ASS", "S_SSA"];
  const utf8 = new TextDecoder("utf-8");

  // ---------- Chunked reader over a File/Blob ----------
  class Reader {
    constructor(file) { this.file = file; this.buf = null; this.start = 0; this.end = 0; }
    async bytes(pos, len) {
      if (!this.buf || pos < this.start || pos + len > this.end) {
        const end = Math.min(this.file.size, pos + Math.max(len, CHUNK));
        this.buf = new Uint8Array(await this.file.slice(pos, end).arrayBuffer());
        this.start = pos; this.end = end;
      }
      return this.buf.subarray(pos - this.start, Math.min(this.end, pos + len) - this.start);
    }
  }

  // ---------- EBML primitives ----------
  function vint(b, o, keepMarker) {
    const first = b[o];
    if (first === undefined || first === 0) return null;
    let len = 1, mask = 0x80;
    while (!(first & mask)) { len++; mask >>= 1; }
    if (o + len > b.length) return null;
    let val = keepMarker ? first : first & (mask - 1);
    let allOnes = (first & (mask - 1)) === mask - 1;
    for (let i = 1; i < len; i++) {
      val = val * 256 + b[o + i];
      if (b[o + i] !== 0xff) allOnes = false;
    }
    return { val, len, unknown: !keepMarker && allOnes };
  }
  function readUint(b) { let v = 0; for (let i = 0; i < b.length; i++) v = v * 256 + b[i]; return v; }
  function readStr(b) { return utf8.decode(b).replace(/\0+$/, ""); }

  async function header(r, pos, fileSize) {
    if (pos >= fileSize) return null;
    const b = await r.bytes(pos, Math.min(12, fileSize - pos));
    const id = vint(b, 0, true);
    if (!id || id.len > 4) return null;
    const sz = vint(b, id.len, false);
    if (!sz) return null;
    return { id: id.val, size: sz.unknown ? -1 : sz.val, dataStart: pos + id.len + sz.len };
  }

  // Iterate children of an in-memory master element
  function* children(b, start = 0, end = b.length) {
    let o = start;
    while (o < end) {
      const id = vint(b, o, true); if (!id) return;
      const sz = vint(b, o + id.len, false); if (!sz) return;
      const ds = o + id.len + sz.len;
      const size = sz.unknown ? end - ds : sz.val;
      yield { id: id.val, data: b.subarray(ds, Math.min(end, ds + size)) };
      o = ds + size;
    }
  }

  // ---------- Track parsing ----------
  function parseTracks(b) {
    const tracks = [];
    for (const el of children(b)) {
      if (el.id !== ID.TrackEntry) continue;
      const t = { number: 0, type: 0, codec: "", lang: "und", name: "", isDefault: true, forced: false, enabled: true, priv: null, comp: null };
      for (const c of children(el.data)) {
        switch (c.id) {
          case ID.TrackNumber: t.number = readUint(c.data); break;
          case ID.TrackType: t.type = readUint(c.data); break;
          case ID.CodecID: t.codec = readStr(c.data); break;
          case ID.CodecPrivate: t.priv = c.data.slice(); break;
          case ID.Language: if (t.lang === "und") t.lang = readStr(c.data); break;
          case ID.LanguageBCP47: t.lang = readStr(c.data); break;
          case ID.Name: t.name = readStr(c.data); break;
          case ID.FlagDefault: t.isDefault = readUint(c.data) === 1; break;
          case ID.FlagForced: t.forced = readUint(c.data) === 1; break;
          case ID.FlagEnabled: t.enabled = readUint(c.data) === 1; break;
          case ID.ContentEncodings:
            for (const enc of children(c.data)) {
              if (enc.id !== ID.ContentEncoding) continue;
              let type = 0, algo = 0, settings = null, hasComp = false;
              for (const e of children(enc.data)) {
                if (e.id === ID.ContentEncodingType) type = readUint(e.data);
                if (e.id === ID.ContentCompression) {
                  hasComp = true;
                  for (const cc of children(e.data)) {
                    if (cc.id === ID.ContentCompAlgo) algo = readUint(cc.data);
                    if (cc.id === ID.ContentCompSettings) settings = cc.data.slice();
                  }
                }
              }
              if (type === 1) t.encrypted = true;
              else if (hasComp) t.comp = { algo, settings };
            }
            break;
        }
      }
      tracks.push(t);
    }
    return tracks;
  }

  async function inflate(data) {
    const ds = new DecompressionStream("deflate");
    const out = new Response(new Blob([data]).stream().pipeThrough(ds));
    return new Uint8Array(await out.arrayBuffer());
  }

  async function decodePayload(track, data) {
    if (!track.comp) return data;
    if (track.comp.algo === 0) return inflate(data);
    if (track.comp.algo === 3 && track.comp.settings) { // header stripping
      const out = new Uint8Array(track.comp.settings.length + data.length);
      out.set(track.comp.settings); out.set(data, track.comp.settings.length);
      return out;
    }
    throw new Error("Unsupported compression " + track.comp.algo);
  }

  // ---------- PGS (Blu-ray image subtitles) ----------
  function ycbcrToRgba(y, cr, cb, a, hd) {
    const Y = 1.164 * (y - 16);
    let r, g, b;
    if (hd) { r = Y + 1.793 * (cr - 128); g = Y - 0.213 * (cb - 128) - 0.533 * (cr - 128); b = Y + 2.112 * (cb - 128); }
    else { r = Y + 1.596 * (cr - 128); g = Y - 0.392 * (cb - 128) - 0.813 * (cr - 128); b = Y + 2.017 * (cb - 128); }
    const c = (v) => (v < 0 ? 0 : v > 255 ? 255 : v | 0);
    return ((a & 255) << 24 | c(b) << 16 | c(g) << 8 | c(r)) >>> 0; // little-endian RGBA in a Uint32
  }

  // Per-track PGS decoder state; handle(data, time) returns a cue or null.
  function pgsDecoder() {
    const palettes = new Map(), objects = new Map();
    let pcs = null;
    return function handle(d, time) {
      let cue = null;
      for (let o = 0; o + 3 <= d.length;) {
        const type = d[o], len = (d[o + 1] << 8) | d[o + 2];
        const s = d.subarray(o + 3, o + 3 + len);
        o += 3 + len;
        if (type === 0x16 && s.length >= 11) { // PCS
          const p = { vw: (s[0] << 8) | s[1], vh: (s[2] << 8) | s[3], state: s[7], paletteId: s[9], objs: [] };
          if (p.state & 0x80) { objects.clear(); palettes.clear(); } // epoch start
          let k = 11;
          for (let i = 0; i < s[10] && k + 8 <= s.length; i++) {
            const ob = { id: (s[k] << 8) | s[k + 1], forced: !!(s[k + 3] & 0x40), x: (s[k + 4] << 8) | s[k + 5], y: (s[k + 6] << 8) | s[k + 7] };
            const cropped = s[k + 3] & 0x80;
            k += 8;
            if (cropped && k + 8 <= s.length) {
              ob.crop = { x: (s[k] << 8) | s[k + 1], y: (s[k + 2] << 8) | s[k + 3], w: (s[k + 4] << 8) | s[k + 5], h: (s[k + 6] << 8) | s[k + 7] };
              k += 8;
            }
            p.objs.push(ob);
          }
          pcs = p;
        } else if (type === 0x14 && s.length >= 2) { // PDS
          const pal = new Uint32Array(256);
          const hd = !pcs || pcs.vh >= 720;
          for (let k = 2; k + 5 <= s.length; k += 5) pal[s[k]] = ycbcrToRgba(s[k + 1], s[k + 2], s[k + 3], s[k + 4], hd);
          palettes.set(s[0], pal);
        } else if (type === 0x15 && s.length >= 4) { // ODS
          const id = (s[0] << 8) | s[1], seq = s[3];
          if (seq & 0x80) {
            if (s.length < 11) continue;
            objects.set(id, { w: (s[7] << 8) | s[8], h: (s[9] << 8) | s[10], parts: [s.slice(11)] });
          } else if (objects.has(id)) objects.get(id).parts.push(s.slice(4));
        } else if (type === 0x80 && pcs) { // END: compose
          const items = [];
          const pal = palettes.get(pcs.paletteId);
          for (const ob of pcs.objs) {
            const obj = objects.get(ob.id);
            if (!obj || !pal) continue;
            if (obj.parts.length > 1) { // join fragments once
              const total = obj.parts.reduce((n, p) => n + p.length, 0);
              const rle = new Uint8Array(total); let off = 0;
              for (const p of obj.parts) { rle.set(p, off); off += p.length; }
              obj.parts = [rle];
            }
            items.push({ x: ob.x, y: ob.y, w: obj.w, h: obj.h, rle: obj.parts[0], pal, crop: ob.crop, forced: ob.forced });
          }
          cue = { start: time, end: Infinity, pgs: { vw: pcs.vw, vh: pcs.vh, items }, clear: items.length === 0 };
        }
      }
      return cue;
    };
  }

  function decodePgsItem(it) {
    const px = new Uint32Array(it.w * it.h);
    const d = it.rle, pal = it.pal;
    let x = 0, y = 0, i = 0;
    while (i < d.length && y < it.h) {
      let b = d[i++], count = 1, color = b;
      if (b === 0) {
        const f = d[i++];
        if (f === 0) { x = 0; y++; continue; }
        const mode = f & 0xc0;
        if (mode === 0x00) { count = f & 0x3f; color = 0; }
        else if (mode === 0x40) { count = ((f & 0x3f) << 8) | d[i++]; color = 0; }
        else if (mode === 0x80) { count = f & 0x3f; color = d[i++]; }
        else { count = ((f & 0x3f) << 8) | d[i++]; color = d[i++]; }
      }
      const c = pal[color], row = y * it.w;
      for (let k = 0; k < count && x < it.w; k++) px[row + x++] = c;
    }
    return new ImageData(new Uint8ClampedArray(px.buffer), it.w, it.h);
  }

  // ---------- Main scan ----------
  function describe(t) {
    const kind = { "S_TEXT/UTF8": "SRT", "S_TEXT/ASS": "ASS", "S_ASS": "ASS", "S_TEXT/SSA": "SSA", "S_SSA": "SSA",
      "S_TEXT/WEBVTT": "WebVTT", "S_HDMV/PGS": "PGS image", "S_VOBSUB": "VobSub image", "S_DVBSUB": "DVB image" }[t.codec] || t.codec;
    let lang = t.lang && t.lang !== "und" ? t.lang : "";
    try { if (lang) lang = new Intl.DisplayNames(["en"], { type: "language" }).of(lang) || lang; } catch (_) {}
    const bits = [t.name, lang].filter(Boolean);
    const unique = bits.filter((v, i) => bits.findIndex((w) => w.toLowerCase() === v.toLowerCase()) === i);
    return `${unique.join(" · ") || "Track " + t.number} (${kind}${t.forced ? ", forced" : ""})`;
  }

  /**
   * Scan a Matroska file for subtitle tracks.
   * opts.onTracks(info)          once, after the track list is read: { subs: [...], audio: [...], video: [...] }
   * opts.onCues(track)           whenever new cues were appended to track.cues
   * opts.onProgress(fraction)    file read progress
   * Each sub entry: { number, codec, label, lang, isDefault, forced, supported, kind: "text"|"pgs", cues: [] }
   */
  async function extract(file, opts = {}) {
    const { onTracks = () => {}, onCues = () => {}, onProgress = () => {}, signal } = opts;
    const r = new Reader(file);
    const size = file.size;
    let h = await header(r, 0, size);
    if (!h || h.id !== ID.EBML) throw new Error("Not a Matroska/WebM file");
    h = await header(r, h.dataStart + h.size, size);
    if (!h || h.id !== ID.Segment) throw new Error("Matroska segment not found");
    const segEnd = h.size < 0 ? size : Math.min(size, h.dataStart + h.size);

    let pos = h.dataStart, scale = 1e6, clusterTime = 0;
    let subs = null;                 // Map trackNumber -> sub entry
    const dirty = new Set();
    let lastReport = 0, lastProgress = 0;

    const announce = (rawTracks) => {
      subs = new Map();
      const list = [];
      for (const t of rawTracks.filter((t) => t.type === 0x11)) {
        const kind = TEXT_CODECS.includes(t.codec) ? "text" : t.codec === "S_HDMV/PGS" ? "pgs" : null;
        const e = { number: t.number, codec: t.codec, label: describe(t), lang: t.lang, isDefault: t.isDefault, forced: t.forced,
          supported: !!kind && !t.encrypted, kind, cues: [], _raw: t, _pgs: kind === "pgs" ? pgsDecoder() : null, _lastPgs: null };
        list.push(e);
        if (e.supported) subs.set(t.number, e);
      }
      onTracks({
        subs: list,
        audio: rawTracks.filter((t) => t.type === 2).map((t) => ({ codec: t.codec, lang: t.lang, name: t.name })),
        video: rawTracks.filter((t) => t.type === 1).map((t) => ({ codec: t.codec })),
      });
    };

    async function handleBlock(block, duration) {
      const tn = vint(block, 0, false);
      if (!tn) return;
      const e = subs.get(tn.val);
      if (!e) return;
      const o = tn.len;
      const rel = (block[o] << 24 >> 16) | block[o + 1]; // signed int16
      const flags = block[o + 2];
      if ((flags >> 1) & 3) return; // laced subtitle blocks are not used in practice
      let data = block.subarray(o + 3);
      try { data = await decodePayload(e._raw, data); } catch (_) { return; }
      const start = ((clusterTime + rel) * scale) / 1e9;
      const end = duration != null ? start + (duration * scale) / 1e9 : NaN;

      if (e.kind === "pgs") {
        const cue = e._pgs(data, start);
        if (!cue) return;
        if (e._lastPgs && e._lastPgs.end === Infinity) e._lastPgs.end = start;
        if (cue.clear) { e._lastPgs = null; return; }
        if (!isNaN(end) && end > start) cue.end = end;
        e.cues.push(cue);
        e._lastPgs = cue;
      } else {
        let text = utf8.decode(data);
        let conv;
        if (/ASS|SSA/.test(e.codec)) {
          // ReadOrder, Layer, Style, Name, MarginL, MarginR, MarginV, Effect, Text
          const parts = text.split(",");
          text = parts.length > 8 ? parts.slice(8).join(",") : text;
          conv = Subs.assTextToHtml(text);
        } else {
          text = text.replace(/\r\n?/g, "\n").trim();
          conv = text ? Subs.markupToHtml(text) : null;
        }
        if (!conv) return;
        const prev = e.cues[e.cues.length - 1];
        if (prev && isNaN(prev.end)) prev.end = Math.min(start, prev.start + 6);
        e.cues.push({ start, end, html: conv.html, top: conv.top });
      }
      dirty.add(e);
    }

    const flush = (final) => {
      for (const e of dirty) {
        if (final || e.cues.length) {
          // keep sorted for binary search (blocks are almost always already in order)
          for (let i = e.cues.length - 1; i > 0 && e.cues[i].start < e.cues[i - 1].start; i--) {
            const t = e.cues[i]; e.cues[i] = e.cues[i - 1]; e.cues[i - 1] = t;
          }
          onCues(e);
        }
      }
      dirty.clear();
    };

    while (pos < segEnd - 2) {
      if (signal && signal.aborted) throw new DOMException("Cancelled", "AbortError");
      h = await header(r, pos, size);
      if (!h) break;
      const next = h.size < 0 ? -1 : h.dataStart + h.size;

      if (h.id === ID.Cluster) {
        if (!subs) announce([]);
        if (!subs.size) return finish(); // no extractable subtitles: stop reading early
        clusterTime = 0;
        pos = h.dataStart; // descend
        continue;
      }
      if (h.size < 0) break; // unknown-size non-container: cannot continue safely

      switch (h.id) {
        case ID.Info:
          for (const c of children(await r.bytes(h.dataStart, h.size))) if (c.id === ID.TimecodeScale) scale = readUint(c.data);
          break;
        case ID.Tracks:
          announce(parseTracks((await r.bytes(h.dataStart, h.size)).slice()));
          if (!subs.size) return finish();
          break;
        case ID.Timecode:
          clusterTime = readUint(await r.bytes(h.dataStart, h.size));
          break;
        case ID.SimpleBlock: {
          const peek = await r.bytes(h.dataStart, Math.min(h.size, 8));
          const tn = vint(peek, 0, false);
          if (tn && subs && subs.has(tn.val)) await handleBlock((await r.bytes(h.dataStart, h.size)).slice(), null);
          break;
        }
        case ID.BlockGroup: {
          if (!subs || h.size > 8 * 1024 * 1024) break;
          // Peek the Block's track number before reading the whole group
          const peek = await r.bytes(h.dataStart, Math.min(h.size, 16));
          let tn = null;
          const bid = vint(peek, 0, true), bsz = bid && vint(peek, bid.len, false);
          if (bid && bid.val === ID.Block && bsz) tn = vint(peek, bid.len + bsz.len, false);
          if (tn && !subs.has(tn.val)) break;
          const g = await r.bytes(h.dataStart, h.size);
          let block = null, dur = null;
          for (const c of children(g)) {
            if (c.id === ID.Block) block = c.data.slice();
            else if (c.id === ID.BlockDuration) dur = readUint(c.data);
          }
          if (block) await handleBlock(block, dur);
          break;
        }
        default:
          break; // SeekHead, Cues, Tags, Attachments, Chapters, Void, CRC... skipped
      }
      pos = next;

      if (pos - lastProgress > 8 * 1024 * 1024) {
        lastProgress = pos;
        onProgress(pos / size);
        const now = performance.now();
        if (now - lastReport > 400) { lastReport = now; flush(false); }
        await new Promise((res) => setTimeout(res, 0)); // keep UI responsive
      }
    }
    return finish();

    function finish() {
      if (!subs) announce([]);
      for (const e of subs.values()) {
        for (let i = 0; i < e.cues.length; i++) {
          const c = e.cues[i];
          if (!isFinite(c.end) || isNaN(c.end) || c.end <= c.start) {
            const nx = e.cues[i + 1];
            c.end = nx ? Math.min(nx.start, c.start + (e.kind === "pgs" ? 10 : 6)) : c.start + 5;
          }
        }
        e.cues.sort((a, b) => a.start - b.start);
        dirty.add(e);
      }
      flush(true);
      onProgress(1);
      return [...subs.values()];
    }
  }

  function isMatroska(file) {
    return /\.(mkv|mk3d|mka|webm)$/i.test(file.name) || /matroska|webm/.test(file.type);
  }

  global.MKV = { extract, isMatroska, decodePgsItem };
})(window);
