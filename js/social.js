// Social posts (step 4): a part of the edited conversation as a vertical clip, 9:16 (1080x1920) or
// 4:5 (1080x1350). Guest camera only, face centred, the guest's lower third at the start, the social
// music under the whole clip, and the social outro for that format at the end.
/* global Mp4Muxer */
import { STYLE, FPS, l3Duration, personLines } from "./timeline.js";
import { AudioStream, VideoReader, AUDIO_RATE } from "./media.js";
import { Compositor } from "./compositor.js";
import { pickVideoConfig, pickAudioConfig, aacPriming } from "./render.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const SOCIAL = {
  formats: {
    // l3Bottom: baseline of the L3's last line (measured from the design references; captions go below it)
    "9x16": { w: 1080, h: 1920, label: "9:16", outro: "socialOutro916", l3Bottom: 1403 },
    "4x5": { w: 1080, h: 1350, label: "4:5", outro: "socialOutro45", l3Bottom: 1110 },
  },
  // the episode L3 at 53 px type with 63 px leading (measured from the reference), letters start at x 84
  l3Scale: 53 / 48,
  l3Line: 63,
  l3X: 80,
  faceHeight: 0.26, faceY: 0.42,         // same face size as the full-screen shots
  maxUpscale: 3,
  musicFadeOut: 1.0,                      // the music fades out over the last second of the outro
};

/**
 * The parts of the recording a social post plays, in order: the edit's kept footage between
 * recording times a and b (removes inside the range stay removed). [{srcStart, srcEnd}]
 */
export function socialSegments(tl, a, b) {
  const out = [];
  if (!tl || !(b > a)) return out;
  for (const it of tl.items) {
    if (it.kind !== "footage" || it.part !== "main") continue;
    const s = Math.max(a, it.srcStart), e = Math.min(b, it.srcStart + it.srcDur);
    if (e - s < 1 / FPS) continue;
    const last = out[out.length - 1];
    if (last && Math.abs(last.srcEnd - s) < 1e-6) last.srcEnd = e; else out.push({ srcStart: s, srcEnd: e });
  }
  return out.map((g) => ({ ...g, dur: Math.round((g.srcEnd - g.srcStart) * FPS) / FPS })).filter((g) => g.dur > 0);
}

/**
 * One fixed crop for the whole clip, centred on where the guest's face is on average across it
 * (a locked-off shot, no camera moves). path: CameraPath of the guest camera; off: guest offset.
 */
export function socialCrop(path, segs, off, fw, fh, fmt) {
  const F = SOCIAL.formats[fmt];
  const [cw, ch] = path.cropSize(fw, fh, F.w, F.h, SOCIAL.faceHeight, SOCIAL.faceY, SOCIAL.maxUpscale);
  const xs = [], ys = [];
  for (const g of segs) for (let t = g.srcStart; t <= g.srcEnd; t += 0.5) { const [x, y] = path.posAt(t + off); xs.push(x); ys.push(y); }
  const med = (a, d) => { if (!a.length) return d; const s = [...a].sort((p, q) => p - q); return s[s.length >> 1]; };
  const px = med(xs, path.x0), py = med(ys, path.y0);
  const sx = Math.max(0, Math.min(fw - cw, px * fw - cw / 2));
  const sy = Math.max(0, Math.min(fh - ch, py * fh - ch * SOCIAL.faceY));
  return [sx, sy, cw, ch];
}

/** Draw an image (outro) to fill w x h, cropping whatever doesn't fit. */
function cover(ctx, img, iw, ih, w, h) {
  const s = Math.max(w / iw, h / ih);
  ctx.drawImage(img, (w - iw * s) / 2, (h - ih * s) / 2, iw * s, ih * s);
}

export function socialDuration(segs, assets, fmt) {
  const body = segs.reduce((n, g) => n + g.dur, 0);
  const o = assets[SOCIAL.formats[fmt].outro];
  return { body, outro: o ? Math.round((o.duration || STYLE.outroFallback) * FPS) / FPS : 0 };
}

/**
 * Render one social post. range: [a, b] recording seconds. tl: the edit's timeline (for removes).
 */
