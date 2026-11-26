// B-rolls: short HyperFrames compositions (HTML + GSAP) the AI writes, placed
// on a spoken phrase, previewed live in the viewer and rendered to MP4 for export.
const { execFileSync, spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const media = require("./media");

const HYPERFRAMES = path.join(__dirname, "..", "node_modules", "hyperframes", "bin", "hyperframes.mjs");
const GSAP = path.join(__dirname, "..", "node_modules", "gsap", "dist", "gsap.min.js");
const IMAGE_EXT = new Set([".jpg", ".jpeg", ".png", ".webp", ".svg", ".avif"]);
// Default image library for B-rolls: your Pictures folder. Pick another one in the B-rolls panel.
const DEFAULT_LIBRARY = path.join(require("node:os").homedir(), "Pictures");
const SKIP_DIRS = new Set(["node_modules", "flags", ".next", "audio"]);

const brollDir = (root, id) => path.join(media.cacheDir(root), "brolls", id);

/** Images the AI may use, as paths relative to the library folder. */
function assetLibrary(dir) {
  if (!dir || !fs.existsSync(dir)) return [];
  const out = [];
  const walk = (rel, depth) => {
    for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const child = path.join(rel, entry.name);
      if (entry.isDirectory() && depth < 3 && !SKIP_DIRS.has(entry.name)) walk(child, depth + 1);
      else if (entry.isFile() && IMAGE_EXT.has(path.extname(entry.name).toLowerCase())) out.push(child.split(path.sep).join("/"));
    }
  };
  walk("", 0);
  return out.sort();
}

/** Lets SoloCut drive the composition's timeline from the viewer (injected into the served preview only). */
const PREVIEW_BRIDGE = `<script>
(() => {
  let base = 0, at = 0, playing = false;
  const tl = () => window.__timelines && window.__timelines.main;
  addEventListener("message", (e) => {
    if (!e.data || e.data.type !== "solocut-seek") return;
    base = e.data.t; at = performance.now(); playing = e.data.playing;
    if (!playing && tl()) tl().seek(base, false);
  });
  const loop = () => {
    if (playing && tl()) tl().seek(base + (performance.now() - at) / 1000, false);
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
})();
</script>`;

