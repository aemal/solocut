const { app, BrowserWindow, ipcMain, dialog, protocol, shell, net } = require("electron");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const media = require("./media");
const ai = require("./ai");
const broll = require("./broll");

const PROJECT_FILE = "solocut-project.json";
const LEGACY_PROJECT_FILE = "multicam-project.json";
// No default footage: SoloCut opens the last folder you used, or asks you to pick one.
const DEFAULT_FOOTAGE = null;
const settingsFile = () => path.join(app.getPath("userData"), "settings.json");

protocol.registerSchemesAsPrivileged([
  { scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

let win;
let footageRoot = null;
let mediaPort = 0;

function readSettings() {
  try {
    return JSON.parse(fs.readFileSync(settingsFile(), "utf8"));
  } catch {
    return {};
  }
}

function writeSettings(patch) {
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify({ ...readSettings(), ...patch }, null, 2));
}

/** Local HTTP server with Range support so <video> can seek large files. */
const PREVIEW_TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".webp": "image/webp", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".svg": "image/svg+xml", ".avif": "image/avif" };

/** /broll/<id>/<file>: a B-roll composition folder, so the viewer can preview it live. */
function serveBroll(url, res) {
  const [, , id, ...rest] = url.pathname.split("/").map(decodeURIComponent);
  const dir = footageRoot && id ? broll.brollDir(footageRoot, id) : null;
  const file = dir && path.resolve(dir, rest.join("/") || "index.html");
  if (!file || !file.startsWith(path.resolve(dir) + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404).end();
    return;
  }
  const type = PREVIEW_TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream";
  let body = fs.readFileSync(file);
  if (path.basename(file) === "index.html") body = body.toString().replace(/<\/body>/i, `${broll.PREVIEW_BRIDGE}</body>`);
  res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store" }).end(body);
}

function startMediaServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname.startsWith("/broll/")) return serveBroll(url, res);
    const file = url.searchParams.get("p");
    const allowed = file && footageRoot && path.resolve(file).startsWith(path.resolve(footageRoot) + path.sep);
    if (!allowed || !fs.existsSync(file)) {
      res.writeHead(404).end();
      return;
    }
    const size = fs.statSync(file).size;
    const type = /\.mp4$/i.test(file) ? "video/mp4" : "video/quicktime";
    const range = /bytes=(\d*)-(\d*)/.exec(req.headers.range || "");
    const headers = { "Accept-Ranges": "bytes", "Content-Type": type, "Access-Control-Allow-Origin": "*" };
    if (range) {
      const start = range[1] ? Number(range[1]) : 0;
      const end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      res.writeHead(206, { ...headers, "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": end - start + 1 });
      fs.createReadStream(file, { start, end }).pipe(res);
    } else {
      res.writeHead(200, { ...headers, "Content-Length": size });
      fs.createReadStream(file).pipe(res);
    }
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

/** Projects from before the SoloCut rename used other file and cache names. */
function migrateLegacy(root) {
  const legacy = path.join(root, LEGACY_PROJECT_FILE);
  if (fs.existsSync(legacy) && !fs.existsSync(path.join(root, PROJECT_FILE))) fs.renameSync(legacy, path.join(root, PROJECT_FILE));
  const oldCache = path.join(root, ".multicam");
  const newCache = path.join(root, media.CACHE_DIR);
  const busy = fs.existsSync(oldCache) && fs.readdirSync(path.join(oldCache, "proxies"), { recursive: true }).some((f) => String(f).endsWith(".part.mp4"));
  if (fs.existsSync(oldCache) && !fs.existsSync(newCache) && !busy) fs.renameSync(oldCache, newCache);
}