export async function renderSocial({ fmt, range, tl, project, sources, assets, path, brand, writable, onProgress, signal }) {
  const F = SOCIAL.formats[fmt];
  const W = F.w, H = F.h;
  const segs = socialSegments(tl, range[0], range[1]);
  if (!segs.length) throw new Error("The social post part has no footage left after the removes");
  const { body, outro: outroDur } = socialDuration(segs, assets, fmt);
  const total = body + outroDur;
  const off = Number(project.sources?.guest?.offset || 0);
  const guest = sources.guest;
  if (!guest) throw new Error("Connect the guest video first");

  const canvas = new OffscreenCanvas(W, H);
  const comp = new Compositor(canvas);
  comp.scale = SOCIAL.l3Scale;                      // only the L3 uses it: footage and outro draw with their own transform
  await comp.setBrand(brand);
  comp.setPeople(project.people);
  comp.setGrades(project.grade);
  const ctx = comp.ctx;

  const vcfg = await pickVideoConfig(W, H, false);
  const acfg = await pickAudioConfig();
  const priming = await aacPriming(acfg);
  const target = writable ? new Mp4Muxer.FileSystemWritableFileStreamTarget(writable) : new Mp4Muxer.ArrayBufferTarget();
  const muxer = new Mp4Muxer.Muxer({
    target,
    video: { codec: "avc", width: W, height: H, frameRate: FPS },
    audio: { codec: acfg.codec === "opus" ? "opus" : "aac", numberOfChannels: 2, sampleRate: AUDIO_RATE, edit: { mediaTime: priming, duration: total } },
    fastStart: writable ? false : "in-memory",
    firstTimestampBehavior: "offset",
  });
  const check = () => { if (signal?.aborted) throw new DOMException("Cancelled", "AbortError"); };
  const report = (phase, frac) => onProgress?.({ phase, frac });

  // ---------------------------------------------------------------- audio: both mics, then music under everything
  const chunks = [];
  let aErr = null;
  const aenc = new AudioEncoder({ output: (c, m) => chunks.push({ chunk: c, meta: m }), error: (e) => { aErr = e; } });
  aenc.configure(acfg);
  const vol = (role) => Math.pow(10, Number(project.sources?.[role]?.volume_db ?? 0) / 20);
  const music = assets.socialMusic?.buffer || null;
  const mL = music?.getChannelData(0), mR = music ? music.getChannelData(Math.min(1, music.numberOfChannels - 1)) : null;
  const mGain = Math.pow(10, Number(project.music_db ?? STYLE.musicGainDb) / 20);
  const totalS = Math.round(total * AUDIO_RATE), fadeS = Math.round(SOCIAL.musicFadeOut * AUDIO_RATE);
  let pos = 0;
  const encode = (L, R) => {
    const n = L.length;
    if (!n) return;
    const data = new Float32Array(n * 2);
    for (let i = 0; i < n; i++) {
      let l = L[i], r = R[i];
      const k = pos + i;
      if (music && k < mL.length) {
        const g = mGain * Math.max(0, Math.min(1, (totalS - k) / fadeS));
        l += mL[k] * g; r += mR[k] * g;
      }
      data[i] = Math.max(-1, Math.min(1, l)); data[n + i] = Math.max(-1, Math.min(1, r));
    }
    const ad = new AudioData({ format: "f32-planar", sampleRate: AUDIO_RATE, numberOfFrames: n, numberOfChannels: 2, timestamp: Math.round((pos / AUDIO_RATE) * 1e6), data });
    pos += n;
    aenc.encode(ad);
    ad.close();
  };
  const CH = 4800;
  let outS = 0;
  for (const g of segs) {
    const n0 = Math.round((outS + g.dur) * AUDIO_RATE) - Math.round(outS * AUDIO_RATE);
    outS += g.dur;
    const hs = new AudioStream(sources.host, g.srcStart), gs = new AudioStream(guest, g.srcStart + off);
    for (let p = 0; p < n0; p += CH) {
      check();
      const n = Math.min(CH, n0 - p);
      const [hl, hr] = await hs.read(n), [gl, gr] = await gs.read(n);
      const L = new Float32Array(n), R = new Float32Array(n), vh = vol("host"), vg = vol("guest");
      for (let i = 0; i < n; i++) { L[i] = hl[i] * vh + gl[i] * vg; R[i] = hr[i] * vh + gr[i] * vg; }
      encode(L, R);
      while (aenc.encodeQueueSize > 20) await sleep(1);
      if (aErr) throw aErr;
      report("audio", pos / totalS);
    }
    hs.close(); gs.close();
  }
  // the outro: music only (its own sound isn't used)
  while (pos < totalS) { const n = Math.min(CH, totalS - pos); encode(new Float32Array(n), new Float32Array(n)); }
  if (priming) encode(new Float32Array(priming + 1024), new Float32Array(priming + 1024));
  await aenc.flush(); aenc.close();
  if (aErr) throw aErr;

  // ---------------------------------------------------------------- video
  let vErr = null, ai = 0;
  const venc = new VideoEncoder({
    output: (chunk, meta) => {
      muxer.addVideoChunk(chunk, meta);
      while (ai < chunks.length && chunks[ai].chunk.timestamp <= chunk.timestamp) { muxer.addAudioChunk(chunks[ai].chunk, chunks[ai].meta); ai++; }
    },
    error: (e) => { vErr = e; },
  });
  venc.configure(vcfg);
  const reader = new VideoReader(guest);
  const oa = assets[F.outro];
  const outroReader = oa?.kind === "video" ? new VideoReader(oa.src) : null;
  const person = project.people?.guest || {};
  const l3Len = person.name ? l3Duration(person) : 0;
  const nLines = Math.max(1, personLines(person).length);
  const k = SOCIAL.l3Scale;                         // drawL3 works in its own units: divide by the scale
  const l3At = { x: SOCIAL.l3X / k, base: (F.l3Bottom - (nLines - 1) * SOCIAL.l3Line) / k, line: SOCIAL.l3Line / k };
  let crop = null;
  const N = Math.round(total * FPS);
  const t0 = performance.now();
  try {
    let gi = 0, gStart = 0;
    for (let f = 0; f < N; f++) {
      check();
      const t = f / FPS;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = 1;
      if (t < body - 1e-6) {
        while (gi < segs.length - 1 && t >= gStart + segs[gi].dur - 1e-6) { gStart += segs[gi].dur; gi++; }
        const st = segs[gi].srcStart + (t - gStart) + off;
        const fr = st >= 0 ? await reader.frameAt(st) : null;
        ctx.fillStyle = "#000";
        ctx.fillRect(0, 0, W, H);
        if (fr) {
          crop ??= socialCrop(path, segs, off, fr.displayWidth, fr.displayHeight, fmt);
          comp._drawSrc(ctx, { img: fr, crop, role: "guest" }, 0, 0, W, H);
        }
        if (t < l3Len) comp.drawL3(t, l3Len, person, "solo", "guest", l3At);
      } else {
        const lt = t - body;
        ctx.fillStyle = STYLE.background;
        ctx.fillRect(0, 0, W, H);
        if (outroReader) { const fr = await outroReader.frameAt(lt); if (fr) cover(ctx, fr, fr.displayWidth, fr.displayHeight, W, H); }
        else if (oa?.kind === "image") cover(ctx, oa.bitmap, oa.w, oa.h, W, H);
      }
      const vf = new VideoFrame(canvas, { timestamp: Math.round(t * 1e6), duration: Math.round(1e6 / FPS) });
      venc.encode(vf, { keyFrame: f % (FPS * 2) === 0 });
      vf.close();
      while (venc.encodeQueueSize > 6) await sleep(1);
      if (vErr) throw vErr;
      if (f % 15 === 0) {
        const el = (performance.now() - t0) / 1000;
        onProgress?.({ phase: "video", frac: f / N, speed: el > 0 ? t / el : 0, eta: el > 1 ? (el / (f + 1)) * (N - f) : null });
      }
    }
    await venc.flush();
    while (ai < chunks.length) { muxer.addAudioChunk(chunks[ai].chunk, chunks[ai].meta); ai++; }
    muxer.finalize();
  } finally {
    reader.close();
    outroReader?.close();
    if (venc.state !== "closed") venc.close();
  }
  report("done", 1);
  if (writable) { await writable.close(); return {}; }
  return { blob: new Blob([target.buffer], { type: "video/mp4" }) };
}