/** Write the composition folder: index.html, a local GSAP, and the images it uses. */
function writeBroll(root, broll, library) {
  const dir = brollDir(root, broll.id);
  fs.mkdirSync(path.join(dir, "assets"), { recursive: true });
  fs.writeFileSync(path.join(dir, "index.html"), broll.html);
  fs.copyFileSync(GSAP, path.join(dir, "gsap.min.js"));
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ id: broll.id, name: broll.title }));
  fs.writeFileSync(path.join(dir, "hyperframes.json"), JSON.stringify({ paths: { assets: "assets" } }));
  for (const rel of broll.assets ?? []) {
    const src = path.resolve(library, rel);
    if (!src.startsWith(path.resolve(library) + path.sep) || !fs.existsSync(src)) continue;
    const dest = path.join(dir, "assets", rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
  return dir;
}

const brollHash = (broll) =>
  crypto
    .createHash("sha1")
    .update(broll.html + JSON.stringify(broll.assets ?? []))
    .digest("hex")
    .slice(0, 12);

let nodeBinary;

/** HyperFrames needs Node 22+; the first Node on PATH may be older (or missing when launched from Finder). */
function findNode() {
  if (nodeBinary) return nodeBinary;
  const nvm = path.join(os.homedir(), ".nvm", "versions", "node");
  const newestFirst = fs.existsSync(nvm)
    ? fs
        .readdirSync(nvm)
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
        .map((v) => path.join(nvm, v, "bin", "node"))
    : [];
  const candidates = [
    process.env.NVM_BIN && path.join(process.env.NVM_BIN, "node"),
    ...(process.env.PATH ?? "").split(":").map((d) => path.join(d, "node")),
    ...newestFirst,
    "/opt/homebrew/bin/node",
    "/usr/local/bin/node",
  ].filter(Boolean);
  for (const bin of new Set(candidates)) {
    try {
      const major = Number(/v(\d+)/.exec(execFileSync(bin, ["-v"], { encoding: "utf8" }))?.[1]);
      if (major >= 22) return (nodeBinary = bin);
    } catch {}
  }
  throw new Error("B-rolls need Node.js 22 or newer to render (HyperFrames). Install it, e.g. with nvm install 22.");
}

function runHyperframes(args, cwd, onProgress) {
  return new Promise((resolve, reject) => {
    const node = findNode();
    const child = spawn(node, [HYPERFRAMES, ...args], {
      cwd,
      env: {
        ...process.env,
        PATH: `${path.dirname(node)}:${process.env.PATH}:/opt/homebrew/bin:/usr/local/bin`,
        HYPERFRAMES_NO_TELEMETRY: "1",
        DO_NOT_TRACK: "1",
        HYPERFRAMES_SKIP_SKILLS: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    media.track(child);
    let log = "";
    const onData = (d) => {
      const text = d.toString();
      log = (log + text).slice(-6000);
      const m = /(\d{1,3})%/.exec(text);
      if (m) onProgress?.(Math.min(1, Number(m[1]) / 100));
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(log) : reject(new Error(`HyperFrames render failed: ${log.slice(-1200)}`))));
  });
}

// B-rolls from before in-scene mode have no mode and were full-frame cards.
const isScene = (broll) => broll.mode === "scene";
const hasLayer = (broll, layer) => new RegExp(`data-layer=["']${layer}["']`).test(broll.html);

/** The composition with one layer hidden, so each layer renders on its own transparent background. */
function layerVariant(dir, broll, layer) {
  const other = layer === "behind" ? "front" : "behind";
  const hide = `<style>[data-layer="${other}"]{visibility:hidden!important}html,body,#root{background:transparent!important}</style>`;
  const file = path.join(dir, `${layer}.html`);
  fs.writeFileSync(file, broll.html.replace(/<\/head>/i, `${hide}</head>`));
  return file;
}

/**
 * Render a B-roll, reusing earlier renders while its HTML and images are unchanged.
 * Full-frame B-rolls give one MP4; in-scene ones give a transparent MOV per layer (behind / front).
 */
async function renderBroll(root, broll, library, onProgress) {
  const dir = writeBroll(root, broll, library);
  const hash = brollHash(broll);
  const renderTo = async (out, args) => {
    if (fs.existsSync(out)) return out;
    const part = out.replace(/(\.\w+)$/, ".part$1");
    await runHyperframes(["render", ...args, "-o", part], dir, onProgress);
    fs.renameSync(part, out);
    return out;
  };
  if (!isScene(broll)) return { full: await renderTo(path.join(dir, `render-${hash}.mp4`), []) };
  const layers = {};
  for (const layer of ["behind", "front"]) {
    if (!hasLayer(broll, layer)) continue;
    const variant = layerVariant(dir, broll, layer);
    layers[layer] = await renderTo(path.join(dir, `${layer}-${hash}.mov`), ["-c", variant, "--format", "mov"]);
  }
  return layers;
}

// ---- Person matte (Apple Vision) ---------------------------------------------------

const MATTE_SOURCE = path.join(__dirname, "personmatte.swift");

/** Compile the Swift matte tool once into the app's data folder (needs the Xcode command line tools). */
function matteTool(userData) {
  const bin = path.join(userData, "bin", "personmatte");
  if (fs.existsSync(bin) && fs.statSync(bin).mtimeMs >= fs.statSync(MATTE_SOURCE).mtimeMs) return bin;
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  try {
    execFileSync("/usr/bin/xcrun", ["swiftc", "-O", MATTE_SOURCE, "-o", bin], { stdio: "pipe" });
  } catch (e) {
    throw new Error(`Couldn't build the person matte tool (install the Xcode command line tools: xcode-select --install). ${e.stderr ?? e.message}`);
  }
  return bin;
}

/** A grayscale matte video of the person in `file` from `start` for `duration` seconds (255 = person). */
function makeMatte({ userData, file, start, duration, out, W, H, quality = "balanced" }) {
  const tool = matteTool(userData);
  const [mw, mh] = [1280, 720];
  return new Promise((resolve, reject) => {
    const decode = spawn(media.FFMPEG, ["-nostdin", "-v", "error", "-ss", start.toFixed(4), "-t", duration.toFixed(4), "-i", file, "-vf", `scale=${mw}:${mh},fps=30`, "-pix_fmt", "bgra", "-f", "rawvideo", "-"]);
    const matte = spawn(tool, [mw, mh, W, H, quality].map(String));
    const encode = spawn(media.FFMPEG, ["-nostdin", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "gray", "-s", `${W}x${H}`, "-r", "30", "-i", "-", "-c:v", "libx264", "-crf", "14", "-pix_fmt", "yuv420p", out]);
    for (const child of [decode, matte, encode]) media.track(child);
    decode.stdout.pipe(matte.stdin);
    matte.stdout.pipe(encode.stdin);
    let err = "";
    for (const child of [decode, matte, encode]) child.stderr.on("data", (d) => (err = (err + d).slice(-2000)));
    encode.on("error", reject);
    encode.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`Person matte failed: ${err}`))));
  });
}