async function openProject(root) {
  footageRoot = root;
  writeSettings({ lastFolder: root });
  migrateLegacy(root);
  const file = path.join(root, PROJECT_FILE);
  if (fs.existsSync(file)) {
    const project = JSON.parse(fs.readFileSync(file, "utf8"));
    project.footageRoot = root;
    // Proxy paths are derived, so a moved cache folder never breaks a project.
    for (const scene of project.scenes)
      for (const [cam, clip] of Object.entries(scene.clips)) clip.proxy = media.proxyPathFor(root, cam, clip.file);
    // B-roll folders are rebuilt from the project when missing (the HTML lives in the project file).
    const library = project.ai?.assetsDir || broll.DEFAULT_LIBRARY;
    for (const v of project.versions)
      for (const b of v.brolls ?? []) if (!fs.existsSync(path.join(broll.brollDir(root, b.id), "index.html"))) broll.writeBroll(root, b, library);
    return { project, file, isNew: false };
  }
  send("status", { message: "Scanning footage…" });
  const scanned = await media.scanFootage(root);
  const now = new Date().toISOString();
  const audioCamera = scanned.cameras[0]?.id ?? "camera1";
  const project = {
    schema: 1,
    footageRoot: root,
    createdAt: now,
    updatedAt: now,
    referenceCamera: audioCamera,
    cameras: scanned.cameras,
    scenes: scanned.scenes.map((s) => ({ ...s, synced: false })),
    activeVersionId: "v1",
    versions: [{ id: "v1", name: "Version 1", audioCamera, segments: [], angles: {}, createdAt: now }],
    render: { quality: "1080p", outputs: [] },
  };
  fs.writeFileSync(file, JSON.stringify(project, null, 2));
  return { project, file, isNew: true };
}

ipcMain.handle("init", async () => {
  const { lastFolder } = readSettings();
  const candidate = [lastFolder, DEFAULT_FOOTAGE].find((p) => p && fs.existsSync(p));
  return { mediaPort, lastFolder: candidate ?? null };
});

ipcMain.handle("choose-folder", async () => {
  const result = await dialog.showOpenDialog(win, {
    title: "Choose the footage folder (with raw/camera1, raw/camera2, …)",
    properties: ["openDirectory"],
  });
  return result.canceled ? null : result.filePaths[0];
});

ipcMain.handle("open-project", (_e, root) => openProject(root));

ipcMain.handle("rescan", async (_e, root) => {
  const file = path.join(root, PROJECT_FILE);
  if (fs.existsSync(file)) fs.renameSync(file, file.replace(/\.json$/, `.backup-${Date.now()}.json`));
  return openProject(root);
});

ipcMain.handle("save-project", (_e, project) => {
  const file = path.join(project.footageRoot, PROJECT_FILE);
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify({ ...project, updatedAt: new Date().toISOString() }, null, 2));
  fs.renameSync(tmp, file);
  return file;
});

ipcMain.handle("ensure-proxies", async (_e, project) => {
  if (process.env.SOLOCUT_NO_PROXIES) return [];
  const clips = project.scenes.flatMap((s) => Object.values(s.clips));
  const missing = clips.filter((c) => !fs.existsSync(c.proxy) && !media.proxyInProgress(c));
  for (let i = 0; i < missing.length; i++) {
    const clip = missing[i];
    await media.makeProxy(clip, (p) =>
      send("progress", { task: "proxies", label: `Proxy ${i + 1}/${missing.length}: ${path.basename(clip.file)}`, value: (i + p) / missing.length }),
    );
  }
  send("progress", { task: "proxies", value: 1, label: "Proxies ready" });
  return clips.map((c) => ({ proxy: c.proxy, ready: fs.existsSync(c.proxy) }));
});

ipcMain.handle("sync-scene", (_e, { scene, referenceCamera }) => media.syncScene(scene, referenceCamera));

ipcMain.handle("waveform", (_e, clip) => media.waveform(footageRoot, clip));

ipcMain.handle("file-exists", (_e, files) => files.map((f) => fs.existsSync(f)));

ipcMain.handle("render", async (_e, { project, versionId, quality }) => {
  const version = project.versions.find((v) => v.id === versionId);
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
  const safeName = version.name.replace(/[^\w.-]+/g, "-").replace(/^-|-$/g, "") || "version";
  const outDir = path.join(project.footageRoot, "exports");
  fs.mkdirSync(outDir, { recursive: true });
  const burn = !!project.render.captions;
  const outFile = path.join(outDir, `${safeName}-${quality}${burn ? "-captions" : ""}-${stamp}.mp4`);
  const enabled = { ...version, segments: version.segments.filter((s) => s.enabled !== false && s.out > s.in) };
  fs.writeFileSync(outFile.replace(/\.mp4$/, ".edit.json"), JSON.stringify({ version: enabled, scenes: project.scenes, quality, captions: burn }, null, 2));
  return exportCut({ project, version: enabled, outFile, quality, burn, srt: true });
});

