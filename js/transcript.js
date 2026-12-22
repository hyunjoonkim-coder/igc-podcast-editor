// Transcript of the conversation: words with their recording times, for cutting by text.
// Runs in a worker (transcript.worker.js) and is kept in this browser per pair of recordings.

/** What a transcript belongs to: the two files and how they line up. */
export function transcriptKey(sources, off) {
  const id = (s) => (s ? `${s.file.name}|${s.file.size}|${s.file.lastModified}` : "-");
  return `transcript|${id(sources.host)}|${id(sources.guest)}|${off}`;
}

/** Start transcribing. Returns { promise: words [[speaker 0|1, start, end, text]], cancel() }. */
export function transcribe(sources, off, onProgress) {
  const worker = new Worker(new URL("./transcript.worker.js", import.meta.url), { type: "module" });
  let fail;
  const promise = new Promise((resolve, reject) => {
    fail = reject;
    worker.onerror = (e) => reject(new Error(e.message || "The transcript worker couldn't start"));
    worker.onmessage = ({ data }) => {
      if (data.words) resolve(data.words);
      else if (data.error) reject(new Error(data.error));
      else onProgress(data);
    };
  }).finally(() => worker.terminate());
  const mics = {};
  let duration = Infinity;
  for (const role of ["host", "guest"]) {
    const s = sources[role], o = role === "guest" ? off : 0;
    if (!s) continue;
    duration = Math.min(duration, s.duration - o);
    if (!s.audio) continue;
    const { timescale, shift, config, samples } = s.audio;
    mics[role] = { file: s.file, off: o, audio: { timescale, shift, config, samples: samples.map(({ cts, duration, offset, size }) => ({ cts, duration, offset, size })) } };
  }
  if (Object.keys(mics).length) worker.postMessage({ mics, duration });
  else fail(new Error("The videos have no sound"));
  return { promise, cancel: () => fail(new DOMException("Cancelled", "AbortError")) };
}

/** Group words into paragraphs: a new one when the speaker changes or pauses for over 1.5 s. */
export function paragraphs(words) {
  // each person's phrases stay whole when both talk at once
  const phrases = [];
  for (const who of [0, 1]) {
    let cur = null;
    for (const w of words) {
      if (w[0] !== who) continue;
      if (cur && w[1] - cur.end < 0.7) cur.words.push(w); else phrases.push(cur = { who, start: w[1], words: [w] });
      cur.end = w[2];
    }
  }
  phrases.sort((a, b) => a.start - b.start);
  const out = [];
  for (const p of phrases) {
    const last = out[out.length - 1];
    if (last && last.who === p.who && p.start - last.end < 1.5 && last.words.length < 120) { last.words.push(...p.words); last.end = p.end; }
    else out.push({ ...p, words: [...p.words] });
  }
  return out;
}

/** The part of the recording to remove for the selected words (list = all words in reading order). */
export function cutRange(list, i, j) {
  let a = Infinity, b = 0;
  for (let k = i; k <= j; k++) { a = Math.min(a, list[k][1]); b = Math.max(b, list[k][2]); }
  // the pause after the words goes too, so what stays doesn't get two pauses in a row
  let next = Infinity;
  for (const w of list) if (w[1] >= b - 0.01 && w[1] < next) next = w[1];
  return [a, next - b < 1 ? Math.max(b, next) : b + 0.15];
}

/** The part of the recording to use for the selected words, with a little air that stops before the next word. */
export function keepRange(list, i, j) {
  let a = Infinity, b = 0;
  for (let k = i; k <= j; k++) { a = Math.min(a, list[k][1]); b = Math.max(b, list[k][2]); }
  let prev = 0, next = Infinity;
  for (const w of list) { if (w[2] <= a + 0.01) prev = Math.max(prev, w[2]); if (w[1] >= b - 0.01) next = Math.min(next, w[1]); }
  return [Math.max(a - 0.12, Math.min(prev, a)), Math.min(b + 0.2, Math.max(next, b))];
}