/**
 * Where the speaker sits in a camera's frame (1920x1080 units), from a matte of one
 * frame mid-scene: lets the AI put words behind the head and callouts by the shoulder.
 */
async function speakerBox({ userData, root, clip }) {
  const cache = path.join(media.cacheDir(root), "layout.json");
  const known = fs.existsSync(cache) ? JSON.parse(fs.readFileSync(cache, "utf8")) : {};
  if (known[clip.file]) return known[clip.file];
  const tool = matteTool(userData);
  const [w, h] = [192, 108];
  const grab = (args) =>
    new Promise((resolve, reject) => {
      const decode = spawn(media.FFMPEG, ["-nostdin", "-v", "error", "-ss", String(clip.duration / 2), "-i", clip.file, "-frames:v", "1", ...args]);
      const chunks = [];
      decode.stdout.on("data", (d) => chunks.push(d));
      decode.on("error", reject);
      decode.on("close", () => resolve(Buffer.concat(chunks)));
    });
  const pixels = await grab(["-vf", `scale=${w * 4}:${h * 4}`, "-pix_fmt", "bgra", "-f", "rawvideo", "-"]);
  const luma = await grab(["-vf", `scale=${w}:${h}`, "-pix_fmt", "gray", "-f", "rawvideo", "-"]);
  const frame = await new Promise((resolve, reject) => {
    const matte = spawn(tool, [w * 4, h * 4, w, h, "accurate"].map(String));
    const chunks = [];
    matte.stdout.on("data", (d) => chunks.push(d));
    matte.on("error", reject);
    matte.on("close", () => resolve(Buffer.concat(chunks)));
    matte.stdin.end(pixels);
  });
  const on = (x, y) => frame[y * w + x] > 128;
  const rows = [];
  for (let y = 0; y < h; y++) {
    let minX = w;
    let maxX = -1;
    for (let x = 0; x < w; x++) if (on(x, y)) (minX = Math.min(minX, x), (maxX = x));
    if (maxX >= 0) rows.push({ y, minX, maxX });
  }
  if (!rows.length) return null;
  const k = 1920 / w;
  const top = rows[0].y;
  const headRows = rows.filter((r) => r.y < top + (rows.at(-1).y - top) * 0.3);
  const widest = rows.reduce((a, r) => (r.maxX - r.minX > a.maxX - a.minX ? r : a));
  const head = { x1: Math.min(...headRows.map((r) => r.minX)), x2: Math.max(...headRows.map((r) => r.maxX)) };
  // How bright the wall is behind the speaker (upper half, person excluded), left / centre / right.
  const wall = [0, 1, 2].map((third) => {
    let sum = 0;
    let n = 0;
    for (let y = 0; y < h / 2; y++)
      for (let x = Math.floor((third * w) / 3); x < Math.floor(((third + 1) * w) / 3); x++)
        if (!on(x, y)) (sum += luma[y * w + x], n++);
    return n ? Math.round(sum / n) : 128;
  });
  const box = {
    wall,
    headTop: Math.round(top * k),
    headLeft: Math.round(head.x1 * k),
    headRight: Math.round(head.x2 * k),
    shouldersY: Math.round((headRows.at(-1)?.y ?? top) * k),
    bodyLeft: Math.round(widest.minX * k),
    bodyRight: Math.round(widest.maxX * k),
  };
  fs.writeFileSync(cache, JSON.stringify({ ...known, [clip.file]: box }, null, 2));
  return box;
}

/** Where each B-roll lands in the exported cut: its anchor's take must be in the cut. */
function brollWindows(version) {
  const segments = version.segments.filter((s) => s.enabled !== false && s.out > s.in);
  const windows = [];
  for (const b of version.brolls ?? []) {
    let offset = 0;
    for (const seg of segments) {
      if (seg.sceneId === b.sceneId && b.t >= seg.in - 1e-3 && b.t < seg.out) {
        const start = offset + Math.max(0, b.t - seg.in);
        windows.push({ broll: b, start, end: start + b.duration });
        break;
      }
      offset += seg.out - seg.in;
    }
  }
  return windows.sort((a, b) => a.start - b.start);
}

module.exports = { DEFAULT_LIBRARY, PREVIEW_BRIDGE, brollDir, assetLibrary, writeBroll, renderBroll, brollWindows, brollHash, isScene, makeMatte, matteTool, speakerBox };