/** A short render around one B-roll (half a second either side), to check the depth effect. */
ipcMain.handle("broll-preview", async (_e, { project, versionId, brollId }) => {
  const version = project.versions.find((v) => v.id === versionId);
  const enabled = { ...version, segments: version.segments.filter((s) => s.enabled !== false && s.out > s.in) };
  const w = broll.brollWindows(enabled).find((x) => x.broll.id === brollId);
  if (!w) throw new Error("This B-roll's take isn't in the cut.");
  const [from, to] = [Math.max(0, w.start - 0.5), w.end + 0.5];
  const segments = [];
  let offset = 0;
  for (const seg of enabled.segments) {
    const len = seg.out - seg.in;
    const a = Math.max(from, offset);
    const b = Math.min(to, offset + len);
    if (b - a > 0.05) segments.push({ ...seg, in: seg.in + (a - offset), out: seg.in + (b - offset) });
    offset += len;
  }
  const dir = path.join(media.cacheDir(project.footageRoot), "previews");
  fs.mkdirSync(dir, { recursive: true });
  const outFile = path.join(dir, `${brollId}.mp4`);
  await exportCut({ project, version: { ...enabled, segments, brolls: [w.broll] }, outFile, quality: "1080p", burn: !!project.render.captions, srt: false });
  if (!process.env.SOLOCUT_NO_OPEN) shell.openPath(outFile);
  return outFile;
});

async function exportCut({ project, version, outFile, quality, burn, srt }) {
  const enabled = version;
  // Captions come from the whisper transcript; an .srt is saved next to every export that has one.
  const cues = ai.captionCues(project, enabled);
  if (burn && !cues) throw new Error("Captions need a transcript: transcribe the footage in the AI cut tab first, or turn captions off.");
  if (cues && srt) fs.writeFileSync(outFile.replace(/\.mp4$/, ".srt"), ai.toSrt(cues, enabled.segments));
  const [W, H] = quality === "4k" ? [3840, 2160] : [1920, 1080];
  const progress = (label) => (value) => send("progress", { task: "render", value, label });
  const windows = broll.brollWindows(enabled);
  if (!windows.length) {
    await media.renderVersion({
      project,
      version: enabled,
      outFile,
      quality,
      captions: burn ? cues.map((c) => (c.length ? ai.toAss(c, W, H) : null)) : null,
      onProgress: progress(`Rendering ${version.name}`),
      onLog: (line) => send("render-log", line),
    });
    return outFile;
  }
  // With B-rolls: render them with HyperFrames, render the cut, then composite (captions go on top).
  const library = project.ai?.assetsDir || broll.DEFAULT_LIBRARY;
  const placed = [];
  for (let i = 0; i < windows.length; i++) {
    const w = windows[i];
    const layers = await broll.renderBroll(project.footageRoot, w.broll, library, progress(`B-roll ${i + 1}/${windows.length}: ${w.broll.title}`));
    placed.push({ ...layers, start: w.start, end: w.end, title: w.broll.title });
  }
  const base = outFile.replace(/\.mp4$/, ".base.mp4");
  const mattes = [];
  try {
    await media.renderVersion({
      project,
      version: enabled,
      outFile: base,
      quality,
      onProgress: progress(`Rendering ${version.name}`),
      onLog: (line) => send("render-log", line),
    });
    // In-scene B-rolls with a behind layer need the speaker cut out of that stretch of the cut.
    for (const w of placed.filter((x) => x.behind)) {
      send("progress", { task: "render", value: 0.5, label: `Cutting you out for “${w.title}”` });
      w.matte = await broll.makeMatte({
        userData: app.getPath("userData"),
        file: base,
        start: w.start,
        duration: w.end - w.start,
        out: outFile.replace(/\.mp4$/, `.matte-${mattes.length}.mp4`),
        W,
        H,
      });
      mattes.push(w.matte);
    }
    const ass = burn ? ai.toAss(ai.flattenCues(cues, enabled.segments), W, H) : null;
    await media.overlayBrolls({ base, windows: placed, ass, outFile, quality, onProgress: progress("Adding B-rolls") });
  } finally {
    for (const f of [base, ...mattes]) fs.rmSync(f, { force: true });
  }
  send("progress", { task: "render", value: 1, label: `Rendered ${version.name}` });
  return outFile;
}

