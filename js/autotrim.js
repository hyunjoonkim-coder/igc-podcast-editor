// Finds the host intro inside the host intro recording: from "Welcome to In Good Company…" (or
// "Today…") to "…in this episode of In Good Company". Speech is transcribed in the browser with
// Whisper (transformers.js); nothing is uploaded. The model (~80 MB) is downloaded once and cached.
import { AudioStream } from "./media.js";

const LIB = "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.7.1";
const MODEL = "Xenova/whisper-base.en";
const RATE = 16000;
const MAX_SECONDS = 10 * 60;          // only the first 10 minutes of the file are searched

let asrPromise = null;
function loadAsr(onProgress) {
  if (!asrPromise) {
    asrPromise = (async () => {
      const T = await import(LIB);
      const files = new Map();
      const progress_callback = (e) => {
        if (e.status !== "progress" || !e.total) return;
        files.set(e.file, [e.loaded, e.total]);
        let a = 0, b = 0;
        for (const [l, t] of files.values()) { a += l; b += t; }
        onProgress?.(a / b);
      };
      if (navigator.gpu) {
        try { return await T.pipeline("automatic-speech-recognition", MODEL, { device: "webgpu", dtype: "fp32", progress_callback }); }
        catch (e) { console.warn("WebGPU Whisper failed, using WASM", e); }
      }
      return T.pipeline("automatic-speech-recognition", MODEL, { progress_callback });
    })();
    asrPromise.catch(() => { asrPromise = null; });
  }
  return asrPromise;
}

/** Mono 16 kHz audio of the first `seconds` of a source. */
async function audio16k(src, seconds, signal) {
  const n = Math.floor(seconds * RATE), out = new Float32Array(n);
  const as = new AudioStream(src, 0);
  try {
    let o = 0;
    while (o < n) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      const [L, R] = await as.read(48000 * 5);
      for (let i = 0; i + 2 < L.length && o < n; i += 3) out[o++] = (L[i] + R[i] + L[i + 1] + R[i + 1] + L[i + 2] + R[i + 2]) / 6;
    }
  } finally { as.close(); }
  return out;
}

/** Speech / silence per 10 ms frame, from loudness against the recording's own noise floor. */
function speechFrames(pcm) {
  const hop = RATE / 100, n = Math.floor(pcm.length / hop), db = new Float32Array(n);
  for (let f = 0; f < n; f++) {
    let s = 0;
    for (let i = f * hop, e = i + hop; i < e; i++) s += pcm[i] * pcm[i];
    db[f] = 10 * Math.log10(s / hop + 1e-10);
  }
  const sorted = Array.from(db).sort((a, b) => a - b);
  const floor = sorted[Math.floor(n * 0.1)], peak = sorted[Math.floor(n * 0.98)];
  const thr = Math.max(floor + 10, peak - 35);
  return { on: Array.from(db, (v) => v > thr), fps: 100 };
}

const norm = (w) => w.toLowerCase().replace(/[^a-z']/g, "");

/** Pick the intro's first and last words in the transcript. Returns indexes or -1. */
export function pickWords(words) {
  const t = words.map((w) => norm(w.text));
  const isGoodCompany = (i) => t[i] === "company" && t[i - 1] === "good";
  // end: the last "… good company" with "episode" a few words before it
  let end = -1;
  for (let i = t.length - 1; i > 0 && end < 0; i--) {
    if (isGoodCompany(i) && t.slice(Math.max(0, i - 8), i).includes("episode")) end = i;
  }
  // otherwise the last "good company" that isn't "welcome to in good company"
  if (end < 0) for (let i = t.length - 1; i > 0 && end < 0; i--) {
    if (isGoodCompany(i) && !t.slice(Math.max(0, i - 4), i).includes("welcome")) end = i;
  }
  const limit = end >= 0 ? end : t.length;
  // start: the last "welcome" before the end (the last take), else the first "today" that starts
  // a sentence after any earlier take's ending
  let start = -1;
  for (let i = limit - 1; i >= 0 && start < 0; i--) if (t[i] === "welcome") start = i;
  if (start < 0) {
    let from = 0;
    for (let i = 1; i < limit; i++) if (isGoodCompany(i)) from = i + 1;
    for (let i = from; i < limit && start < 0; i++) {
      if (t[i] !== "today") continue;
      const prev = words[i - 1];
      const sentence = !prev || /[.?!,]$/.test(prev.text.trim()) || words[i].timestamp[0] - (prev.timestamp[1] ?? 0) > 0.6;
      if (sentence) start = i;
    }
  }
  return { start, end };
}

/** Find the intro in a host intro source. Returns { start, end, found: {start, end}, text }. */
export async function findHostIntro(src, { onProgress, signal } = {}) {
  const dur = Math.min(src.duration, MAX_SECONDS);
  onProgress?.({ phase: "model", frac: 0 });
  const asr = await loadAsr((f) => onProgress?.({ phase: "model", frac: f }));
  onProgress?.({ phase: "audio", frac: 0 });
  const pcm = await audio16k(src, dur, signal);
  onProgress?.({ phase: "listen", frac: 0 });
  const r = await asr(pcm, { return_timestamps: "word", chunk_length_s: 30, stride_length_s: 5 });
  const words = (r.chunks || []).filter((w) => w.timestamp && Number.isFinite(w.timestamp[0]));
  const { start: si, end: ei } = pickWords(words);
  const sp = speechFrames(pcm);
  const at = (s) => Math.max(0, Math.min(sp.on.length - 1, Math.round(s * sp.fps)));
  // Whisper smears a word that follows a pause back into the pause: walk back from the end of the
  // first word to where its speech actually begins (a silence of 0.2 s or more)
  let start = 0;
  if (si >= 0) {
    const w = words[si], lo = at(si > 0 ? words[si - 1].timestamp[1] : 0);
    let f = at(w.timestamp[1] - 0.05), gap = 0, onset = f;
    for (; f >= lo; f--) {
      if (sp.on[f]) { onset = f; gap = 0; } else if (++gap >= 20) break;
    }
    start = Math.max(onset / sp.fps - 0.12, si > 0 ? words[si - 1].timestamp[1] : 0, 0);
  }
  // …and walk forward from the last word until its speech stops (0.25 s of silence)
  let end = src.duration;
  if (ei >= 0) {
    const w = words[ei], hi = at(w.timestamp[1] + 1.5);
    let f = at(w.timestamp[0] + 0.05), gap = 0, last = at(w.timestamp[1]);
    for (; f <= hi; f++) {
      if (sp.on[f]) { last = f; gap = 0; } else if (++gap >= 25) break;
    }
    end = Math.min(src.duration, last / sp.fps + 0.2);
  }
  return { start, end, found: { start: si >= 0, end: ei >= 0 }, text: r.text || "" };
}
