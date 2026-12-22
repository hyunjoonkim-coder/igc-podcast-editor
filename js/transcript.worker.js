// Transcribes the host and guest mics into words with recording times, off the main thread.
// Same Whisper model as the host intro trim (autotrim.js); nothing is uploaded.
import { Mp4Source, AudioStream } from "./media.js";

const LIB = "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.7.1";
const MODEL = "Xenova/whisper-base.en";
const RATE = 16000, FPS = 100, HOP = RATE / FPS;
const LATE = 7;                         // word times come out about 0.07 s early (measured against wav2vec2 letter times)
const MAX_CHUNK = 28 * FPS;            // Whisper listens to 30 s at a time

async function loadAsr(onProgress) {
  const T = await import(LIB);
  const files = new Map();
  const progress_callback = (e) => {
    if (e.status !== "progress" || !e.total) return;
    files.set(e.file, [e.loaded, e.total]);
    let a = 0, b = 0;
    for (const [l, t] of files.values()) { a += l; b += t; }
    onProgress(a / b);
  };
  if (navigator.gpu) {
    try { return await T.pipeline("automatic-speech-recognition", MODEL, { device: "webgpu", dtype: "fp32", progress_callback }); }
    catch (e) { console.warn("WebGPU Whisper failed, using WASM", e); }
  }
  return T.pipeline("automatic-speech-recognition", MODEL, { progress_callback });
}

/** One mic from recording time 0: 16 kHz mono (Int16, an hour is 115 MB) and its loudness per 10 ms. */
async function readMic({ file, audio, off }, dur, onProgress) {
  const src = Object.assign(Object.create(Mp4Source.prototype), { file, audio });
  const n = Math.floor(dur * FPS) * HOP, pcm = new Int16Array(n), db = new Float32Array(n / HOP);
  const as = new AudioStream(src, off);
  try {
    for (let o = 0; o < n;) {
      const [L, R] = await as.read(48000 * 5);
      for (let i = 0; i + 2 < L.length && o < n; i += 3) {
        const v = (L[i] + R[i] + L[i + 1] + R[i + 1] + L[i + 2] + R[i + 2]) / 6;
        pcm[o++] = Math.max(-1, Math.min(1, v)) * 32767;
      }
      onProgress(o / n);
    }
  } finally { as.close(); }
  for (let f = 0; f < db.length; f++) {
    let s = 0;
    for (let i = f * HOP, e = i + HOP; i < e; i++) { const v = pcm[i] / 32768; s += v * v; }
    db[f] = 10 * Math.log10(s / HOP + 1e-10);
  }
  const sorted = Float32Array.from(db).sort();
  const at = (q) => sorted[Math.floor((sorted.length - 1) * q)] ?? -100;
  const peak = at(0.98);
  return { pcm, db, peak, thr: Math.max(at(0.1) + 10, peak - 35) };
}

/** Where each person talks: [start, end) frames. The other person's voice leaking into a mic is left out. */
function speechSegments(mic, other) {
  const n = mic.db.length, segs = [];
  mic.on = new Uint8Array(n);
  let cur = null;
  for (let f = 0; f < n; f++) {
    const on = mic.db[f] > mic.thr && !(other && f < other.db.length && other.db[f] > other.thr
      && mic.db[f] - mic.peak < other.db[f] - other.peak - 10);
    if (!on) continue;
    mic.on[f] = 1;
    if (cur && f - cur.last <= 50) { cur.last = f; cur.on++; }          // pauses under 0.5 s stay in one piece
    else { cur = { a: f, last: f, on: 1 }; segs.push(cur); }
  }
  return segs.filter((s) => s.on >= 15).map((s) => [Math.max(0, s.a - 15), Math.min(n, s.last + 25)]);
}

/** The longest stretch of speech in [a, b), ignoring breaks under 0.2 s; null when it is silent. */
function burst(on, a, b) {
  let best = null, cur = null;
  for (let f = a; f < b; f++) {
    if (!on[f]) continue;
    if (cur && f - cur[1] < 20) cur[1] = f + 1; else cur = [f, f + 1];
    if (!best || cur[1] - cur[0] > best[1] - best[0]) best = cur;
  }
  return best;
}

