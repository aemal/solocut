// Media helpers for the main process: footage scanning, proxies, waveform
// peaks, clap-based audio sync and the final ffmpeg render.
const { spawn, execFile } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const FFMPEG = findBinary("ffmpeg");
const FFPROBE = findBinary("ffprobe");
const VIDEO_EXT = new Set([".mov", ".mp4", ".m4v", ".mkv"]);
const SCENE_GAP_SECONDS = 90; // clips started within this window belong to one scene
const ANALYSIS_RATE = 8000;
const CACHE_DIR = ".solocut";

function findBinary(name) {
  for (const dir of ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"]) {
    const candidate = path.join(dir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return name;
}

const children = new Set();

/** Kill running ffmpeg jobs (called when the app quits). */
function killAll() {
  for (const child of children) child.kill("SIGKILL");
}

/** Register a child process so killAll() stops it on quit. */
function track(child) {
  children.add(child);
  child.on("close", () => children.delete(child));
  return child;
}

function run(bin, args, { onStderr } = {}) {
  return new Promise((resolve, reject) => {
    const child = track(spawn(bin, args));
    const chunks = [];
    let stderr = "";
    child.stdout.on("data", (d) => chunks.push(d));
    child.stderr.on("data", (d) => {
      const text = d.toString();
      stderr = (stderr + text).slice(-8000);
      onStderr?.(text);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(Buffer.concat(chunks));
      else reject(new Error(`${path.basename(bin)} exited ${code}: ${stderr.slice(-1500)}`));
    });
  });
}

async function probe(file) {
  const out = await run(FFPROBE, [
    "-v", "error", "-print_format", "json", "-show_format", "-show_streams", file,
  ]);
  const info = JSON.parse(out.toString());
  const video = info.streams.find((s) => s.codec_type === "video");
  const audio = info.streams.find((s) => s.codec_type === "audio");
  const tags = info.format.tags || {};
  const created = tags["com.apple.quicktime.creationdate"] || tags.creation_time;
  const [num, den] = (video?.r_frame_rate || "30/1").split("/").map(Number);
  return {
    duration: Number(info.format.duration),
    width: video?.width ?? 0,
    height: video?.height ?? 0,
    fps: den ? num / den : 30,
    hasAudio: Boolean(audio),
    createdAt: created ? new Date(created).toISOString() : null,
  };
}

/** Camera folders are the subfolders of `<root>/raw` (or of root itself). */
function findCameraDirs(root) {
  const base = fs.existsSync(path.join(root, "raw")) ? path.join(root, "raw") : root;
  return fs
    .readdirSync(base, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith("."))
    .map((d) => ({ id: d.name, dir: path.join(base, d.name) }))
    .filter(({ dir }) => fs.readdirSync(dir).some((f) => VIDEO_EXT.has(path.extname(f).toLowerCase())))
    .sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
}

/** `.solocut`, or the pre-rename `.multicam` folder until it has been migrated. */
function cacheDir(root) {
  const legacy = path.join(root, ".multicam");
  const current = path.join(root, CACHE_DIR);
  return !fs.existsSync(current) && fs.existsSync(legacy) ? legacy : current;
}

function proxyPathFor(root, cameraId, file) {
  return path.join(cacheDir(root), "proxies", cameraId, path.basename(file, path.extname(file)) + ".mp4");
}

/** Scan footage and group clips from all cameras into scenes by start time. */
async function scanFootage(root) {
  const cameras = findCameraDirs(root);
  const clips = [];
  for (const cam of cameras) {
    const files = fs
      .readdirSync(cam.dir)
      .filter((f) => VIDEO_EXT.has(path.extname(f).toLowerCase()) && !f.startsWith("."))
      .sort();
    for (const f of files) {
      const file = path.join(cam.dir, f);
      const meta = await probe(file);
      const stat = fs.statSync(file);
      clips.push({
        camera: cam.id,
        file,
        proxy: proxyPathFor(root, cam.id, file),
        ...meta,
        createdAt: meta.createdAt || stat.birthtime.toISOString(),
      });
    }
  }
  clips.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const scenes = [];
  for (const clip of clips) {
    const t = Date.parse(clip.createdAt) / 1000;
    let scene = scenes.find(
      (s) => Math.abs(s.startedAt - t) <= SCENE_GAP_SECONDS && !s.clips[clip.camera],
    );
    if (!scene) {
      scene = { startedAt: t, clips: {} };
      scenes.push(scene);
    }
    scene.clips[clip.camera] = clip;
  }
  return {
    cameras: cameras.map((c, i) => ({ id: c.id, name: `Camera ${i + 1}` })),
    scenes: scenes.map((s, i) => ({
      id: `scene-${i + 1}`,
      name: `Scene ${i + 1}`,
      recordedAt: new Date(s.startedAt * 1000).toISOString(),
      clips: Object.fromEntries(
        Object.entries(s.clips).map(([cam, c]) => [
          cam,
          { file: c.file, proxy: c.proxy, duration: c.duration, width: c.width, height: c.height, fps: c.fps, createdAt: c.createdAt, offset: 0 },
        ]),
      ),
    })),
  };
}

/** A proxy another process is still writing (its partial file changed recently). */
function proxyInProgress(clip) {
  try {
    return Date.now() - fs.statSync(clip.proxy + ".part.mp4").mtimeMs < 30_000;
  } catch {
    return false;
  }
}

async function makeProxy(clip, onProgress) {
  if (fs.existsSync(clip.proxy) || proxyInProgress(clip)) return clip.proxy;
  fs.mkdirSync(path.dirname(clip.proxy), { recursive: true });
  const tmp = clip.proxy + ".part.mp4";
  await run(
    FFMPEG,
    [
      "-nostdin", "-y", "-i", clip.file, "-map", "0:v:0", "-map", "0:a:0",
      "-vf", "scale=960:-2,fps=30", "-c:v", "h264_videotoolbox", "-b:v", "2500k", "-g", "15",
      "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k", "-ar", "48000",
      "-movflags", "+faststart", tmp,
    ],
    {
      onStderr: (text) => {
        const m = /time=(\d+):(\d+):([\d.]+)/.exec(text);
        if (m && onProgress) onProgress(Math.min(1, (+m[1] * 3600 + +m[2] * 60 + +m[3]) / clip.duration));
      },
    },
  );
  fs.renameSync(tmp, clip.proxy);
  return clip.proxy;
}

async function decodeAudio(file, rate = ANALYSIS_RATE) {
  const buf = await run(FFMPEG, ["-nostdin", "-v", "error", "-i", file, "-map", "0:a:0", "-ac", "1", "-ar", String(rate), "-f", "f32le", "-"]);
  return new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 4));
}