// ---- AI cutter ----------------------------------------------------------------

/** The speaker's position in each scene's main-camera frame, for the B-roll prompt. Empty when the matte tool is unavailable. */
async function speakerLayout(project, camera) {
  const lines = [];
  for (const scene of project.scenes) {
    const clip = scene.clips[camera] ?? Object.values(scene.clips)[0];
    try {
      const b = await broll.speakerBox({ userData: app.getPath("userData"), root: project.footageRoot, clip });
      const tone = (l) => (l < 90 ? "dark (use white or light violet text)" : l > 160 ? "light (use ink or violet text)" : "mid-tone (use white text with a soft shadow, or a backing shape)");
      if (b)
        lines.push(
          `${scene.name}: head x ${b.headLeft}-${b.headRight}, top of head y ${b.headTop}, shoulders from y ${b.shouldersY}, body x ${b.bodyLeft}-${b.bodyRight}. ` +
            (b.wall ? `Wall behind, upper half: left third ${tone(b.wall[0])}, middle ${tone(b.wall[1])}, right third ${tone(b.wall[2])}.` : ""),
        );
    } catch {
      return "";
    }
  }
  return lines.length ? `Speaker position (1920x1080, main camera, which in-scene B-rolls always use):\n${lines.join("\n")}` : "";
}

async function aiStatus(project) {
  const key = await ai.getKey();
  const camera = project.versions.find((v) => v.id === project.activeVersionId)?.audioCamera ?? "camera1";
  return {
    whisper: fs.existsSync(ai.WHISPER),
    modelReady: fs.existsSync(ai.modelPath(app.getPath("userData"))),
    keyHint: ai.hint(key),
    defaultModel: ai.DEFAULT_LLM,
    transcribed: Object.fromEntries(
      project.scenes.map((s) => {
        const cam = s.clips[camera] ? camera : Object.keys(s.clips)[0];
        return [s.id, ai.loadTranscript(project.footageRoot, s, cam)?.words.length ?? null];
      }),
    ),
  };
}

ipcMain.handle("ai-status", (_e, project) => aiStatus(project));

ipcMain.handle("ai-download-model", async () => {
  await ai.ensureModel(app.getPath("userData"), (value) => send("progress", { task: "ai", value, label: "Downloading whisper model" }));
  send("progress", { task: "ai", value: 1, label: "Whisper model ready" });
});

ipcMain.handle("ai-transcribe", async (_e, { project, camera }) => {
  const scenes = project.scenes;
  for (let i = 0; i < scenes.length; i++) {
    const scene = scenes[i];
    const cam = scene.clips[camera] ? camera : Object.keys(scene.clips)[0];
    const report = (p) => send("progress", { task: "ai", value: (i + p) / scenes.length, label: `Transcribing ${scene.name} (${i + 1}/${scenes.length})` });
    report(0);
    await ai.transcribeScene({ root: project.footageRoot, userData: app.getPath("userData"), scene, camera: cam, onProgress: report });
  }
  send("progress", { task: "ai", value: 1, label: "Transcripts ready" });
  return aiStatus(project);
});

ipcMain.handle("ai-transcripts", (_e, { project, camera }) => {
  const transcripts = {};
  for (const scene of project.scenes) {
    const cam = scene.clips[camera] ? camera : Object.keys(scene.clips)[0];
    const t = ai.loadTranscript(project.footageRoot, scene, cam);
    if (t) transcripts[scene.id] = t;
  }
  return ai.utterances(project, transcripts).map(({ words, ...u }) => u);
});