/** Quietest 30 ms in [a, b). */
function quietest(db, a, b) {
  a = Math.max(1, a); b = Math.min(db.length - 1, b);
  let best = a, v = Infinity;
  for (let f = a; f < b; f++) { const x = db[f - 1] + db[f] + db[f + 1]; if (x < v) { v = x; best = f; } }
  return best;
}

/** Pack the pieces into chunks of up to 28 s, so words are never cut in half between chunks. */
function pack(segs, db) {
  const pieces = [];
  for (let [a, b] of segs) {
    while (b - a > MAX_CHUNK) { const m = quietest(db, a + 15 * FPS, a + MAX_CHUNK); pieces.push([a, m]); a = m; }
    pieces.push([a, b]);
  }
  const chunks = [];
  for (const p of pieces) {
    const c = chunks[chunks.length - 1];
    if (c && p[1] - c[0][0] <= MAX_CHUNK && p[0] - c[c.length - 1][1] < 3 * FPS) c.push(p); else chunks.push([p]);
  }
  return chunks;
}

async function transcribeChunk(asr, mic, pieces) {
  const a = pieces[0][0], b = pieces[pieces.length - 1][1];
  const pcm = new Float32Array((b - a) * HOP);
  for (const [s, e] of pieces) for (let i = s * HOP; i < e * HOP; i++) pcm[i - a * HOP] = mic.pcm[i] / 32768;
  const r = await asr(pcm, { return_timestamps: "word" });
  const words = [];
  for (const w of r.chunks || []) {
    if (!w.timestamp || !Number.isFinite(w.timestamp[0]) || !/[\p{L}\p{N}]/u.test(w.text)) continue;
    let s = a + LATE + Math.round(w.timestamp[0] * FPS), e = a + LATE + Math.round((w.timestamp[1] ?? (b - a) / FPS) * FPS);
    s = Math.min(s, b - 1); e = Math.max(s + 1, Math.min(e, b));
    // text heard where nobody speaks is made up by the model
    if (!pieces.some(([x, y]) => x < e && y > s)) continue;
    // a word next to a pause is reported as lasting through it: keep the part that is speech
    const v = burst(mic.on, s, e);
    if (v) { if (v[0] - s >= 20) s = v[0] - 4; if (e - v[1] >= 20) e = v[1] + 8; }
    words.push({ s, e, t: w.text });
  }
  // the model's word edges are rough: move each to the quietest moment nearby, so cuts don't clip a word
  for (let i = 0; i < words.length; i++) {
    const w = words[i], p = words[i - 1];
    const lo = Math.max(a, w.s - 4, p ? p.s + 4 : 0), hi = Math.min(w.s + 5, w.e - 3);
    if (hi > lo) w.s = quietest(mic.db, lo, hi);
    if (p) p.e = Math.max(p.s + 1, w.s - p.e < 12 ? w.s : p.e);
  }
  return words;
}

self.onmessage = async ({ data }) => {
  const post = (m) => self.postMessage(m);
  try {
    const mics = {}, roles = Object.keys(data.mics);
    for (const [k, role] of roles.entries()) {
      mics[role] = await readMic(data.mics[role], data.duration, (f) => post({ phase: "audio", frac: (k + f) / roles.length }));
    }
    post({ phase: "model", frac: 0 });
    const asr = await loadAsr((frac) => post({ phase: "model", frac }));
    const jobs = [];
    for (const role of roles) {
      const other = mics[roles.find((r) => r !== role)];
      for (const pieces of pack(speechSegments(mics[role], other), mics[role].db)) jobs.push({ role, pieces });
    }
    const len = (j) => j.pieces[j.pieces.length - 1][1] - j.pieces[0][0] + 300;
    const total = jobs.reduce((n, j) => n + len(j), 0);
    const words = [];
    let done = 0;
    post({ phase: "listen", frac: 0 });
    for (const j of jobs) {
      for (const w of await transcribeChunk(asr, mics[j.role], j.pieces)) words.push([j.role === "guest" ? 1 : 0, w.s / FPS, w.e / FPS, w.t]);
      done += len(j);
      post({ phase: "listen", frac: done / total });
    }
    post({ words });
  } catch (e) { post({ error: e.message || String(e) }); }
};