/** 16 kHz mono WAV of the first audio track, the input format whisper.cpp wants. */
async function extractWav(file, out) {
  await run(FFMPEG, ["-nostdin", "-v", "error", "-y", "-i", file, "-map", "0:a:0", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", out]);
  return out;
}

/** Min/max peaks at `perSecond` buckets, cached as JSON next to the proxies. */
async function waveform(root, clip, perSecond = 50) {
  const cache = path.join(cacheDir(root), "peaks", path.basename(clip.file) + `.${perSecond}.json`);
  if (fs.existsSync(cache)) return JSON.parse(fs.readFileSync(cache, "utf8"));
  const samples = await decodeAudio(clip.file);
  const step = Math.floor(ANALYSIS_RATE / perSecond);
  const peaks = new Array(Math.ceil(samples.length / step));
  for (let i = 0; i < peaks.length; i++) {
    let max = 0;
    const end = Math.min(samples.length, (i + 1) * step);
    for (let j = i * step; j < end; j++) {
      const v = Math.abs(samples[j]);
      if (v > max) max = v;
    }
    peaks[i] = Math.round(max * 1000) / 1000;
  }
  const result = { perSecond, peaks };
  fs.mkdirSync(path.dirname(cache), { recursive: true });
  fs.writeFileSync(cache, JSON.stringify(result));
  return result;
}

function highPass(samples) {
  const out = new Float32Array(samples.length);
  for (let i = 1; i < samples.length; i++) out[i] = samples[i] - samples[i - 1];
  return out;
}

/** Transient envelope (5 ms buckets, log-compressed) used for coarse alignment. */
function envelope(hp, bucket = 40) {
  const env = new Float32Array(Math.floor(hp.length / bucket));
  for (let i = 0; i < env.length; i++) {
    let sum = 0;
    for (let j = i * bucket; j < (i + 1) * bucket; j++) sum += hp[j] * hp[j];
    env[i] = Math.log1p(1000 * Math.sqrt(sum / bucket));
  }
  // Onset strength: positive change only, so claps dominate over sustained speech.
  const onset = new Float32Array(env.length);
  for (let i = 1; i < env.length; i++) onset[i] = Math.max(0, env[i] - env[i - 1]);
  return onset;
}

function bestLag(a, b, minLag, maxLag, length) {
  // Find lag L maximising sum a[i] * b[i + L] (b lags a by L samples).
  let best = { lag: 0, score: -Infinity };
  const scores = [];
  for (let lag = minLag; lag <= maxLag; lag++) {
    let s = 0;
    const start = Math.max(0, -lag);
    const end = Math.min(length, a.length, b.length - lag);
    for (let i = start; i < end; i++) s += a[i] * b[i + lag];
    scores.push(s);
    if (s > best.score) best = { lag, score: s };
  }
  const mean = scores.reduce((x, y) => x + y, 0) / scores.length;
  const sd = Math.sqrt(scores.reduce((x, y) => x + (y - mean) ** 2, 0) / scores.length) || 1;
  return { ...best, z: (best.score - mean) / sd };
}

function loudestTransient(onset, from, to) {
  let idx = from;
  for (let i = from; i < Math.min(to, onset.length); i++) if (onset[i] > onset[idx]) idx = i;
  return idx;
}

/**
 * Align every clip of a scene to the reference camera using the clap.
 * Returns `{ [camera]: { offset, confidence } }` where `offset` is the clap's
 * time (seconds) inside that clip; timeline t = clipTime - offset.
 */
async function syncScene(scene, refCamera, { searchSeconds = 240, maxShift = 30 } = {}) {
  const cams = Object.keys(scene.clips);
  const ref = scene.clips[refCamera] ? refCamera : cams[0];
  const decoded = {};
  for (const cam of cams) {
    const hp = highPass(await decodeAudio(scene.clips[cam].file));
    decoded[cam] = { hp, onset: envelope(hp) };
  }
  const bucket = 40; // samples per envelope bucket (5 ms)
  const perSec = ANALYSIS_RATE / bucket;
  const refOn = decoded[ref].onset;
  const clapBucket = loudestTransient(refOn, 0, searchSeconds * perSec);
  const refClap = (clapBucket * bucket) / ANALYSIS_RATE;
  const result = { [ref]: { offset: refClap, confidence: 1, reference: true } };

  for (const cam of cams) {
    if (cam === ref) continue;
    const other = decoded[cam];
    const coarse = bestLag(refOn, other.onset, -maxShift * perSec, maxShift * perSec, searchSeconds * perSec);
    // Refine to the sample around the clap using the raw high-passed audio.
    const center = clapBucket * bucket;
    const half = ANALYSIS_RATE * 0.5;
    const aStart = Math.max(0, center - half);
    const a = decoded[ref].hp.subarray(aStart, center + half);
    const startB = Math.max(0, aStart + coarse.lag * bucket - bucket);
    const b = other.hp.subarray(startB, startB + a.length + 2 * bucket);
    const fine = bestLag(Array.from(a, Math.abs), Array.from(b, Math.abs), 0, 2 * bucket, a.length);
    const lagSamples = startB + fine.lag - aStart;
    result[cam] = {
      offset: Math.max(0, refClap + lagSamples / ANALYSIS_RATE),
      confidence: Math.round(Math.min(1, coarse.z / 12) * 100) / 100,
    };
  }
  return result;
}

/**
 * Render a version with ffmpeg. Every segment is rendered with its camera
 * switches as one intermediate file (video from the angle cameras, continuous
 * audio from the chosen voice camera), then all segments are concatenated.
 */
async function renderVersion({ project, version, outFile, quality = "1080p", captions = null, onProgress, onLog }) {
  const [W, H] = quality === "4k" ? [3840, 2160] : [1920, 1080];
  const work = path.join(path.dirname(outFile), ".parts-" + Date.now());
  fs.mkdirSync(work, { recursive: true });
  const parts = [];
  const segments = version.segments;
  const total = segments.reduce((s, seg) => s + (seg.out - seg.in), 0) || 1;
  let done = 0;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const scene = project.scenes.find((s) => s.id === seg.sceneId);
    const audioCam = scene.clips[version.audioCamera] ? version.audioCamera : Object.keys(scene.clips)[0];
    const pieces = anglePieces(project, version, scene, seg);
    const args = ["-nostdin", "-y"];
    pieces.forEach((p) => {
      const clip = scene.clips[p.camera];
      args.push("-ss", (p.start + clip.offset).toFixed(4), "-t", (p.end - p.start).toFixed(4), "-i", clip.file);
    });
    const aClip = scene.clips[audioCam];
    const dur = seg.out - seg.in;
    args.push("-ss", (seg.in + aClip.offset).toFixed(4), "-t", dur.toFixed(4), "-i", aClip.file);
    const filters = pieces.map(
      (p, k) =>
        `[${k}:v:0]scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,format=yuv420p,trim=duration=${(p.end - p.start).toFixed(4)},setpts=PTS-STARTPTS[v${k}]`,
    );
    filters.push(`${pieces.map((_, k) => `[v${k}]`).join("")}concat=n=${pieces.length}:v=1:a=0${captions?.[i] ? "[vc]" : "[v]"}`);
    let ass = null;
    if (captions?.[i]) {
      // libass reads the file by path; a temp dir keeps spaces and quotes out of the filter string.
      ass = path.join(os.tmpdir(), `solocut-${process.pid}-${i}.ass`);
      fs.writeFileSync(ass, captions[i]);
      filters.push(`[vc]ass=filename=${ass}[v]`);
    }
    const fade = Math.min(0.015, dur / 4).toFixed(3);
    filters.push(
      `[${pieces.length}:a:0]aresample=48000,aformat=channel_layouts=stereo,atrim=duration=${dur.toFixed(4)},asetpts=PTS-STARTPTS,afade=t=in:d=${fade},afade=t=out:st=${(dur - +fade).toFixed(4)}:d=${fade}[a]`,
    );
    const part = path.join(work, `part-${String(i).padStart(4, "0")}.mp4`);
    args.push(
      "-filter_complex", filters.join(";"), "-map", "[v]", "-map", "[a]",
      "-c:v", "h264_videotoolbox", "-b:v", quality === "4k" ? "40M" : "14M", "-profile:v", "high",
      "-c:a", "aac", "-b:a", "256k", "-ar", "48000", "-video_track_timescale", "30000", part,
    );
    onLog?.(`ffmpeg ${args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ")}`);
    await run(FFMPEG, args, {
      onStderr: (text) => {
        const m = /time=(\d+):(\d+):([\d.]+)/.exec(text);
        if (m) onProgress?.(Math.min(0.99, (done + +m[1] * 3600 + +m[2] * 60 + +m[3]) / total));
      },
    }).finally(() => ass && fs.rmSync(ass, { force: true }));
    done += dur;
    parts.push(part);
    onProgress?.(Math.min(0.99, done / total));
  }
  const list = path.join(work, "list.txt");
  fs.writeFileSync(list, parts.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join("\n"));
  const concatArgs = ["-nostdin", "-y", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", "-movflags", "+faststart", outFile];
  onLog?.(`ffmpeg ${concatArgs.join(" ")}`);
  await run(FFMPEG, concatArgs);
  fs.rmSync(work, { recursive: true, force: true });
  onProgress?.(1);
  return outFile;
}

/**
 * Second pass for B-rolls, in cut order. A full-frame B-roll is laid over the cut;
 * an in-scene one stacks its "behind" layer, then the speaker cut out with the
 * person matte, then its "front" layer. Captions burn on top of everything.
 */
async function overlayBrolls({ base, windows, ass = null, outFile, quality = "1080p", onProgress }) {
  const [W, H] = quality === "4k" ? [3840, 2160] : [1920, 1080];
  const FADE = 0.25;
  const args = ["-nostdin", "-y", "-i", base];
  const filters = [];
  let inputs = 1;
  const input = (file, extra = []) => (args.push(...extra, "-i", file), inputs++);
  // A graphics layer timed into the cut, fading in and out on its own alpha.
  const layer = (index, w, label) => {
    const dur = w.end - w.start;
    const fade = Math.min(FADE, dur / 4).toFixed(3);
    filters.push(
      `[${index}:v]scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black@0,setsar=1,fps=30,format=yuva420p,` +
        `trim=duration=${dur.toFixed(4)},fade=t=in:st=0:d=${fade}:alpha=1,fade=t=out:st=${(dur - +fade).toFixed(4)}:d=${fade}:alpha=1,` +
        `setpts=PTS-STARTPTS+${w.start.toFixed(4)}/TB[${label}]`,
    );
  };
  let last = "0:v";
  const stack = (label, name) => {
    filters.push(`[${last}][${label}]overlay=eof_action=pass:format=auto[${name}]`);
    last = name;
  };
  windows.forEach((w, k) => {
    const dur = w.end - w.start;
    if (w.full) {
      layer(input(w.full), w, `b${k}`);
      stack(`b${k}`, `o${k}`);
      return;
    }
    if (w.behind) {
      layer(input(w.behind), w, `bh${k}`);
      stack(`bh${k}`, `ob${k}`);
      // The speaker, cut from the same stretch of the cut, goes back on top of the behind layer.
      const person = input(base, ["-ss", w.start.toFixed(4), "-t", dur.toFixed(4)]);
      const matte = input(w.matte);
      filters.push(
        `[${person}:v]scale=${W}:${H},setsar=1,fps=30,format=yuva420p[pf${k}]`,
        `[${matte}:v]scale=${W}:${H},fps=30,format=gray[pm${k}]`,
        `[pf${k}][pm${k}]alphamerge,trim=duration=${dur.toFixed(4)},setpts=PTS-STARTPTS+${w.start.toFixed(4)}/TB[p${k}]`,
      );
      stack(`p${k}`, `op${k}`);
    }
    if (w.front) {
      layer(input(w.front), w, `fr${k}`);
      stack(`fr${k}`, `of${k}`);
    }
  });
  let assFile = null;
  if (ass) {
    assFile = path.join(os.tmpdir(), `solocut-${process.pid}-final.ass`);
    fs.writeFileSync(assFile, ass);
    filters.push(`[${last}]ass=filename=${assFile}[cap]`);
    last = "cap";
  }
  filters.push(`[${last}]format=yuv420p[v]`);
  const total = (await probe(base)).duration || 1;
  args.push(
    "-filter_complex", filters.join(";"), "-map", "[v]", "-map", "0:a",
    "-c:v", "h264_videotoolbox", "-b:v", quality === "4k" ? "40M" : "14M", "-profile:v", "high",
    "-c:a", "copy", "-movflags", "+faststart", outFile,
  );
  await run(FFMPEG, args, {
    onStderr: (text) => {
      const m = /time=(\d+):(\d+):([\d.]+)/.exec(text);
      if (m) onProgress?.(Math.min(0.99, (+m[1] * 3600 + +m[2] * 60 + +m[3]) / total));
    },
  }).finally(() => assFile && fs.rmSync(assFile, { force: true }));
  return outFile;
}

/** Camera active at time t in a scene for a version (last switch at or before t). */
function cameraAt(project, version, scene, t) {
  const switches = (version.angles?.[scene.id] || []).filter((s) => scene.clips[s.camera]);
  let cam = scene.clips[version.audioCamera] ? version.audioCamera : Object.keys(scene.clips)[0];
  for (const s of switches) if (s.t <= t + 1e-6) cam = s.camera;
  return cam;
}

function anglePieces(project, version, scene, seg) {
  const cuts = (version.angles?.[scene.id] || [])
    .filter((s) => s.t > seg.in && s.t < seg.out && scene.clips[s.camera])
    .map((s) => s.t);
  const bounds = [seg.in, ...cuts, seg.out];
  const pieces = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    const start = bounds[i];
    const end = bounds[i + 1];
    if (end - start < 1 / 60) continue;
    const camera = cameraAt(project, version, scene, start);
    const prev = pieces[pieces.length - 1];
    if (prev && prev.camera === camera) prev.end = end;
    else pieces.push({ camera, start, end });
  }
  return pieces;
}

module.exports = { CACHE_DIR, cacheDir, track, extractWav, overlayBrolls, proxyPathFor, scanFootage, makeProxy, proxyInProgress, killAll, waveform, syncScene, renderVersion, probe, cameraAt, anglePieces, FFMPEG };
