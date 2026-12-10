// Match the guest camera's colour to the host camera (like Premiere's Color Match).
// Samples frames across both recordings, builds per-channel histograms that weight the face
// (skin tone, the part viewers compare) more than the room, and maps the guest's tones onto the
// host's. The result is an ordinary curves grade (R, G, B), so it can be adjusted in the Curves panel.
import { drawUpright } from "./media.js";
import { gradeLut } from "./grade.js";

const FRAMES = 28;          // frames sampled per video
const W = 192;              // analysis width
const FACE_WEIGHT = 0.65;   // share of the histogram that comes from the face
const POINTS = [0, 0.15, 0.32, 0.5, 0.68, 0.85, 1];

/** Decoded keyframes spread over the middle of the video: calls fn(frame, t) for each. */
async function eachKeyframe(src, fn, onProgress, signal) {
  const tr = src.video;
  const dur = tr.duration || src.duration;
  const sync = tr.sync.filter((k) => k.cts >= dur * 0.06 && k.cts <= dur * 0.94);
  const pool = sync.length >= 4 ? sync : tr.sync;
  const keys = [];
  const n = Math.min(FRAMES, pool.length);
  for (let i = 0; i < n; i++) keys.push(pool[Math.floor(((i + 0.5) * pool.length) / n)]);
  let frame = null;
  const dec = new VideoDecoder({ output: (f) => { frame?.close(); frame = f; }, error: () => {} });
  dec.configure(tr.config);
  try {
    for (let i = 0; i < keys.length; i++) {
      if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");
      const [data] = await src.readSamples([tr.samples[keys[i].i]]);
      dec.decode(new EncodedVideoChunk({ type: "key", timestamp: Math.round(keys[i].cts * 1e6), data }));
      await dec.flush();
      if (frame) { fn(frame, keys[i].cts); frame.close(); frame = null; }
      onProgress?.((i + 1) / keys.length);
    }
  } finally {
    if (dec.state !== "closed") dec.close();
  }
}

/** Histograms {frame:[r,g,b], face:[r,g,b] | null} of one camera, optionally through a grade's lookup table. */
async function cameraHist(src, path, lut, onProgress, signal) {
  const tr = src.video;
  const rot = tr.rotation || 0;
  const [vw, vh] = rot === 90 || rot === 270 ? [tr.height, tr.width] : [tr.width, tr.height];
  const H = Math.max(2, Math.round((W * vh) / vw));
  const cv = new OffscreenCanvas(W, H);
  const ctx = cv.getContext("2d", { willReadFrequently: true });
  const mk = () => [new Float64Array(256), new Float64Array(256), new Float64Array(256)];
  const frame = mk(), face = mk();
  let faceN = 0;
  await eachKeyframe(src, (f, t) => {
    drawUpright(ctx, f, rot, W, H);
    const px = ctx.getImageData(0, 0, W, H).data;
    // face box: the inner part of the detected face, so hair and background stay out
    let fb = null;
    if (path?.found && path.faceH) {
      const [cx, cy] = path.posAt(t);
      const fh = path.faceH * H * 0.62, fw = path.faceH * H * 0.5;
      fb = [Math.round(cx * W - fw / 2), Math.round(cy * H - fh / 2), Math.round(cx * W + fw / 2), Math.round(cy * H + fh / 2)];
    }
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        let r = px[i], g = px[i + 1], b = px[i + 2];
        if (lut) { r = lut[r * 4]; g = lut[g * 4 + 1]; b = lut[b * 4 + 2]; }
        frame[0][r]++; frame[1][g]++; frame[2][b]++;
        if (fb && x >= fb[0] && x < fb[2] && y >= fb[1] && y < fb[3]) { face[0][r]++; face[1][g]++; face[2][b]++; faceN++; }
      }
    }
  }, onProgress, signal);
  return { frame, face: faceN > 200 ? face : null };
}

function norm(h) { const t = h.reduce((x, y) => x + y, 0) || 1; return h.map((v) => v / t); }
function mix(a, b, w) {          // normalised a*(1-w) + b*w
  const na = norm(a), nb = norm(b);
  return na.map((v, i) => v * (1 - w) + nb[i] * w);
}
/** Mean and spread (0..1) of a normalised histogram. */
function stats(h) {
  let m = 0;
  for (let i = 0; i < 256; i++) m += h[i] * (i / 255);
  let v = 0;
  for (let i = 0; i < 256; i++) v += h[i] * ((i / 255 - m) ** 2);
  return { m, sd: Math.sqrt(v) };
}
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

/**
 * Curves grade that makes the guest look like the host.
 * host / guest: {src, path, grade?}. Returns {r, g, b, rgb} curve points.
 */
export async function matchGrade(host, guest, { strength = 0.85, onProgress, signal } = {}) {
  const hostLut = host.grade ? gradeLut(host.grade) : null;
  const hh = await cameraHist(host.src, host.path, hostLut, (p) => onProgress?.(p * 0.5), signal);
  const gh = await cameraHist(guest.src, guest.path, null, (p) => onProgress?.(0.5 + p * 0.5), signal);
  const useFace = hh.face && gh.face;
  const hist = (x, c) => (useFace ? mix(x.frame[c], x.face[c], FACE_WEIGHT) : norm(x.frame[c]));
  const H = [0, 1, 2].map((c) => stats(hist(hh, c)));
  const G = [0, 1, 2].map((c) => stats(hist(gh, c)));
  // one contrast change for all three channels (separate ones tint the shadows), kept gentle,
  // then each channel is shifted so its average lands where the host's does (white balance + exposure)
  const LW = [0.3, 0.59, 0.11];
  const sdH = LW.reduce((s, w, c) => s + w * H[c].sd, 0), sdG = LW.reduce((s, w, c) => s + w * G[c].sd, 0);
  const k = clamp(sdG > 1e-3 ? sdH / sdG : 1, 0.82, 1.22);
  const out = { rgb: [[0, 0], [1, 1]] };
  ["r", "g", "b"].forEach((ch, c) => {
    const shift = clamp(H[c].m - G[c].m, -0.18, 0.18);
    const lin = (x) => G[c].m + shift + k * (x - G[c].m);
    const pts = POINTS.map((x) => {
      let y = lin(x);
      // ease into true black and white so nothing clips or turns grey at the ends
      const e = x < 0.25 ? (0.25 - x) / 0.25 : x > 0.75 ? (x - 0.75) / 0.25 : 0;
      y = y * (1 - e * e) + x * (e * e);
      y = x + (y - x) * strength;
      return [x, Math.round(clamp(y, 0, 1) * 1000) / 1000];
    });
    for (let i = 1; i < pts.length; i++) pts[i][1] = Math.max(pts[i][1], pts[i - 1][1] + 0.002);
    pts.forEach((q) => { q[1] = Math.min(1, q[1]); });
    out[ch] = pts;
  });
  return { grade: out, usedFace: !!useFace };
}