// The key itself never leaves the main process; the window only sees a hint.
ipcMain.handle("ai-set-key", (_e, key) => ai.setKey(key));
ipcMain.handle("ai-clear-key", () => ai.clearKey());
ipcMain.handle("ai-models", async () => {
  const key = await ai.getKey();
  return key ? ai.listModels(key) : [];
});

ipcMain.handle("ai-cut", async (_e, { project, camera, model, context, brolls: withBrolls }) => {
  const result = await ai.aiCut({ root: project.footageRoot, project, camera, model, context });
  if (!withBrolls) return { ...result, brolls: [] };
  send("progress", { task: "ai", value: 0.5, label: "Designing B-rolls…" });
  const dir = project.ai?.assetsDir || broll.DEFAULT_LIBRARY;
  const version = { audioCamera: camera, segments: result.segments, brolls: [] };
  try {
    const layout = await speakerLayout(project, camera);
    const auto = await ai.autoBrolls({ root: project.footageRoot, project, version, camera, model, context, library: broll.assetLibrary(dir), layout });
    for (const b of auto.brolls) broll.writeBroll(project.footageRoot, b, dir);
    return { ...result, brolls: auto.brolls, brollNote: auto.reply };
  } catch (e) {
    // The cut is still good; say why the B-rolls are missing instead of failing it.
    return { ...result, brolls: [], brollNote: `No B-rolls this time: ${e.message}` };
  } finally {
    send("progress", { task: "ai", value: 1, label: "AI cut ready" });
  }
});

ipcMain.handle("broll-library", (_e, project) => {
  const dir = project.ai?.assetsDir || broll.DEFAULT_LIBRARY;
  return { dir, images: broll.assetLibrary(dir) };
});

ipcMain.handle("choose-library", async () => {
  const result = await dialog.showOpenDialog(win, { title: "Choose a folder of images for B-rolls", properties: ["openDirectory"] });
  return result.canceled ? null : result.filePaths[0];
});

ipcMain.handle("ai-refine", async (_e, { project, versionId, model, context, instruction }) => {
  const version = project.versions.find((v) => v.id === versionId);
  const dir = project.ai?.assetsDir || broll.DEFAULT_LIBRARY;
  const library = broll.assetLibrary(dir);
  const layout = await speakerLayout(project, version.audioCamera);
  const result = await ai.refineCut({ root: project.footageRoot, project, version, camera: version.audioCamera, model, context, instruction, library, layout });
  // Write each composition so the viewer can preview it straight away.
  for (const b of result.brolls) broll.writeBroll(project.footageRoot, b, dir);
  return result;
});

ipcMain.handle("reveal", (_e, file) => shell.showItemInFolder(file));
ipcMain.handle("open-path", (_e, file) => shell.openPath(file));

async function createWindow() {
  win = new BrowserWindow({
    width: 1600,
    height: 1000,
    minWidth: 1200,
    minHeight: 760,
    title: "SoloCut",
    icon: path.join(__dirname, "..", "build", "icon.png"),
    backgroundColor: "#f7f6f2",
    titleBarStyle: "hiddenInset",
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, sandbox: false },
  });
  const devUrl = process.env.ELECTRON_START_URL;
  await win.loadURL(devUrl || "app://local/index.html");
}

app.whenReady().then(async () => {
  if (process.platform === "darwin") app.dock?.setIcon(path.join(__dirname, "..", "build", "icon.png"));
  mediaPort = await startMediaServer();
  const outDir = path.join(__dirname, "..", "out");
  protocol.handle("app", (request) => {
    const { pathname } = new URL(request.url);
    let file = path.join(outDir, decodeURIComponent(pathname));
    if (!file.startsWith(outDir)) return new Response("Not found", { status: 404 });
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, "index.html");
    if (!fs.existsSync(file) && fs.existsSync(file + ".html")) file += ".html";
    return net.fetch(pathToFileURL(file).toString());
  });
  await createWindow();
  app.on("activate", () => BrowserWindow.getAllWindows().length === 0 && createWindow());
});

app.on("window-all-closed", () => app.quit());
app.on("will-quit", () => media.killAll());
