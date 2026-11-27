(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);

  const stage = $("stage"), video = $("video"), subsEl = $("subs"), osd = $("osd");
  const seekWrap = $("seekWrap"), seekProgress = $("seekProgress"), seekBuffered = $("seekBuffered"),
    seekHandle = $("seekHandle"), seekAB = $("seekAB"), seekPreview = $("seekPreview"),
    seekPreviewTime = $("seekPreviewTime"), thumb = $("thumb");
  const fileVideo = $("fileVideo"), fileSub = $("fileSub");

  const VIDEO_EXT = /\.(mp4|m4v|webm|mkv|mov|ogv|ogg|avi|ts|m2ts|mpg|mpeg|3gp|flv|wmv|mp3|m4a|aac|flac|wav|opus)$/i;
  const SUB_EXT = /\.(srt|vtt|ass|ssa|sub)$/i;
  const SPEEDS = [0.25, 0.5, 0.75, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];

  // ---------------- State ----------------
  const state = {
    playlist: [],          // { file, url, name, subs: [] }
    index: -1,
    tracks: [],            // { name, cues }
    trackIndex: -1,
    subsVisible: true,
    showRemaining: false,
    abA: null, abB: null,
    lastCueKey: "",
    thumbUrl: null,
  };

  const DEFAULT_STYLE = {
    size: 100, bottom: 8, color: "#ffffff", bg: "#000000", bgOp: 0.0,
    font: "system-ui, 'Segoe UI', Roboto, Arial, sans-serif", edge: "outline", bold: false, italic: false,
  };
  const DEFAULT_PREFS = { volume: 1, muted: false, speed: 1, fit: "contain", resume: true, autoNext: true, loop: false };

  const store = {
    get(key, def) {
      try { const v = localStorage.getItem("lvp:" + key); return v == null ? def : JSON.parse(v); } catch (_) { return def; }
    },
    set(key, val) { try { localStorage.setItem("lvp:" + key, JSON.stringify(val)); } catch (_) {} },
  };

  let subStyle = Object.assign({}, DEFAULT_STYLE, store.get("subStyle", {}));
  let prefs = Object.assign({}, DEFAULT_PREFS, store.get("prefs", {}));
  let subDelay = 0; // per video, seconds (positive = subtitles later)
  let subScale = 1; // per video, frame-rate correction (videoTime = cueTime * scale + delay)
  let syncAbort = null;

  // ---------------- Utils ----------------
  function fmt(t) {
    if (!isFinite(t) || t < 0) t = 0;
    const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = Math.floor(t % 60);
    return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(s).padStart(2, "0");
  }
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const baseName = (n) => n.replace(/\.[^.]+$/, "").toLowerCase();
  // Does a subtitle file belong to a video? Exact/prefix name match, same SxxEyy episode, or same title + year.
  function subMatches(subName, videoName) {
    const sb = baseName(subName), vb = baseName(videoName);
    if (sb === vb || sb.startsWith(vb + ".")) return true;
    const ep = (s) => { const m = s.match(/s(\d{1,2})[ ._-]?e(\d{1,3})/i) || s.match(/(\d{1,2})x(\d{2,3})/); return m ? +m[1] + "x" + +m[2] : null; };
    const ve = ep(vb), se = ep(sb);
    if (ve || se) return ve === se && tokens(sb)[0] === tokens(vb)[0];
    const vt = tokens(vb), st = tokens(sb);
    const year = vt.findIndex((t) => /^(19|20)\d\d$/.test(t));
    const n = year > 0 ? year + 1 : Math.min(2, vt.length);
    return n > 0 && vt.slice(0, n).join(" ") === st.slice(0, n).join(" ");
  }
  const tokens = (s) => s.toLowerCase().replace(/\[[^\]]*\]/g, " ").split(/[^a-z0-9\u0980-\u09ff]+/).filter(Boolean);

  let osdTimer;
  function toast(msg, ms = 1200) {
    osd.textContent = msg;
    osd.classList.add("show");
    clearTimeout(osdTimer);
    osdTimer = setTimeout(() => osd.classList.remove("show"), ms);
  }

  // Persistent notice (codec problems etc.)
  function notice(msg) {
    const n = $("notice");
    if (!msg) { n.classList.add("hidden"); return; }
    $("noticeText").textContent = msg;
    n.classList.remove("hidden");
  }

  // ---------------- File loading ----------------
  function handleFiles(fileList) {
    const files = Array.from(fileList);
    const vids = files.filter((f) => VIDEO_EXT.test(f.name) || /^(video|audio)\//.test(f.type));
    const subs = files.filter((f) => SUB_EXT.test(f.name) || (!vids.includes(f) && /\.txt$/i.test(f.name)));
    vids.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

    const startAt = state.playlist.length;
    for (const f of vids) state.playlist.push({ file: f, url: null, name: f.name, subs: [] });

    // Pair subtitles to videos by filename; otherwise attach to the current/first new video.
    const unmatched = [];
    for (const s of subs) {
      const target = state.playlist.find((p) => subMatches(s.name, p.name));
      if (target) target.subs.push(s); else unmatched.push(s);
    }

    if (vids.length && state.index === -1) {
      if (unmatched.length) state.playlist[startAt].subs.push(...unmatched);
      loadIndex(startAt);
    } else if (vids.length && !subs.length) {
      toast(`Added ${vids.length} to playlist`);
      if (video.ended || video.paused && state.index >= 0 && video.currentTime === 0) loadIndex(startAt);
    } else {
      // Subtitles for the currently playing video
      const cur = state.playlist[state.index];
      const forCurrent = unmatched.concat(cur ? subs.filter((s) => cur.subs.includes(s)) : []);
      if (cur) unmatched.forEach((s) => cur.subs.push(s));
      if (forCurrent.length) addSubtitleFiles(forCurrent, true);
      else if (!cur && subs.length) toast("Open a video first");
      if (vids.length) toast(`Added ${vids.length} to playlist`);
    }
    renderPlaylist();
  }

  async function addSubtitleFiles(files, select) {
    let firstNew = -1;
    for (const f of files) {
      try {
        const text = Subs.decode(await f.arrayBuffer());
        const cues = Subs.parse(text, f.name);
        if (!cues.length) { toast(`No subtitles found in ${f.name}`); continue; }
        state.tracks.push({ name: f.name, cues });
        if (firstNew === -1) firstNew = state.tracks.length - 1;
      } catch (e) {
        console.error(e);
        toast(`Could not read ${f.name}`);
      }
    }
    if (firstNew !== -1 && (select || state.trackIndex === -1)) {
      selectTrack(firstNew);
      toast(`Subtitle: ${state.tracks[firstNew].name} (${state.tracks[firstNew].cues.length} lines)`);
    }
    renderTracks();
  }

  function saveResume() {
    const item = state.playlist[state.index];
    if (!item || !prefs.resume || !isFinite(video.duration)) return;
    const key = "pos:" + item.name + ":" + item.file.size;
    const t = video.currentTime;
    if (t > 5 && t < video.duration - 10) store.set(key, t);
    else store.set(key, null);
  }

  function loadIndex(i) {
    if (i < 0 || i >= state.playlist.length) return;
    saveResume();
    const prev = state.playlist[state.index];
    if (prev && prev.url && !prev.isUrl) { URL.revokeObjectURL(prev.url); prev.url = null; }

    state.index = i;
    const item = state.playlist[i];
    item.url = item.isUrl ? item.fileUrl : URL.createObjectURL(item.file);
    state.tracks = [];
    state.mkvAudio = [];
    state.audioPicked = false;
    renderAudio();
    state.trackIndex = -1;
    subDelay = store.get("delay:" + item.name, 0) || 0;
    subScale = store.get("scale:" + item.name, 1) || 1;
    cancelSync();
    $("syncResult").classList.add("hidden");
    clearAB();
    renderSubs(true);

    notice(null);
    state.unsupportedSubs = [];
    video.src = item.url;
    thumbVideo.src = item.url;
    startEmbedded(item);
    document.title = item.name + " - Local Video Player";
    $("title").textContent = item.name;
    stage.classList.remove("empty");

    video.addEventListener("loadedmetadata", function once() {
      video.removeEventListener("loadedmetadata", once);
      const pos = prefs.resume ? store.get("pos:" + item.name + ":" + item.file.size, null) : null;
      if (pos && pos < video.duration - 5) { video.currentTime = pos; toast("Resumed at " + fmt(pos)); }
      video.playbackRate = prefs.speed;
      video.play().catch(() => {});
    });
    video.onerror = () => {
      const codecHint = /\.(mkv|avi|wmv|flv)$/i.test(item.name)
        ? " The video codec inside this file is not supported by the browser." : "";
      toast("Cannot play this file." + codecHint, 4000);
      if (state.badVideo) notice(`Cannot play: ${state.badVideo} video is not supported by this browser. Re-encode to H.264 (see README).`);
      $("title").textContent = item.name + " (unsupported format)";
    };

    if (item.subs.length) addSubtitleFiles(item.subs, true);
    renderTracks();
    renderPlaylist();
    updateSubDelayUI();
  }

  // ---------------- Embedded (MKV) subtitles ----------------
  let embedAbort = null;
  let tracksTimer = null;
  function renderTracksSoon() {
    if (tracksTimer) return;
    tracksTimer = setTimeout(() => { tracksTimer = null; renderTracks(); }, 500);
  }

  const AUDIO_MIME = { A_AC3: 'audio/mp4; codecs="ac-3"', A_EAC3: 'audio/mp4; codecs="ec-3"', A_DTS: 'audio/mp4; codecs="dtsc"',
    "A_DTS/EXPRESS": 'audio/mp4; codecs="dtse"', "A_DTS/LOSSLESS": 'audio/mp4; codecs="dtsl"', A_TRUEHD: 'audio/mp4; codecs="mlpa"' };
  const AUDIO_NAME = { A_AC3: "Dolby Digital (AC3)", A_EAC3: "Dolby Digital Plus (EAC3)", A_DTS: "DTS", "A_DTS/EXPRESS": "DTS Express",
    "A_DTS/LOSSLESS": "DTS-HD MA", A_TRUEHD: "Dolby TrueHD" };
  function warnCodecs(info) {
    const ok = (mime) => { try { return MediaSource.isTypeSupported(mime); } catch (_) { return false; } };
    state.mkvAudio = info.audio.map((a) => Object.assign({}, a, { bad: AUDIO_MIME[a.codec] ? !ok(AUDIO_MIME[a.codec]) : /^A_(DTS|TRUEHD|MLP)/.test(a.codec) }));
    const bad = state.mkvAudio.filter((a) => a.bad);
    const msgs = [];
    if (info.audio.length && bad.length === info.audio.length) {
      msgs.push(`No sound: this file's audio is ${AUDIO_NAME[bad[0].codec] || bad[0].codec}, which this browser cannot decode. Convert the audio to AAC (see README) for sound.`);
    } else if (bad.length && state.mkvAudio[0].bad && !video.audioTracks) {
      msgs.push(`The default audio track (${AUDIO_NAME[bad[0].codec] || bad[0].codec}) cannot be decoded, but another track can. Enable audio track switching to use it (Audio menu).`);
    }
    renderAudio();
    autoPickAudio();
    state.badVideo = null;
    const v = info.video[0];
    if (v && /HEVC/.test(v.codec) && !ok('video/mp4; codecs="hvc1.1.6.L120.90"')) state.badVideo = "HEVC (H.265)";
    if (v && /^V_MS\/VFW|^V_MPEG4\/ISO\/(SP|ASP)|^V_REAL|^V_MPEG2/.test(v.codec)) state.badVideo = v.codec;
    if (state.badVideo) msgs.push(`${state.badVideo} video may not play in this browser (needs hardware decoding).`);
    if (msgs.length) notice(msgs.join("  "));
  }

  function startEmbedded(item) {
    if (embedAbort) { embedAbort.abort(); embedAbort = null; }
    if (!window.MKV || !MKV.isMatroska(item.file)) return;
    const ctl = (embedAbort = new AbortController());
    const idx = state.index;
    const live = () => !ctl.signal.aborted && state.index === idx;
    let entries = [];
    MKV.extract(item.file, {
      signal: ctl.signal,
      onTracks: (info) => {
        if (!live()) return;
        warnCodecs(info);
        state.unsupportedSubs = info.subs.filter((s) => !s.supported).map((s) => s.label);
        entries = info.subs.filter((s) => s.supported).map((s) => ({
          name: s.label, cues: s.cues, embedded: true, kind: s.kind, loading: true, progress: 0,
          isDefault: s.isDefault, forced: s.forced, lang: s.lang || "", src: s,
        }));
        state.tracks.push(...entries);
        if (entries.length) toast(`${entries.length} embedded subtitle track${entries.length > 1 ? "s" : ""} found`, 2000);
        // Auto-select when no external subtitle was supplied for this video
        if (state.trackIndex === -1 && !item.subs.length && entries.length) {
          const full = entries.filter((e) => !e.forced);
          const en = (e) => /^en/i.test(e.lang);
          const pick = full.find((e) => en(e) && e.isDefault) || full.find(en) || full.find((e) => e.isDefault) || full[0] || entries[0];
          selectTrack(state.tracks.indexOf(pick));
        }
        renderTracks();
      },
      onCues: (src) => {
        if (!live()) return;
        const tr = entries.find((e) => e.src === src);
        if (tr && state.tracks[state.trackIndex] === tr) renderSubs(true);
        renderTracksSoon();
      },
      onProgress: (f) => {
        if (!live()) return;
        entries.forEach((e) => (e.progress = f));
        renderTracksSoon();
      },
    }).then(() => {
      if (!live()) return;
      entries.forEach((e) => (e.loading = false));
      renderTracks();
      renderSubs(true);
    }).catch((e) => {
      if (e.name === "AbortError") return;
      console.warn("Embedded subtitle scan failed", e);
      entries.forEach((t) => (t.loading = false));
      renderTracks();
    });
  }

  // PGS (image) subtitle rendering
  const pgsCanvas = $("pgs");
  const pgsCtx = pgsCanvas.getContext("2d");
  const pgsCache = new Map(); // item -> ImageData (small LRU)
  function pgsImage(it) {
    let img = pgsCache.get(it);
    if (!img) {
      img = MKV.decodePgsItem(it);
      pgsCache.set(it, img);
      if (pgsCache.size > 12) pgsCache.delete(pgsCache.keys().next().value);
    }
    return img;
  }
  function layoutPgs(vw, vh) {
    const W = stage.clientWidth, H = stage.clientHeight;
    const iw = video.videoWidth || vw, ih = video.videoHeight || vh;
    let w, h;
    if (prefs.fit === "fill") { w = W; h = H; }
    else { const s = prefs.fit === "cover" ? Math.max(W / iw, H / ih) : Math.min(W / iw, H / ih); w = iw * s; h = ih * s; }
    Object.assign(pgsCanvas.style, {
      left: (W - w) / 2 + "px", top: (H - h) / 2 + "px", width: w + "px", height: h + "px",
      transform: `translateY(${(-(subStyle.bottom - DEFAULT_STYLE.bottom) / 100) * h}px) scale(${subStyle.size / 100})`,
    });
  }
  function drawPgs(active) {
    if (!active.length) { pgsCanvas.classList.add("hidden"); return; }
    const { vw, vh } = active[active.length - 1].pgs;
    if (pgsCanvas.width !== vw || pgsCanvas.height !== vh) { pgsCanvas.width = vw; pgsCanvas.height = vh; }
    pgsCtx.clearRect(0, 0, vw, vh);
    for (const c of active) {
      for (const it of c.pgs.items) {
        const img = pgsImage(it);
        if (it.crop) pgsCtx.putImageData(img, it.x - it.crop.x, it.y - it.crop.y, it.crop.x, it.crop.y, it.crop.w, it.crop.h);
        else pgsCtx.putImageData(img, it.x, it.y);
      }
    }
    layoutPgs(vw, vh);
    pgsCanvas.classList.remove("hidden");
  }

  // ---------------- Audio tracks (dual audio) ----------------
  const AUDIO_SHORT = { A_AAC: "AAC", A_AC3: "AC3", A_EAC3: "EAC3", A_DTS: "DTS", A_OPUS: "Opus", A_VORBIS: "Vorbis",
    A_FLAC: "FLAC", "A_MPEG/L3": "MP3", A_TRUEHD: "TrueHD", "A_PCM/INT/LIT": "PCM" };
  const FLAG_URL = "brave://flags/#enable-experimental-web-platform-features";
  const langName = (code) => {
    if (!code || code === "und") return "";
    try { return new Intl.DisplayNames(["en"], { type: "language" }).of(code) || code; } catch (_) { return code; }
  };
  // Rows for the audio menu. Undecodable tracks (e.g. EAC3) are dropped by the browser from
  // video.audioTracks, so pair the browser's tracks with the file's *decodable* tracks in order.
  function audioList() {
    const at = video.audioTracks && video.audioTracks.length ? video.audioTracks : null;
    const mk = state.mkvAudio || [];
    const good = mk.filter((m) => !m.bad);
    const useMk = mk.length && (!at || good.length === at.length);
    const row = (t, m, apiIndex) => {
      m = m || {};
      const lang = (t && t.language) || m.lang || "";
      const parts = [m.name || (t && !/handler/i.test(t.label) ? t.label : ""), langName(lang)].filter(Boolean);
      const uniq = parts.filter((v, k) => parts.findIndex((w) => w.toLowerCase() === v.toLowerCase()) === k);
      return {
        i: apiIndex, lang, bad: !!m.bad,
        enabled: t ? t.enabled : apiIndex === 0,
        label: (uniq.join(" \u00b7 ") || "Track") + (m.codec ? ` (${AUDIO_SHORT[m.codec] || m.codec.replace(/^A_/, "")})` : ""),
      };
    };
    const out = [];
    if (useMk) {
      let k = 0;
      for (const m of mk) out.push(m.bad ? row(null, m, -1) : row(at ? at[k] : null, m, k++));
      if (!at) { const first = out.find((r) => !r.bad); out.forEach((r) => (r.enabled = r === first)); }
    } else if (at) {
      for (let k = 0; k < at.length; k++) out.push(row(at[k], null, k));
    }
    out.forEach((r, n) => { if (r.label.startsWith("Track")) r.label = r.label.replace(/^Track/, "Track " + (n + 1)); });
    return out;
  }
  function renderAudio() {
    const list = audioList();
    $("btnAudio").classList.toggle("hidden", list.length < 2);
    const box = $("audioList");
    box.innerHTML = "";
    const api = !!(video.audioTracks && video.audioTracks.length);
    for (const a of list) {
      const d = document.createElement("div");
      d.className = "track" + (a.enabled ? " on" : "") + (a.bad || !api ? " disabled" : "");
      d.innerHTML = `<span class="dot"></span><span class="name"></span><span class="meta"></span>`;
      d.querySelector(".name").textContent = a.label;
      d.querySelector(".meta").textContent = a.bad ? "can't decode" : "";
      if (api && !a.bad && a.i >= 0) d.onclick = () => selectAudio(a.i, true);
      box.appendChild(d);
    }
    $("audioFlagHelp").classList.toggle("hidden", api || list.length < 2);
  }
  function selectAudio(i, user) {
    const at = video.audioTracks;
    if (!at || !at[i]) return;
    for (let k = 0; k < at.length; k++) at[k].enabled = k === i;
    if (!video.paused) video.currentTime = video.currentTime; // flush so the switch is immediate
    const a = audioList().find((r) => r.i === i) || { label: "Track " + (i + 1), lang: "" };
    if (user) { prefs.audioLang = a.lang || ""; store.set("prefs", prefs); }
    renderAudio();
    toast("Audio: " + a.label);
  }
  function cycleAudio() {
    const list = audioList().filter((a) => !a.bad);
    if (list.length < 2) return toast("Only one audio track");
    if (!video.audioTracks) { togglePanel("audioPanel"); return; }
    const cur = list.findIndex((a) => a.enabled);
    selectAudio(list[(cur + 1) % list.length].i, true);
  }
  // Choose the best audio track once per video: preferred language, else first decodable track.
  function autoPickAudio() {
    const at = video.audioTracks;
    if (state.audioPicked || !at || (at.length < 2 && !(state.mkvAudio || []).some((m) => m.bad))) return;
    const list = audioList();
    if (state.mkvAudio.length && state.mkvAudio.filter((m) => !m.bad).length !== at.length) return;
    state.audioPicked = true;
    const dropped = list.filter((a) => a.bad);
    if (dropped.length) toast(`${dropped.map((a) => a.label).join(", ")} can't be decoded by the browser; using another audio track`, 3500);
    const good = list.filter((a) => !a.bad);
    if (!good.length) return;
    const pref = prefs.audioLang && good.find((a) => a.lang && a.lang.slice(0, 2) === prefs.audioLang.slice(0, 2));
    const cur = list.find((a) => a.enabled);
    const target = pref || (cur && !cur.bad ? cur : good[0]);
    if (target && (!cur || target.i !== cur.i)) {
      selectAudio(target.i, false);

    }
  }
  if (video.audioTracks) {
    video.audioTracks.addEventListener("addtrack", () => { renderAudio(); autoPickAudio(); });
    video.audioTracks.addEventListener("change", renderAudio);
  }

  // ---------------- Open by file:// URL (default player / opened from the browser) ----------------
  class UrlFile {
    constructor(url, name, size) { this.url = url; this.name = name; this.size = size; this.type = ""; this.isUrl = true; }
    slice(a = 0, b = this.size) {
      const url = this.url, end = Math.min(b, this.size);
      return {
        arrayBuffer: async () => {
          if (end <= a) return new ArrayBuffer(0);
          const buf = await (await fetch(url, { headers: { Range: `bytes=${a}-${end - 1}` } })).arrayBuffer();
          return buf.byteLength > end - a ? buf.slice(0, end - a) : buf;
        },
      };
    }
    async arrayBuffer() { return (await fetch(this.url)).arrayBuffer(); }
  }

  async function listDir(dirUrl) {
    const html = await (await fetch(dirUrl)).text();
    const rows = [];
    const re = /addRow\("((?:[^"\\]|\\.)*)","((?:[^"\\]|\\.)*)",(\d),(\d+)/g;
    let m;
    while ((m = re.exec(html))) {
      try { rows.push({ name: JSON.parse(`"${m[1]}"`), href: JSON.parse(`"${m[2]}"`), isDir: m[3] === "1", size: +m[4] }); } catch (_) {}
    }
    return rows;
  }

  async function probeSize(url) { // file:// gives no Content-Length; find the size with 1-byte range reads
    const has = async (pos) => (await (await fetch(url, { headers: { Range: `bytes=${pos}-${pos}` } })).arrayBuffer()).byteLength > 0;
    let lo = 0, hi = 1;
    while (await has(hi)) { lo = hi; hi *= 2; if (hi > 2 ** 46) break; }
    while (hi - lo > 1) { const mid = Math.floor((lo + hi) / 2); if (await has(mid)) lo = mid; else hi = mid; }
    return lo + 1;
  }

  async function openFileUrls(urls) {
    const access = await new Promise((r) => {
      try { chrome.extension.isAllowedFileSchemeAccess(r); } catch (_) { r(false); }
    });
    if (!access) {
      stage.classList.remove("empty");
      $("title").textContent = decodeURIComponent(urls[0].split("/").pop());
      notice('To open files directly, allow file access: brave://extensions \u2192 Local Video Player \u2192 Details \u2192 turn on "Allow access to file URLs", then reopen the file.');
      return;
    }
    const first = urls[0];
    const dir = first.slice(0, first.lastIndexOf("/") + 1);
    let entries = [];
    try { entries = await listDir(dir); } catch (_) {}
    const nameOf = (u) => decodeURIComponent(u.slice(u.lastIndexOf("/") + 1));
    const natural = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true });

    let vids;
    if (urls.length === 1) {
      // queue the whole folder (next episode etc.), starting at the opened file
      vids = entries.filter((e) => !e.isDir && VIDEO_EXT.test(e.name)).map((e) => ({ name: e.name, url: dir + e.href, size: e.size })).sort(natural);
      if (!vids.some((v) => v.name === nameOf(first))) vids = [{ name: nameOf(first), url: first }];
    } else {
      vids = urls.map((u) => ({ name: nameOf(u), url: u, size: (entries.find((e) => e.name === nameOf(u)) || {}).size }));
    }
    const subs = entries.filter((e) => !e.isDir && SUB_EXT.test(e.name));
    const items = [];
    for (const v of vids) {
      const size = v.size || (await probeSize(v.url));
      let matched = subs.filter((s) => subMatches(s.name, v.name));
      if (!matched.length && vids.length === 1) matched = subs; // single movie in folder: offer every subtitle there
      items.push({
        file: new UrlFile(v.url, v.name, size), name: v.name, isUrl: true, fileUrl: v.url,
        subs: matched.map((s) => new UrlFile(dir + s.href, s.name, s.size)),
      });
    }
    const startAt = state.playlist.length;
    state.playlist.push(...items);
    const target = Math.max(0, items.findIndex((it) => it.name === nameOf(first)));
    loadIndex(startAt + target);
  }

  // ---------------- Subtitles ----------------
  function selectTrack(i) {
    state.trackIndex = i;
    state.subsVisible = i !== -1;
    $("btnCC").classList.toggle("active", state.subsVisible);
    renderSubs(true);
    renderTracks();
  }

  function renderSubs(force) {
    const track = state.tracks[state.trackIndex];
    if (!track || !state.subsVisible) {
      if (state.lastCueKey !== "") { subsEl.innerHTML = ""; state.lastCueKey = ""; }
      pgsCanvas.classList.add("hidden");
      return;
    }
    const t = (video.currentTime - subDelay) / subScale;
    const active = Subs.activeCues(track.cues, t);
    const key = track.kind + ":" + active.map((c) => c.start + "|" + c.end).join(",");
    if (!force && key === state.lastCueKey) return;
    state.lastCueKey = key;
    subsEl.innerHTML = "";
    if (track.kind === "pgs") { drawPgs(active); return; }
    pgsCanvas.classList.add("hidden");
    const top = active.some((c) => c.top);
    subsEl.style.top = top ? "6%" : "";
    subsEl.style.bottom = top ? "auto" : "";
    for (const c of active) {
      const wrap = document.createElement("div");
      const span = document.createElement("span");
      span.className = "cue";
      span.innerHTML = c.html; // sanitized by parser (only i/b/u/span[color])
      wrap.appendChild(span);
      subsEl.appendChild(wrap);
    }
    applySubStyle();
  }

  function hexToRgba(hex, a) {
    const n = parseInt(hex.slice(1), 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
  }

  function applySubStyle() {
    stage.style.setProperty("--sub-size", subStyle.size);
    stage.style.setProperty("--sub-bottom", subStyle.bottom);
    const edges = {
      outline: "-1.5px -1.5px 0 #000, 1.5px -1.5px 0 #000, -1.5px 1.5px 0 #000, 1.5px 1.5px 0 #000, 0 0 4px #000, 0 2px 3px #000",
      shadow: "2px 2px 4px rgba(0,0,0,.95), 0 0 2px #000",
      raised: "1px 1px 0 #222, 2px 2px 0 #111, 3px 3px 2px rgba(0,0,0,.6)",
      none: "none",
    };
    for (const el of subsEl.querySelectorAll(".cue")) {
      el.style.color = subStyle.color;
      el.style.background = hexToRgba(subStyle.bg, subStyle.bgOp);
      el.style.fontFamily = subStyle.font;
      el.style.fontWeight = subStyle.bold ? "700" : "500";
      el.style.fontStyle = subStyle.italic ? "italic" : "normal";
      el.style.textShadow = edges[subStyle.edge] || edges.outline;
    }
  }

  function setSubStyle(patch, msg) {
    Object.assign(subStyle, patch);
    store.set("subStyle", subStyle);
    applySubStyle();
    if (state.tracks[state.trackIndex]?.kind === "pgs") renderSubs(true);
    syncStyleUI();
    if (msg) toast(msg);
  }

  function setDelay(d) {
    subDelay = Math.round(d * 1000) / 1000;
    const item = state.playlist[state.index];
    if (item) store.set("delay:" + item.name, subDelay || null);
    updateSubDelayUI();
    renderSubs(true);
    toast(`Subtitle delay: ${subDelay > 0 ? "+" : ""}${Math.round(subDelay * 1000)} ms`);
  }
  function updateSubDelayUI() { $("subDelay").value = subDelay.toFixed(2); }

  // ---------------- Auto sync ----------------
  function cancelSync() {
    if (syncAbort) syncAbort.abort();
  }

  async function autoSync() {
    const item = state.playlist[state.index];
    const track = state.tracks[state.trackIndex];
    if (!item) return toast("Open a video first");
    if (!track) return toast("Load and select a subtitle first");
    if (track.loading) return toast(`Embedded subtitles still loading (${Math.round((track.progress || 0) * 100)}%), try again in a moment`, 2500);
    if (syncAbort) return;
    if ($("ccPanel").classList.contains("hidden")) togglePanel("ccPanel");

    const btn = $("btnAutoSync"), status = $("syncStatus"), result = $("syncResult");
    btn.disabled = true;
    status.classList.remove("hidden");
    result.classList.add("hidden");
    syncAbort = new AbortController();
    const prev = { delay: subDelay, scale: subScale };
    const syncedIndex = state.index;
    try {
      const res = await SubSync.run({
        file: item.file, url: item.url, duration: video.duration, cues: track.cues, signal: syncAbort.signal,
        onProgress: (msg, frac) => { $("syncMsg").textContent = msg; $("syncFill").style.width = Math.round(frac * 100) + "%"; },
      });
      if (state.index !== syncedIndex) return;
      subScale = res.scale;
      store.set("scale:" + item.name, subScale === 1 ? null : subScale);
      setDelay(res.offset);
      const pct = Math.round(res.confidence * 100);
      const level = res.confidence >= 0.35 ? "High" : res.confidence >= 0.15 ? "Medium" : "Low";
      const shift = `${res.offset > 0 ? "+" : ""}${res.offset.toFixed(2)}s`;
      const scaleTxt = res.scale !== 1 ? `<br>Frame-rate fix applied (x${res.scale.toFixed(4)})` : "";
      const warn = level === "Low" || res.atLimit
        ? "<br>Result looks uncertain. Check a few lines and fine-tune with G / H, or undo." : "";
      result.className = level === "Low" || res.atLimit ? "low" : "";
      result.innerHTML = `<b>Synced:</b> shifted ${shift}${scaleTxt}<br>Confidence: ${level} (${pct}%) &middot; ${res.method}${warn}
        <div class="acts"><button id="btnSyncUndo">Undo</button></div>`;
      $("btnSyncUndo").onclick = () => {
        subScale = prev.scale;
        store.set("scale:" + item.name, subScale === 1 ? null : subScale);
        setDelay(prev.delay);
        result.classList.add("hidden");
        toast("Sync undone");
      };
      toast(`Auto synced: ${shift} (${level.toLowerCase()} confidence)`);
    } catch (e) {
      if (e.name === "AbortError") toast("Sync cancelled");
      else {
        console.error(e);
        result.className = "low";
        result.textContent = "Auto sync failed: " + (e.message || e);
        toast("Auto sync failed");
      }
    } finally {
      btn.disabled = false;
      status.classList.add("hidden");
      $("syncFill").style.width = "0";
      syncAbort = null;
    }
  }

  function jumpCue(dir) {
    const track = state.tracks[state.trackIndex];
    if (!track) return toast("No subtitle loaded");
    const t = (video.currentTime - subDelay) / subScale;
    let target;
    if (dir > 0) target = track.cues.find((c) => c.start > t + 0.05);
    else {
      const prev = track.cues.filter((c) => c.start < t - 0.6);
      target = prev[prev.length - 1];
    }
    if (target) { video.currentTime = Math.max(0, target.start * subScale + subDelay); renderSubs(true); }
  }

  function renderTracks() {
    const list = $("trackList");
    list.innerHTML = "";
    const mk = (i, name, meta) => {
      const d = document.createElement("div");
      d.className = "track" + (state.trackIndex === i ? " on" : "");
      d.innerHTML = `<span class="dot"></span><span class="name"></span><span class="meta"></span>`;
      d.querySelector(".name").textContent = name;
      d.querySelector(".meta").textContent = meta || "";
      d.onclick = () => selectTrack(i);
      if (i >= 0) {
        const rm = document.createElement("span");
        rm.className = "rm"; rm.textContent = "×"; rm.title = "Remove";
        rm.onclick = (e) => {
          e.stopPropagation();
          state.tracks.splice(i, 1);
          if (state.trackIndex === i) selectTrack(state.tracks.length ? 0 : -1);
          else if (state.trackIndex > i) state.trackIndex--;
          renderTracks();
        };
        d.appendChild(rm);
      }
      list.appendChild(d);
    };
    mk(-1, "Off");
    state.tracks.forEach((t, i) => {
      const unit = t.kind === "pgs" ? " images" : " lines";
      let meta = t.cues.length + unit;
      if (t.embedded) meta += t.loading ? ` \u00b7 reading ${Math.round((t.progress || 0) * 100)}%` : " \u00b7 embedded";
      mk(i, t.name, meta);
    });
    for (const label of state.unsupportedSubs || []) {
      const d = document.createElement("div");
      d.className = "track disabled";
      d.title = "Image subtitles in this format cannot be displayed";
      d.innerHTML = `<span class="dot"></span><span class="name"></span><span class="meta">not supported</span>`;
      d.querySelector(".name").textContent = label;
      list.appendChild(d);
    }
  }

  // ---------------- Playback ----------------
  function togglePlay() {
    if (state.index === -1) return fileVideo.click();
    if (video.paused || video.ended) video.play().catch(() => {}); else video.pause();
    const big = $("bigPlay");
    big.innerHTML = video.paused
      ? '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M6 19h4V5H6zm8-14v14h4V5z"/></svg>'
      : '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M8 5v14l11-7z"/></svg>';
    big.classList.remove("hidden");
    big.style.animation = "none"; void big.offsetWidth; big.style.animation = "";
  }

  function seekBy(s) {
    if (!isFinite(video.duration)) return;
    video.currentTime = clamp(video.currentTime + s, 0, video.duration);
    toast((s > 0 ? "+" : "") + s + "s  " + fmt(video.currentTime));
  }

  function frameStep(dir) {
    video.pause();
    video.currentTime = clamp(video.currentTime + dir / 30, 0, video.duration || 0);
  }

  function setSpeed(r) {
    r = clamp(Math.round(r * 100) / 100, 0.1, 4);
    video.playbackRate = r;
    prefs.speed = r; store.set("prefs", prefs);
    $("speedVal").textContent = r + "x";
    for (const b of $("speedChips").children) b.classList.toggle("on", +b.dataset.speed === r);
    toast("Speed " + r + "x");
  }
  function stepSpeed(dir) {
    const cur = video.playbackRate;
    const next = dir > 0 ? SPEEDS.find((s) => s > cur + 0.001) : [...SPEEDS].reverse().find((s) => s < cur - 0.001);
    if (next) setSpeed(next);
  }

  // Volume with boost above 100% via Web Audio
  let audioCtx = null, gainNode = null;
  function ensureAudioGraph() {
    if (audioCtx) return;
    try {
      audioCtx = new AudioContext();
      const src = audioCtx.createMediaElementSource(video);
      gainNode = audioCtx.createGain();
      src.connect(gainNode).connect(audioCtx.destination);
    } catch (e) { console.warn("Volume boost unavailable", e); audioCtx = null; }
  }
  function setVolume(v, silent) {
    v = clamp(Math.round(v * 100) / 100, 0, 2);
    prefs.volume = v; store.set("prefs", prefs);
    if (v > 1) ensureAudioGraph();
    if (gainNode) { video.volume = Math.min(1, v); gainNode.gain.value = v > 1 ? v : 1; if (audioCtx.state === "suspended") audioCtx.resume(); }
    else video.volume = Math.min(1, v);
    if (v > 0 && video.muted) setMuted(false, true);
    $("volume").value = v;
    $("volLabel").textContent = Math.round(v * 100) + "%";
    $("volLabel").classList.toggle("boost", v > 1);
    updateVolIcon();
    if (!silent) toast("Volume " + Math.round(v * 100) + "%" + (v > 1 ? " (boost)" : ""));
  }
  function setMuted(m, silent) {
    video.muted = m;
    prefs.muted = m; store.set("prefs", prefs);
    updateVolIcon();
    if (!silent) toast(m ? "Muted" : "Unmuted");
  }
  function updateVolIcon() {
    const muted = video.muted || prefs.volume === 0;
    $("icoVol").classList.toggle("hidden", muted);
    $("icoMute").classList.toggle("hidden", !muted);
  }

  function setFit(f) {
    prefs.fit = f; store.set("prefs", prefs);
    video.style.objectFit = f;
    renderSubs(true);
    for (const b of $("fitChips").children) b.classList.toggle("on", b.dataset.fit === f);
  }

  function toggleFullscreen() {
    if (document.fullscreenElement) document.exitFullscreen();
    else stage.requestFullscreen().catch(() => {});
  }

  async function togglePip() {
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else { await video.requestPictureInPicture(); toast("PiP: custom subtitles show only in the main window"); }
    } catch (e) { toast("Picture in picture unavailable"); }
  }

  // A-B loop
  function clearAB() { state.abA = state.abB = null; updateAB(); }
  function cycleAB() {
    if (state.abA == null) { state.abA = video.currentTime; toast("Loop A: " + fmt(state.abA)); }
    else if (state.abB == null) {
      if (video.currentTime <= state.abA) { toast("B must be after A"); return; }
      state.abB = video.currentTime; toast(`Looping ${fmt(state.abA)} to ${fmt(state.abB)}`);
    } else { clearAB(); toast("A-B loop off"); }
    updateAB();
  }
  function updateAB() {
    const btn = $("btnAB");
    btn.textContent = state.abA == null ? "Set A" : state.abB == null ? "Set B" : "Clear A-B";
    btn.classList.toggle("on", state.abA != null);
    const d = video.duration;
    if (state.abA != null && isFinite(d)) {
      const b = state.abB != null ? state.abB : video.currentTime;
      seekAB.style.display = "block";
      seekAB.style.left = (state.abA / d) * 100 + "%";
      seekAB.style.width = Math.max(0.3, ((b - state.abA) / d) * 100) + "%";
    } else seekAB.style.display = "none";
  }

  function setLoop(on) {
    prefs.loop = on; store.set("prefs", prefs);
    video.loop = on;
    $("btnLoop").textContent = "Loop file: " + (on ? "on" : "off");
    $("btnLoop").classList.toggle("on", on);
  }

  function screenshot() {
    if (!video.videoWidth) return;
    const c = document.createElement("canvas");
    c.width = video.videoWidth; c.height = video.videoHeight;
    c.getContext("2d").drawImage(video, 0, 0);
    try { c.getContext("2d").getImageData(0, 0, 1, 1); } catch (_) { toast("Screenshot blocked by the browser for this file"); return; }
    c.toBlob((blob) => {
      const a = document.createElement("a");
      const name = (state.playlist[state.index]?.name || "video").replace(/\.[^.]+$/, "");
      a.href = URL.createObjectURL(blob);
      a.download = `${name}_${fmt(video.currentTime).replace(/:/g, "-")}.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      toast("Screenshot saved");
    }, "image/png");
  }

  function applyFilters() {
    const b = $("fBright").value, c = $("fContrast").value, s = $("fSat").value;
    video.style.filter = `brightness(${b}%) contrast(${c}%) saturate(${s}%)`;
  }

  // ---------------- Seek bar + thumbnail preview ----------------
  const thumbVideo = document.createElement("video");
  thumbVideo.muted = true; thumbVideo.preload = "auto";
  const thumbCtx = thumb.getContext("2d");
  let thumbPending = null, thumbBusy = false;
  thumbVideo.addEventListener("seeked", () => {
    if (thumbVideo.videoWidth) {
      thumb.classList.remove("none");
      const ar = thumbVideo.videoWidth / thumbVideo.videoHeight;
      thumb.height = Math.round(thumb.width / ar);
      thumbCtx.drawImage(thumbVideo, 0, 0, thumb.width, thumb.height);
    }
    thumbBusy = false;
    if (thumbPending != null) { const t = thumbPending; thumbPending = null; requestThumb(t); }
  });
  thumbVideo.addEventListener("error", () => thumb.classList.add("none"));
  function requestThumb(t) {
    if (thumbBusy) { thumbPending = t; return; }
    thumbBusy = true;
    try { thumbVideo.currentTime = t; } catch (_) { thumbBusy = false; }
  }

  function posToTime(clientX) {
    const r = seekWrap.getBoundingClientRect();
    return clamp((clientX - r.left) / r.width, 0, 1) * (video.duration || 0);
  }
  let dragging = false;
  seekWrap.addEventListener("pointerdown", (e) => {
    if (!isFinite(video.duration)) return;
    dragging = true; seekWrap.classList.add("dragging");
    seekWrap.setPointerCapture(e.pointerId);
    video.currentTime = posToTime(e.clientX);
  });
  seekWrap.addEventListener("pointermove", (e) => {
    if (!isFinite(video.duration)) return;
    const t = posToTime(e.clientX);
    const r = seekWrap.getBoundingClientRect();
    const x = clamp(e.clientX - r.left, 100, r.width - 100);
    seekPreview.style.left = x + "px";
    seekPreview.classList.remove("hidden");
    seekPreviewTime.textContent = fmt(t);
    requestThumb(t);
    if (dragging) video.currentTime = t;
  });
  seekWrap.addEventListener("pointerup", () => { dragging = false; seekWrap.classList.remove("dragging"); });
  seekWrap.addEventListener("pointerleave", () => { if (!dragging) seekPreview.classList.add("hidden"); });

  function updateProgress() {
    const d = video.duration, t = video.currentTime;
    const p = isFinite(d) && d > 0 ? (t / d) * 100 : 0;
    seekProgress.style.width = p + "%";
    seekHandle.style.left = p + "%";
    $("cur").textContent = state.showRemaining && isFinite(d) ? "-" + fmt(d - t) : fmt(t);
    $("dur").textContent = fmt(d);
    if (video.buffered.length && isFinite(d)) seekBuffered.style.width = (video.buffered.end(video.buffered.length - 1) / d) * 100 + "%";
  }

  // Smooth subtitle + progress updates
  function tick() {
    if (!video.paused) {
      renderSubs(false);
      updateProgress();
      if (state.abA != null && state.abB != null && video.currentTime >= state.abB) video.currentTime = state.abA;
      if (state.abA != null && state.abB == null) updateAB();
    }
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);

  // ---------------- UI auto-hide ----------------
  let hideTimer;
  function showUI() {
    stage.classList.remove("hide-ui");
    subsEl.classList.add("lift");
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      const panelOpen = !$("ccPanel").classList.contains("hidden") || !$("setPanel").classList.contains("hidden");
      if (!video.paused && !panelOpen && !dragging && !stage.matches(":has(#controls:hover)")) {
        stage.classList.add("hide-ui");
        subsEl.classList.remove("lift");
      }
    }, 2500);
  }
  stage.addEventListener("mousemove", showUI);
  stage.addEventListener("mouseleave", () => { if (!video.paused) { stage.classList.add("hide-ui"); subsEl.classList.remove("lift"); } });

  // ---------------- Panels ----------------
  function togglePanel(id) {
    for (const p of ["ccPanel", "setPanel", "audioPanel"]) if (p !== id) $(p).classList.add("hidden");
    $(id).classList.toggle("hidden");
    showUI();
  }
  function closePanels() {
    $("ccPanel").classList.add("hidden");
    $("setPanel").classList.add("hidden");
    $("audioPanel").classList.add("hidden");
  }

  function renderPlaylist() {
    const ol = $("plItems");
    ol.innerHTML = "";
    state.playlist.forEach((p, i) => {
      const li = document.createElement("li");
      li.className = i === state.index ? "on" : "";
      li.innerHTML = `<span class="n">${i + 1}</span><span class="name"></span><span class="rm" title="Remove">×</span>`;
      li.querySelector(".name").textContent = p.name + (p.subs.length ? "  \u{1F4AC}" : "");
      li.onclick = () => loadIndex(i);
      li.querySelector(".rm").onclick = (e) => {
        e.stopPropagation();
        if (i === state.index) return toast("Cannot remove the playing video");
        state.playlist.splice(i, 1);
        if (i < state.index) state.index--;
        renderPlaylist();
      };
      ol.appendChild(li);
    });
  }

  function syncStyleUI() {
    $("subSize").value = subStyle.size; $("subSizeVal").textContent = subStyle.size + "%";
    $("subPos").value = subStyle.bottom; $("subPosVal").textContent = subStyle.bottom + "%";
    $("subColor").value = subStyle.color;
    $("subBg").value = subStyle.bg;
    $("subBgOp").value = subStyle.bgOp; $("subBgOpVal").textContent = Math.round(subStyle.bgOp * 100) + "%";
    $("subFont").value = subStyle.font;
    $("subEdge").value = subStyle.edge;
    $("subBold").checked = subStyle.bold;
    $("subItalic").checked = subStyle.italic;
  }

  // ---------------- Wire up controls ----------------
  const pendingSubs = [];
  $("btnOpenVideo").onclick = $("btnOpenVideoBig").onclick = $("btnPlAdd").onclick = () => fileVideo.click();
  $("btnOpenSub").onclick = $("btnOpenSubBig").onclick = () => fileSub.click();
  fileSub.onchange = () => {
    const files = Array.from(fileSub.files);
    fileSub.value = "";
    if (state.index === -1) { pendingSubs.push(...files); toast(`${files.length} subtitle(s) queued. Now open a video.`); return; }
    state.playlist[state.index].subs.push(...files);
    addSubtitleFiles(files, true);
  };

  $("btnPlay").onclick = togglePlay;
  $("btnBack").onclick = () => seekBy(-10);
  $("btnFwd").onclick = () => seekBy(10);
  $("btnPrev").onclick = () => (video.currentTime > 5 ? (video.currentTime = 0) : loadIndex(state.index - 1));
  $("btnNext").onclick = () => loadIndex(state.index + 1);
  $("btnMute").onclick = () => setMuted(!video.muted);
  $("volume").oninput = (e) => setVolume(+e.target.value, true);
  $("time").onclick = () => { state.showRemaining = !state.showRemaining; updateProgress(); };
  $("btnFull").onclick = toggleFullscreen;
  $("btnPip").onclick = togglePip;
  $("btnCC").onclick = () => togglePanel("ccPanel");
  $("btnAudio").onclick = () => togglePanel("audioPanel");
  $("btnCopyFlag").onclick = () => {
    navigator.clipboard.writeText(FLAG_URL).then(() => toast("Copied. Paste it in the address bar, enable, relaunch Brave", 3500), () => toast(FLAG_URL, 5000));
  };
  $("btnSettings").onclick = () => togglePanel("setPanel");
  $("btnPlaylist").onclick = () => $("playlist").classList.toggle("hidden");
  $("btnPlClose").onclick = () => $("playlist").classList.add("hidden");
  $("btnHelp").onclick = () => $("help").classList.toggle("hidden");
  $("btnHelpClose").onclick = () => $("help").classList.add("hidden");
  $("help").onclick = (e) => { if (e.target.id === "help") $("help").classList.add("hidden"); };
  $("btnAB").onclick = cycleAB;
  $("btnLoop").onclick = () => setLoop(!prefs.loop);
  $("btnShot").onclick = screenshot;

  document.querySelectorAll("[data-delay]").forEach((b) => (b.onclick = () => setDelay(subDelay + +b.dataset.delay)));
  $("subDelay").onchange = (e) => setDelay(parseFloat(e.target.value) || 0);
  $("subSize").oninput = (e) => setSubStyle({ size: +e.target.value });
  $("subPos").oninput = (e) => setSubStyle({ bottom: +e.target.value });
  $("subColor").oninput = (e) => setSubStyle({ color: e.target.value });
  $("subBg").oninput = (e) => setSubStyle({ bg: e.target.value, bgOp: subStyle.bgOp || 0.6 });
  $("subBgOp").oninput = (e) => setSubStyle({ bgOp: +e.target.value });
  $("subFont").onchange = (e) => setSubStyle({ font: e.target.value });
  $("subEdge").onchange = (e) => setSubStyle({ edge: e.target.value });
  $("subBold").onchange = (e) => setSubStyle({ bold: e.target.checked });
  $("subItalic").onchange = (e) => setSubStyle({ italic: e.target.checked });
  $("btnAutoSync").onclick = autoSync;
  $("btnSyncCancel").onclick = cancelSync;
  $("btnSubReset").onclick = () => setSubStyle(Object.assign({}, DEFAULT_STYLE), "Subtitle style reset");

  SPEEDS.forEach((s) => {
    const b = document.createElement("button");
    b.textContent = s + "x"; b.dataset.speed = s;
    b.onclick = () => setSpeed(s);
    $("speedChips").appendChild(b);
  });
  for (const b of $("fitChips").children) b.onclick = () => setFit(b.dataset.fit);
  ["fBright", "fContrast", "fSat"].forEach((id) => ($(id).oninput = applyFilters));
  $("btnFilterReset").onclick = () => { $("fBright").value = $("fContrast").value = $("fSat").value = 100; applyFilters(); };
  $("optResume").checked = prefs.resume;
  $("optResume").onchange = (e) => { prefs.resume = e.target.checked; store.set("prefs", prefs); };
  $("optAutoNext").checked = prefs.autoNext;
  $("optAutoNext").onchange = (e) => { prefs.autoNext = e.target.checked; store.set("prefs", prefs); };

  // Click on video: play/pause (single) / fullscreen (double)
  let clickTimer;
  video.addEventListener("click", () => {
    if (!$("ccPanel").classList.contains("hidden") || !$("setPanel").classList.contains("hidden")) { closePanels(); return; }
    clearTimeout(clickTimer);
    clickTimer = setTimeout(togglePlay, 220);
  });
  video.addEventListener("dblclick", () => { clearTimeout(clickTimer); toggleFullscreen(); });
  stage.addEventListener("wheel", (e) => {
    if (e.target.closest(".panel, #playlist, #help") || state.index === -1) return;
    e.preventDefault();
    setVolume(prefs.volume + (e.deltaY < 0 ? 0.05 : -0.05));
  }, { passive: false });

  // Video events
  video.addEventListener("play", () => { $("icoPlay").classList.add("hidden"); $("icoPause").classList.remove("hidden"); showUI(); });
  video.addEventListener("pause", () => { $("icoPlay").classList.remove("hidden"); $("icoPause").classList.add("hidden"); showUI(); saveResume(); });
  video.addEventListener("timeupdate", () => { updateProgress(); if (video.paused) renderSubs(false); });
  video.addEventListener("seeked", () => { renderSubs(true); updateProgress(); });
  video.addEventListener("durationchange", updateProgress);
  video.addEventListener("progress", updateProgress);
  video.addEventListener("ended", () => {
    const item = state.playlist[state.index];
    if (item) store.set("pos:" + item.name + ":" + item.file.size, null);
    if (prefs.autoNext && state.index < state.playlist.length - 1) loadIndex(state.index + 1);
  });
  setInterval(() => { if (!video.paused) saveResume(); }, 5000);
  window.addEventListener("beforeunload", saveResume);
  window.addEventListener("resize", () => renderSubs(true));
  document.addEventListener("fullscreenchange", () => setTimeout(() => renderSubs(true), 50));
  video.addEventListener("loadedmetadata", () => { renderSubs(true); renderAudio(); autoPickAudio(); });
  $("btnNoticeClose").onclick = () => notice(null);

  // Drag & drop
  let dragDepth = 0;
  window.addEventListener("dragenter", (e) => { e.preventDefault(); dragDepth++; stage.classList.add("dragging"); });
  window.addEventListener("dragleave", () => { if (--dragDepth <= 0) { dragDepth = 0; stage.classList.remove("dragging"); } });
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => {
    e.preventDefault(); dragDepth = 0; stage.classList.remove("dragging");
    if (e.dataTransfer.files.length) {
      const files = Array.from(e.dataTransfer.files);
      if (state.index === -1 && pendingSubs.length) files.push(...pendingSubs.splice(0));
      handleFiles(files);
    }
  });

  // ---------------- Keyboard ----------------
  document.addEventListener("keydown", (e) => {
    if (e.target.matches("input[type=number], input[type=text], select")) return;
    if (e.target.matches("input[type=range]") && /^Arrow/.test(e.key)) e.target.blur();
    const k = e.key;
    const ctrl = e.ctrlKey || e.metaKey;
    let handled = true;
    switch (true) {
      case k === " " || k === "k" || k === "K": togglePlay(); break;
      case k === "ArrowLeft" && ctrl: jumpCue(-1); break;
      case k === "ArrowRight" && ctrl: jumpCue(1); break;
      case k === "ArrowLeft": seekBy(e.shiftKey ? -1 : -5); break;
      case k === "ArrowRight": seekBy(e.shiftKey ? 1 : 5); break;
      case k === "j" || k === "J": seekBy(-10); break;
      case k === "l" || k === "L": seekBy(10); break;
      case k === "ArrowUp" && e.shiftKey: setSubStyle({ bottom: clamp(subStyle.bottom + 2, 0, 85) }, "Subtitle position " + clamp(subStyle.bottom + 2, 0, 85) + "%"); break;
      case k === "ArrowDown" && e.shiftKey: setSubStyle({ bottom: clamp(subStyle.bottom - 2, 0, 85) }, "Subtitle position " + clamp(subStyle.bottom - 2, 0, 85) + "%"); break;
      case k === "ArrowUp": setVolume(prefs.volume + 0.05); break;
      case k === "ArrowDown": setVolume(prefs.volume - 0.05); break;
      case k === "m" || k === "M": setMuted(!video.muted); break;
      case k === "f" || k === "F": toggleFullscreen(); break;
      case k === "i" || k === "I": togglePip(); break;
      case k === "c" || k === "C":
        if (!state.tracks.length) { toast("No subtitles. Press U to load one."); break; }
        if (state.trackIndex === -1) state.trackIndex = 0;
        state.subsVisible = !state.subsVisible;
        $("btnCC").classList.toggle("active", state.subsVisible);
        renderSubs(true); renderTracks();
        toast(state.subsVisible ? "Subtitles on" : "Subtitles off");
        break;
      case k === "v" || k === "V": {
        if (!state.tracks.length) { toast("No subtitles loaded"); break; }
        const next = state.trackIndex + 1 >= state.tracks.length ? -1 : state.trackIndex + 1;
        selectTrack(next);
        toast(next === -1 ? "Subtitles off" : "Subtitle: " + state.tracks[next].name);
        break;
      }
      case k === "a" || k === "A": if (!ctrl) autoSync(); else handled = false; break;
      case k === "t" || k === "T": cycleAudio(); break;
      case k === "g" || k === "G": setDelay(subDelay - 0.1); break;
      case k === "h" || k === "H": setDelay(subDelay + 0.1); break;
      case k === "-" || k === "_": setSubStyle({ size: clamp(subStyle.size - 10, 50, 300) }, "Subtitle size " + clamp(subStyle.size - 10, 50, 300) + "%"); break;
      case k === "=" || k === "+": setSubStyle({ size: clamp(subStyle.size + 10, 50, 300) }, "Subtitle size " + clamp(subStyle.size + 10, 50, 300) + "%"); break;
      case k === "[": stepSpeed(-1); break;
      case k === "]": stepSpeed(1); break;
      case k === "\\": setSpeed(1); break;
      case k === ",": frameStep(-1); break;
      case k === ".": frameStep(1); break;
      case k === "b" || k === "B": cycleAB(); break;
      case k === "n" || k === "N": loadIndex(state.index + 1); break;
      case k === "p" || k === "P": $("btnPrev").click(); break;
      case k === "o" || k === "O": fileVideo.click(); break;
      case k === "u" || k === "U": fileSub.click(); break;
      case k === "s" || k === "S": if (!ctrl) screenshot(); else handled = false; break;
      case k === "q" || k === "Q": $("playlist").classList.toggle("hidden"); break;
      case k === "?": $("help").classList.toggle("hidden"); break;
      case k === "Escape":
        if (!$("help").classList.contains("hidden")) $("help").classList.add("hidden");
        else closePanels();
        break;
      case /^[0-9]$/.test(k) && !ctrl:
        if (isFinite(video.duration)) video.currentTime = (video.duration * +k) / 10;
        break;
      default: handled = false;
    }
    if (handled) { e.preventDefault(); showUI(); }
  });

  // Queued subtitles opened via the button before any video attach to the first video
  fileVideo.onchange = () => {
    const files = Array.from(fileVideo.files);
    fileVideo.value = "";
    if (state.index === -1 && pendingSubs.length) files.push(...pendingSubs.splice(0));
    handleFiles(files);
  };

  // ---------------- Init ----------------
  video.loop = prefs.loop;
  video.muted = prefs.muted;
  setVolume(prefs.volume > 1 ? 1 : prefs.volume, true); // boost needs a user gesture; start at <=100%
  setFit(prefs.fit);
  setLoop(prefs.loop);
  $("speedVal").textContent = prefs.speed + "x";
  for (const b of $("speedChips").children) b.classList.toggle("on", +b.dataset.speed === prefs.speed);
  syncStyleUI();
  updateSubDelayUI();
  renderTracks();
  updateVolIcon();
  renderAudio();

  // Opened as default player or from a file:// link: player.html#file:///path/movie.mkv[|file:///...]
  function openFromHash() {
    if (!location.hash.startsWith("#file://")) return;
    const urls = location.hash.slice(1).split("|").filter((u) => u.startsWith("file://"));
    history.replaceState(null, "", location.pathname);
    // A new "open" replaces the current playlist
    saveResume();
    const cur = state.playlist[state.index];
    if (cur && cur.url && !cur.isUrl) URL.revokeObjectURL(cur.url);
    state.playlist = [];
    state.index = -1;
    openFileUrls(urls).catch((e) => { console.error(e); toast("Could not open file: " + e.message, 4000); });
  }
  window.addEventListener("hashchange", openFromHash);
  openFromHash();
})();
