/* Automatic subtitle synchronisation.
 *
 * 1. Build a speech-activity timeline from the video's audio (10 ms frames):
 *    - Fast path: decode the whole audio track with decodeAudioData (files up to ~900 MB).
 *    - Fallback: play several sample segments of the audio at 4x through a silent
 *      Web Audio graph and measure speech-band energy (large files, unsupported containers).
 * 2. Search offset (+/-3 min) and frame-rate scale so subtitle cues land on speech.
 *    Scoring uses prefix sums, so each (offset, scale) candidate is O(cues).
 *
 * Result: videoTime = cueTime * scale + offset
 */
(function (global) {
  "use strict";

  const FPS = 100;                 // analysis frames per second (10 ms)
  const MAX_FULL_DECODE = 900 * 1024 * 1024;
  const MAX_OFFSET = 180;          // seconds searched either way
  const SCALES = [1, 25 / 23.976, 23.976 / 25, 25 / 24, 24 / 25, 24 / 23.976, 23.976 / 24];

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const once = (el, ev) => new Promise((res, rej) => {
    const ok = () => { cleanup(); res(); };
    const bad = () => { cleanup(); rej(new Error("media error")); };
    const cleanup = () => { el.removeEventListener(ev, ok); el.removeEventListener("error", bad); };
    el.addEventListener(ev, ok); el.addEventListener("error", bad);
  });
  function checkAbort(signal) { if (signal && signal.aborted) throw new DOMException("Cancelled", "AbortError"); }

  // RBJ biquad, applied in place
  function biquad(x, sr, type, f0, q = 0.707) {
    const w = (2 * Math.PI * f0) / sr, c = Math.cos(w), a = Math.sin(w) / (2 * q);
    let b0, b1, b2;
    if (type === "lp") { b0 = (1 - c) / 2; b1 = 1 - c; b2 = (1 - c) / 2; }
    else { b0 = (1 + c) / 2; b1 = -(1 + c); b2 = (1 + c) / 2; }
    const a0 = 1 + a, a1 = -2 * c, a2 = 1 - a;
    const B0 = b0 / a0, B1 = b1 / a0, B2 = b2 / a0, A1 = a1 / a0, A2 = a2 / a0;
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < x.length; i++) {
      const xi = x[i];
      const y = B0 * xi + B1 * x1 + B2 * x2 - A1 * y1 - A2 * y2;
      x2 = x1; x1 = xi; y2 = y1; y1 = y;
      x[i] = y;
    }
  }

  // ---------- Energy extraction: full decode ----------
  async function energyFullDecode(file, onProgress, signal) {
    onProgress("Reading file…", 0.05);
    const buf = await file.arrayBuffer();
    checkAbort(signal);
    onProgress("Decoding audio…", 0.15);
    const SR = 8000;
    const ctx = new OfflineAudioContext(1, 1, SR);
    const audio = await ctx.decodeAudioData(buf); // resampled to 8 kHz
    checkAbort(signal);
    onProgress("Finding speech…", 0.6);
    const x = audio.getChannelData(0);
    if (audio.numberOfChannels > 1) { // mix in a second channel (dialogue is often centre-panned)
      const r = audio.getChannelData(1);
      for (let i = 0; i < x.length; i++) x[i] = (x[i] + r[i]) * 0.5;
    }
    biquad(x, SR, "hp", 300);
    await sleep(0);
    biquad(x, SR, "lp", 3400);
    const hop = SR / FPS;
    const n = Math.floor(x.length / hop);
    const energy = new Float32Array(n);
    for (let f = 0; f < n; f++) {
      let s = 0;
      for (let i = f * hop, e = i + hop; i < e; i++) s += x[i] * x[i];
      energy[f] = s / hop;
    }
    return { energy, covered: null, method: "full audio analysis" };
  }

  // ---------- Energy extraction: realtime sampled segments ----------
  async function energyRealtime(url, duration, onProgress, signal) {
    const n = Math.ceil(duration * FPS);
    const energy = new Float32Array(n);
    const covered = new Uint8Array(n);
    const el = new Audio();
    el.preload = "auto";
    el.src = url;
    el.preservesPitch = false;
    await once(el, "loadedmetadata");

    const ctx = new AudioContext();
    if (ctx.state === "suspended") await ctx.resume();
    const src = ctx.createMediaElementSource(el); // routes audio into the graph only, so it's silent
    const hp = ctx.createBiquadFilter(); hp.type = "highpass";
    const lp = ctx.createBiquadFilter(); lp.type = "lowpass";
    const sp = ctx.createScriptProcessor(2048, 1, 1);
    src.connect(hp).connect(lp).connect(sp);
    sp.connect(ctx.destination); // required for onaudioprocess; output buffer stays zero

    let rate = 4;
    const setRate = (r) => {
      rate = r;
      el.playbackRate = r;
      hp.frequency.value = 300 * r;
      lp.frequency.value = Math.min(3400 * r, ctx.sampleRate / 2 - 100);
    };
    setRate(4);

    let segStart = -1, segEnd = -1, maxSeen = 0;
    sp.onaudioprocess = (ev) => {
      if (segStart < 0 || el.paused || el.seeking) return;
      const data = ev.inputBuffer.getChannelData(0);
      const sr = ctx.sampleRate;
      const tEnd = el.currentTime;
      const tStart = tEnd - (data.length / sr) * rate;
      const block = (sr / FPS) / rate; // samples per 10 ms of media
      for (let b = 0; b * block + block <= data.length; b++) {
        const t = tStart + (b + 0.5) / FPS;
        if (t < segStart + 0.5 || t > segEnd) continue; // skip warm-up after seek
        let s = 0;
        const i0 = Math.floor(b * block), i1 = Math.floor((b + 1) * block);
        for (let i = i0; i < i1; i++) s += data[i] * data[i];
        const f = Math.floor(t * FPS);
        if (f >= 0 && f < n) { energy[f] = s / (i1 - i0); covered[f] = 1; if (energy[f] > maxSeen) maxSeen = energy[f]; }
      }
    };

    const SEG = 50;
    const count = Math.max(4, Math.min(10, Math.round(duration / 600)));
    const usable = duration * 0.94;
    const starts = [];
    for (let i = 0; i < count; i++) starts.push(Math.max(0, duration * 0.03 + (usable - SEG) * (i / Math.max(1, count - 1))));

    try {
      for (let i = 0; i < starts.length; i++) {
        checkAbort(signal);
        onProgress(`Listening to sample ${i + 1}/${starts.length}…`, 0.05 + 0.85 * (i / starts.length));
        segStart = starts[i]; segEnd = Math.min(duration, starts[i] + SEG);
        el.currentTime = segStart;
        await once(el, "seeked");
        await el.play();
        while (!el.ended && el.currentTime < segEnd) {
          checkAbort(signal);
          await sleep(100);
        }
        el.pause();
        // Some builds mute audio at 4x: detect silence on the first segment and retry at 2x
        if (i === 0 && maxSeen < 1e-10 && rate > 2) { setRate(2); i--; continue; }
      }
    } finally {
      segStart = -1;
      el.pause();
      sp.onaudioprocess = null;
      try { ctx.close(); } catch (_) {}
      el.removeAttribute("src"); el.load();
    }
    if (maxSeen < 1e-10) throw new Error("Could not capture audio from this file");
    return { energy, covered, method: "sampled audio analysis" };
  }

  // ---------- Voice activity: +1 speech, -1 non-speech, 0 unknown ----------
  function toVad(energy, covered) {
    const n = energy.length;
    const logE = new Float32Array(n);
    const vals = [];
    for (let i = 0; i < n; i++) {
      logE[i] = Math.log10(energy[i] + 1e-10);
      if (!covered || covered[i]) vals.push(logE[i]);
    }
    vals.sort((a, b) => a - b);
    const pct = (p) => vals[Math.min(vals.length - 1, Math.floor(p * vals.length))];
    const lo = pct(0.15), hi = pct(0.98);
    const th = lo + 0.45 * (hi - lo);

    const raw = new Int8Array(n);
    for (let i = 0; i < n; i++) {
      if (covered && !covered[i]) continue;
      raw[i] = logE[i] > th ? 1 : -1;
    }
    // Smooth: majority over 150 ms window, then 200 ms hangover
    const vad = new Int8Array(n);
    const W = 7;
    let sum = 0;
    for (let i = 0; i < n; i++) {
      sum += raw[i];
      if (i - 2 * W - 1 >= 0) sum -= raw[i - 2 * W - 1];
      const c = i - W;
      if (c >= 0) vad[c] = raw[c] === 0 ? 0 : sum > 0 ? 1 : -1;
    }
    for (let i = Math.max(0, n - W); i < n; i++) vad[i] = raw[i];
    let hang = 0;
    for (let i = 0; i < n; i++) {
      if (vad[i] === 1) hang = 20;
      else if (vad[i] === -1 && hang > 0) { vad[i] = 1; hang--; }
    }
    return vad;
  }

  // ---------- Alignment search ----------
  async function align(vad, cues, onProgress, signal) {
    const n = vad.length;
    const P = new Int32Array(n + 1);
    for (let i = 0; i < n; i++) P[i + 1] = P[i] + vad[i];
    const starts = Float64Array.from(cues, (c) => c.start);
    const ends = Float64Array.from(cues, (c) => c.end);
    const m = cues.length;

    const score = (off, sc) => {
      let s = 0;
      for (let k = 0; k < m; k++) {
        let a = Math.round((starts[k] * sc + off) * FPS);
        let b = Math.round((ends[k] * sc + off) * FPS);
        if (b <= 0 || a >= n) continue;
        if (a < 0) a = 0;
        if (b > n) b = n;
        s += P[b] - P[a];
      }
      return s;
    };

    const STEP = 0.05;
    const steps = Math.round(MAX_OFFSET / STEP);
    const results = [];
    for (let si = 0; si < SCALES.length; si++) {
      checkAbort(signal);
      onProgress("Matching subtitles to speech…", 0.9 + 0.09 * (si / SCALES.length));
      await sleep(0);
      const sc = SCALES[si];
      const curve = new Float64Array(2 * steps + 1);
      let best = -Infinity, bestI = 0;
      for (let i = -steps; i <= steps; i++) {
        const v = score(i * STEP, sc);
        curve[i + steps] = v;
        if (v > best) { best = v; bestI = i; }
      }
      results.push({ sc, best, bestOff: bestI * STEP, curve });
    }
    // Prefer scale 1 unless another scale is clearly better
    results.sort((a, b) => b.best - a.best);
    let pick = results[0];
    const one = results.find((r) => r.sc === 1);
    if (pick.sc !== 1 && pick.best < one.best * 1.04 + 50) pick = one;

    // Refine to 10 ms
    let fine = pick.bestOff, fineBest = -Infinity;
    for (let o = pick.bestOff - 0.1; o <= pick.bestOff + 0.1001; o += 0.01) {
      const v = score(o, pick.sc);
      if (v > fineBest) { fineBest = v; fine = o; }
    }

    // Confidence: how far the peak stands out from the best alternative >2 s away
    const c = pick.curve;
    let mean = 0;
    for (const v of c) mean += v;
    mean /= c.length;
    let second = -Infinity;
    const bi = Math.round(pick.bestOff / STEP) + steps;
    for (let i = 0; i < c.length; i++) if (Math.abs(i - bi) * STEP > 2 && c[i] > second) second = c[i];
    const conf = pick.best > mean ? (pick.best - second) / (pick.best - mean) : 0;
    return {
      offset: Math.round(fine * 1000) / 1000,
      scale: pick.sc,
      confidence: Math.max(0, Math.min(1, conf)),
      atLimit: Math.abs(pick.bestOff) >= MAX_OFFSET - 0.5,
    };
  }

  async function run({ file, url, duration, cues, onProgress, signal }) {
    if (!cues || cues.length < 5) throw new Error("Not enough subtitle lines to sync");
    if (!isFinite(duration) || duration <= 0) throw new Error("Video duration unknown");
    let data = null;
    if (file.size <= MAX_FULL_DECODE && !global.SubSync.forceSampled) {
      try { data = await energyFullDecode(file, onProgress, signal); }
      catch (e) { if (e.name === "AbortError") throw e; console.warn("Full decode failed, using sampled analysis", e); }
    }
    if (!data) data = await energyRealtime(url, duration, onProgress, signal);
    checkAbort(signal);
    onProgress("Finding speech…", 0.88);
    const vad = toVad(data.energy, data.covered);
    const res = await align(vad, cues, onProgress, signal);
    res.method = data.method;
    return res;
  }

  global.SubSync = { run, _internals: { toVad, align } };
})(window);
