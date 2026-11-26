// AI cutter for the main process: local whisper.cpp transcription, the OpenAI
// key kept in the macOS Keychain, and take picking by an OpenAI model.
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const https = require("node:https");
const path = require("node:path");
const media = require("./media");

const WHISPER = ["/opt/homebrew/bin/whisper-cli", "/usr/local/bin/whisper-cli"].find((p) => fs.existsSync(p)) ?? "whisper-cli";
const MODEL_NAME = "ggml-large-v3-turbo-q5_0.bin";
const MODEL_URL = `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${MODEL_NAME}`;
// Tests set SOLOCUT_KEYCHAIN_SERVICE so they never touch the user's real key.
const KEYCHAIN_SERVICE = process.env.SOLOCUT_KEYCHAIN_SERVICE || "SoloCut";
const KEYCHAIN_ACCOUNT = "openai-api-key";
const DEFAULT_LLM = "gpt-5";
const TRANSCRIPT_FORMAT = 7; // bump to invalidate cached transcripts
const FRAME_S = 0.02; // loudness frame used to find where words are actually voiced
const UTTERANCE_GAP = 0.6; // silence (s) that splits two utterances
const PIECE_GAP = 0.9; // silence (s) inside a chosen take that gets cut out
const PAD_IN = 0.1;
const PAD_OUT = 0.2;
const FILLERS = new Set(["um", "umm", "uh", "uhh", "erm", "hmm", "mm", "ah", "eh"]);

// ---- Whisper model ------------------------------------------------------------

const modelPath = (userData) => path.join(userData, "models", MODEL_NAME);

function download(url, file, onProgress, redirects = 0) {
  return new Promise((resolve, reject) => {
    https
      .get(url, { headers: { "User-Agent": "SoloCut" } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects < 5) {
          res.resume();
          resolve(download(new URL(res.headers.location, url).toString(), file, onProgress, redirects + 1));
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`Model download failed (HTTP ${res.statusCode})`));
          return;
        }
        const total = Number(res.headers["content-length"]) || 0;
        let received = 0;
        const out = fs.createWriteStream(file);
        res.on("data", (chunk) => {
          received += chunk.length;
          if (total) onProgress?.(received / total);
        });
        res.pipe(out);
        out.on("finish", () => out.close(() => resolve()));
        out.on("error", reject);
        res.on("error", reject);
      })
      .on("error", reject);
  });
}

async function ensureModel(userData, onProgress) {
  const file = modelPath(userData);
  if (fs.existsSync(file)) return file;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const part = file + ".part";
  await download(MODEL_URL, part, onProgress);
  fs.renameSync(part, file);
  return file;
}

// ---- Transcription ------------------------------------------------------------

const transcriptFile = (root, sceneId, camera) =>
  path.join(media.cacheDir(root), "transcripts", `${sceneId}-${camera}.json`);

function runWhisper(args, onProgress) {
  return new Promise((resolve, reject) => {
    const child = spawn(WHISPER, args);
    media.track(child);
    let stderr = "";
    child.stderr.on("data", (d) => {
      const text = d.toString();
      stderr = (stderr + text).slice(-4000);
      const m = /progress\s*=\s*(\d+)%/.exec(text);
      if (m) onProgress?.(Number(m[1]) / 100);
    });
    child.stdout.resume();
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`whisper-cli exited ${code}: ${stderr.slice(-800)}`))));
  });
}

/** Words in clip time from whisper's token JSON; DTW token times mark where each word starts. */
function parseWhisper(json) {
  const words = [];
  for (const seg of json.transcription ?? []) {
    const tokens = (seg.tokens ?? []).filter((t) => !t.text.startsWith("[_") && t.text.trim());
    // A repeated (hallucinated) segment has all its words stacked on one instant.
    const times = tokens.map((t) => t.t_dtw).filter((t) => t >= 0);
    const stacked = times.filter((t, i) => i > 0 && t === times[i - 1]).length;
    if (times.length >= 4 && stacked >= times.length / 2) continue;
    for (const tok of tokens) {
      const at = tok.t_dtw >= 0 ? tok.t_dtw / 100 : tok.offsets.from / 1000;
      if (tok.text.startsWith(" ") || !words.length) words.push({ w: tok.text.trim(), start: at, ps: [tok.p], segEnd: seg.offsets.to / 1000 });
      else {
        words.at(-1).w += tok.text;
        words.at(-1).ps.push(tok.p);
      }
    }
  }
  return words
    .filter((w) => /[a-z0-9]/i.test(w.w))
    .map((w, i, all) => ({
      w: w.w,
      start: w.start,
      end: Math.max(w.start + FRAME_S, Math.min(all[i + 1]?.start ?? w.segEnd, w.segEnd)),
      p: +(w.ps.reduce((x, y) => x + y, 0) / w.ps.length).toFixed(3),
    }));
}

/** Per-frame "is someone talking" from a 16-bit mono WAV, with a threshold adapted to the room. */
function voicedFrames(wavFile) {
  const buf = fs.readFileSync(wavFile);
  let pos = 12;
  while (pos < buf.length - 8 && buf.toString("ascii", pos, pos + 4) !== "data") pos += 8 + buf.readUInt32LE(pos + 4);
  const pcm = new Int16Array(buf.buffer, buf.byteOffset + pos + 8, Math.floor((buf.length - pos - 8) / 2));
  const size = Math.round(16000 * FRAME_S);
  const db = new Float32Array(Math.floor(pcm.length / size));
  for (let f = 0; f < db.length; f++) {
    let sum = 0;
    for (let i = f * size; i < (f + 1) * size; i++) sum += pcm[i] * pcm[i];
    db[f] = 10 * Math.log10(sum / size + 1);
  }
  const sorted = Float32Array.from(db).sort();
  const floor = sorted[Math.floor(sorted.length * 0.15)];
  const loud = sorted[Math.floor(sorted.length * 0.97)];
  const threshold = floor + 0.3 * (loud - floor);
  const voiced = Array.from(db, (d) => d > threshold);
  // Bridge short dips inside words (plosives, stops).
  for (let f = 1, last = -1; f < voiced.length; f++) {
    if (!voiced[f]) continue;
    if (last >= 0 && f - last > 1 && f - last <= 6) for (let k = last + 1; k < f; k++) voiced[k] = true;
    last = f;
  }
  return voiced;
}

/** Snap each word to the voice around it; a word with no voice near it is a whisper hallucination. */
function refineWords(words, voiced) {
  const out = [];
  for (const word of words) {
    const a = Math.max(0, Math.floor((word.start - 0.15) / FRAME_S));
    const b = Math.min(voiced.length - 1, Math.ceil(word.end / FRAME_S) - 1);
    let first = a;
    while (first <= b && !voiced[first]) first++;
    if (first > b) continue;
    // The word ends where its stretch of voice ends, not at the next word's start.
    let last = first;
    while (last < b && voiced[last + 1]) last++;
    out.push({ ...word, start: +(first * FRAME_S).toFixed(3), end: +((last + 1) * FRAME_S).toFixed(3) });
  }
  return out;
}

const toTimeline = (words, offset) =>
  words.map((w) => ({ ...w, start: +(w.start - offset).toFixed(3), end: +(w.end - offset).toFixed(3) }));

/** Transcribe one scene from the given camera's audio; cached per clip. */
async function transcribeScene({ root, userData, scene, camera, onProgress }) {
  const clip = scene.clips[camera];
  if (!clip) throw new Error(`${scene.name} has no ${camera} clip`);
  const cacheFile = transcriptFile(root, scene.id, camera);
  if (fs.existsSync(cacheFile)) {
    const cached = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    if (cached.file === clip.file && cached.model === MODEL_NAME && cached.format === TRANSCRIPT_FORMAT) {
      // Offsets can be nudged after transcription, so re-base the cached clip times.
      if (cached.offset !== clip.offset) return rebase(cached, clip.offset, cacheFile);
      return cached;
    }
  }
  const model = modelPath(userData);
  if (!fs.existsSync(model)) throw new Error("The whisper model is not downloaded yet");
  const dir = path.dirname(cacheFile);
  fs.mkdirSync(dir, { recursive: true });
  const wav = path.join(dir, `${scene.id}-${camera}.wav`);
  const outBase = path.join(dir, `${scene.id}-${camera}.whisper`);
  await media.extractWav(clip.file, wav);
  try {
    await runWhisper(
      ["-m", model, "-f", wav, "-l", "en", "-ojf", "-of", outBase, "-pp", "-np", "-nfa", "-dtw", "large.v3.turbo", "-mc", "0"],
      onProgress,
    );
    const raw = JSON.parse(fs.readFileSync(outBase + ".json", "utf8"));
    const words = toTimeline(refineWords(parseWhisper(raw), voicedFrames(wav)), clip.offset);
    const result = { sceneId: scene.id, camera, file: clip.file, offset: clip.offset, model: MODEL_NAME, format: TRANSCRIPT_FORMAT, words };
    fs.writeFileSync(cacheFile, JSON.stringify(result));
    return result;
  } finally {
    fs.rmSync(wav, { force: true });
    fs.rmSync(outBase + ".json", { force: true });
  }
}

function rebase(cached, offset, cacheFile) {
  const shift = cached.offset - offset;
  const words = cached.words.map((w) => ({ ...w, start: +(w.start + shift).toFixed(3), end: +(w.end + shift).toFixed(3) }));
  const result = { ...cached, offset, words };
  fs.writeFileSync(cacheFile, JSON.stringify(result));
  return result;
}

function loadTranscript(root, scene, camera) {
  const file = transcriptFile(root, scene.id, camera);
  if (!fs.existsSync(file)) return null;
  const t = JSON.parse(fs.readFileSync(file, "utf8"));
  if (t.file !== scene.clips[camera]?.file || t.format !== TRANSCRIPT_FORMAT) return null;
  return t.offset === scene.clips[camera].offset ? t : rebase(t, scene.clips[camera].offset, file);
}

const norm = (w) => w.toLowerCase().replace(/[^a-z0-9']/g, "");

/** Group words into utterances at pauses; ids are global (u1, u2, …) in recording order. */
function utterances(project, transcripts) {
  const list = [];
  for (const scene of project.scenes) {
    const t = transcripts[scene.id];
    if (!t) continue;
    let cur = null;
    for (const word of t.words) {
      if (!cur || word.start - cur.words.at(-1).end > UTTERANCE_GAP) {
        cur = { id: `u${list.length + 1}`, sceneId: scene.id, words: [] };
        list.push(cur);
      }
      cur.words.push(word);
    }
  }
  return list.map((u) => ({
    ...u,
    start: u.words[0].start,
    end: u.words.at(-1).end,
    text: u.words.map((w) => w.w).join(" "),
    confidence: +(u.words.reduce((a, w) => a + w.p, 0) / u.words.length).toFixed(2),
    fillers: u.words.filter((w) => FILLERS.has(norm(w.w))).length,
  }));
}

// ---- OpenAI key in the Keychain -------------------------------------------------

function security(args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/security", args);
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(err.trim() || `security exited ${code}`))));
    if (input) child.stdin.end(input);
    else child.stdin.end();
  });
}

async function getKey() {
  try {
    return await security(["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT, "-w"]);
  } catch {
    return null;
  }
}

async function listModels(key) {
  const res = await fetch("https://api.openai.com/v1/models", { headers: { Authorization: `Bearer ${key}` } });
  if (!res.ok) throw new Error(res.status === 401 ? "OpenAI rejected this key" : `OpenAI error ${res.status}`);
  const { data } = await res.json();
  return data.map((m) => m.id).filter((id) => /^(gpt-|o\d)/.test(id) && !/audio|realtime|transcribe|tts|image|search|instruct/.test(id)).sort();
}

/** Verify the key with OpenAI, then store it. `security -i` reads the command from stdin so the key never shows up in `ps`. */
async function setKey(key) {
  key = key.trim();
  if (!/^[\w-]{20,}$/.test(key)) throw new Error("That doesn't look like an OpenAI API key");
  const models = await listModels(key);
  await security(["-i"], `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${KEYCHAIN_ACCOUNT} -w "${key}"\n`);
  return { hint: hint(key), models };
}

async function clearKey() {
  await security(["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT]).catch(() => {});
}

const hint = (key) => (key ? `${key.slice(0, 3)}…${key.slice(-4)}` : null);

// ---- Take picking -----------------------------------------------------------------

const SYSTEM_PROMPT = `You are a video editor cutting a short spoken promo video. The speaker recorded it alone in front of three cameras, in one or more recording sessions ("scenes"). The raw recording contains retakes of the same sentence, false starts, pauses, filler words, self-talk ("okay", "let me do that again", "one more time"), and the sync clap.

You get the word-level transcript grouped into utterances (split at pauses), each with an id, scene, time range, whisper confidence (0-1, low means mumbled or unclear words) and filler count.

Your job:
1. Work out the intended script: the distinct sentences of the promo in their intended order. The speaker usually repeats a line until happy, then moves on. Later scenes may re-record parts or all of the script.
2. For every script line pick the single best take across all scenes. Judge only the spoken language: complete sentence, correct and natural English grammar, exact and clear wording, no stumbles, no repeated words, no fillers, no restarts, confident delivery (higher confidence), and consistency with the surrounding lines. When takes are equally good, prefer the later one.
3. Leave out everything that is not part of the final promo: self-talk, counting, the clap, abandoned partial takes, and anything said by other people in the room (for example an off-camera director giving feedback).

A take is a run of consecutive utterances in one scene (from = to when it is a single utterance). Use startsWith to give the first 3 to 6 words of the take exactly as they appear in the transcript, and endsWith for the last 3 to 6 words; this trims a restart or filler inside an utterance, so make startsWith point to where the clean delivery begins. The final cut should flow as one coherent promo.`;

const RESPONSE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["lines", "summary"],
  properties: {
    summary: { type: "string", description: "One or two sentences about the script and how the takes were chosen." },
    lines: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["text", "from", "to", "startsWith", "endsWith", "reason", "rejected"],
        properties: {
          text: { type: "string", description: "The line as spoken in the chosen take." },
          from: { type: "string", description: "First utterance id of the chosen take." },
          to: { type: "string", description: "Last utterance id of the chosen take (same scene)." },
          startsWith: { type: "string" },
          endsWith: { type: "string" },
          reason: { type: "string", description: "Short reason this take beats the others." },
          rejected: { type: "array", items: { type: "string" }, description: "Utterance ids of other takes of this line." },
        },
      },
    },
  },
};

function describe(utts, project) {
  const sceneName = Object.fromEntries(project.scenes.map((s) => [s.id, s.name]));
  return utts
    .map((u) => `${u.id} | ${sceneName[u.sceneId]} | ${u.start.toFixed(1)}-${u.end.toFixed(1)}s | conf ${u.confidence}${u.fillers ? ` | fillers ${u.fillers}` : ""} | ${u.text}`)
    .join("\n");
}

async function askOpenAI({ key, model, utts, project, context, extra = [], schema = RESPONSE_SCHEMA }) {
  const body = {
    model,
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      ...(context?.trim() ? [{ role: "user", content: `Context from the editor (names and terms whisper may mishear, goals for the cut):\n${context.trim()}` }] : []),
      { role: "user", content: `Transcript utterances (id | scene | time | confidence | text):\n\n${describe(utts, project)}` },
      ...extra,
    ],
    response_format: { type: "json_schema", json_schema: { name: "cut_plan", strict: true, schema } },
  };
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10 * 60 * 1000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error?.message ?? `OpenAI error ${res.status}`);
  const content = json.choices?.[0]?.message?.content;
  if (!content) throw new Error(json.choices?.[0]?.message?.refusal ?? "OpenAI returned no cut plan");
  return JSON.parse(content);
}

/** Index of the word run matching `phrase` inside words (last match for starts, first match after `after` for ends). */
function findPhrase(words, phrase, { last = false, after = 0 } = {}) {
  const target = phrase.split(/\s+/).map(norm).filter(Boolean);
  const keys = words.map((w) => norm(w.w));
  for (let len = Math.min(target.length, 6); len >= 2; len--) {
    const want = last ? target.slice(0, len) : target.slice(-len);
    const hits = [];
    for (let i = after; i + len <= keys.length; i++) if (want.every((w, j) => keys[i + j] === w)) hits.push(i);
    if (hits.length) return last ? hits.at(-1) : hits[0] + len - 1;
  }
  return -1;
}

/** Turn the model's plan into cut segments: word-accurate in/out, long pauses cut out. */
function planToSegments(plan, utts, project, camera) {
  const byId = Object.fromEntries(utts.map((u) => [u.id, u]));
  const segments = [];
  const lines = [];
  plan.lines.forEach((line, n) => {
    const a = byId[line.from];
    let b = byId[line.to] ?? a;
    if (!a) return;
    if (b.sceneId !== a.sceneId || utts.indexOf(b) < utts.indexOf(a)) b = a;
    const run = utts.slice(utts.indexOf(a), utts.indexOf(b) + 1).flatMap((u) => u.words);
    let first = findPhrase(run, line.startsWith, { last: true });
    if (first < 0) first = 0;
    let last = findPhrase(run, line.endsWith, { after: first });
    if (last < first) last = run.length - 1;
    const words = run.slice(first, last + 1);
    const scene = project.scenes.find((s) => s.id === a.sceneId);
    const all = utts.filter((u) => u.sceneId === a.sceneId).flatMap((u) => u.words);
    const voice = scene.clips[camera] ?? Object.values(scene.clips)[0];
    const lo = -voice.offset;
    const hi = voice.duration - voice.offset;
    // Split the take where the speaker paused, so dead air is cut.
    const pieces = [[words[0]]];
    for (let i = 1; i < words.length; i++) {
      if (words[i].start - words[i - 1].end > PIECE_GAP) pieces.push([]);
      pieces.at(-1).push(words[i]);
    }
    const label = `L${n + 1} · ${line.text.split(/\s+/).slice(0, 6).join(" ")}${line.text.split(/\s+/).length > 6 ? "…" : ""}`;
    pieces.forEach((piece, k) => {
      const firstIdx = all.indexOf(piece[0]);
      const lastIdx = all.indexOf(piece.at(-1));
      const prevEnd = firstIdx > 0 ? all[firstIdx - 1].end : -Infinity;
      const nextStart = lastIdx < all.length - 1 ? all[lastIdx + 1].start : Infinity;
      const inT = Math.max(lo, piece[0].start - PAD_IN, Math.min(piece[0].start, prevEnd + 0.03));
      const outT = Math.min(hi, piece.at(-1).end + PAD_OUT, Math.max(piece.at(-1).end, nextStart - 0.03));
      segments.push({
        sceneId: a.sceneId,
        in: +inT.toFixed(3),
        out: +outT.toFixed(3),
        label: pieces.length > 1 ? `${label} (${k + 1}/${pieces.length})` : label,
        enabled: true,
      });
    });
    lines.push({ n: n + 1, text: line.text, sceneId: a.sceneId, reason: line.reason, takes: 1 + line.rejected.length });
  });
  return { segments, lines };
}

/** Key (or test plan) and the transcript utterances every AI request starts from. */
async function prepare(root, project, camera) {
  // Tests can supply the model's answer instead of calling OpenAI.
  const fakePlan = process.env.SOLOCUT_AI_PLAN;
  const key = fakePlan ? null : await getKey();
  if (!key && !fakePlan) throw new Error("Add your OpenAI API key first");
  const transcripts = {};
  for (const scene of project.scenes) {
    const cam = scene.clips[camera] ? camera : Object.keys(scene.clips)[0];
    const t = loadTranscript(root, scene, cam);
    if (t) transcripts[scene.id] = t;
  }
  const utts = utterances(project, transcripts);
  if (!utts.length) throw new Error("Transcribe the footage first");
  return { key, fakePlan, utts };
}

async function aiCut({ root, project, camera, model, context }) {
  const { key, fakePlan, utts } = await prepare(root, project, camera);
  const plan = fakePlan
    ? JSON.parse(fs.readFileSync(fakePlan, "utf8"))
    : await askOpenAI({ key, model: model || DEFAULT_LLM, utts, project, context });
  const { segments, lines } = planToSegments(plan, utts, project, camera);
  if (!segments.length) throw new Error("The model did not pick any takes");
  return { segments, lines, summary: plan.summary, model: model || DEFAULT_LLM };
}

const REFINE_PROMPT = `You are now revising the current cut together with the editor, in a conversation. Each editor message asks for a change to the cut (shorter or longer, a different take for a line, dropping or reordering lines, tighter trims) and/or to its B-rolls.

When the cut should change, return the complete revised cut in "cut" (every line, in order), not only the changes. Keep every line the editor did not ask to change on the same take with the same startsWith/endsWith, so nothing moves unexpectedly. You can only use words that were actually spoken in the transcript. When only B-rolls change, set "cut" to null.

In "reply", tell the editor in one to three short sentences what you changed and, when length matters, the new approximate length. If the request is unclear or impossible, say so in "reply", set "cut" to null and return no B-roll changes.`;

const BROLL_PROMPT = `You can also add, change or remove B-rolls: short motion graphics (2 to 6 seconds) that play while the speaker keeps talking. There are two modes.

"scene" (the default, and what most B-rolls should be): graphics that live inside the shot, around the speaker, so the video feels produced rather than like slides. The background is the real footage (it is transparent in your HTML) and SoloCut cuts the speaker out with a person matte, so you have two layers:
- data-layer="behind": things on the wall behind the speaker. Big bold words or a number set across the wall so the speaker's head and shoulders cover part of them (that overlap is the effect: place the text so the head sits in front of its lower middle), framed photos hanging on the wall, shapes and lines.
- data-layer="front": things in front of the speaker. A lower third with name or title, a callout or stat bubble beside a shoulder, an arrow pointing at the speaker, a sticker. Never over the face.
Every visible element must sit inside a container with data-layer="behind" or data-layer="front". html, body and #root have a transparent background; do not paint a full-frame background. The speaker's position is given below in 1920x1080 coordinates; use it.

"full": a full-screen card that covers the speaker (paper background), for photo collages or screenshots that need the whole frame. Use it sparingly.

Each B-roll is a HyperFrames composition: one complete HTML document that follows these rules exactly.
- <head> has <meta charset="UTF-8">, <meta name="viewport" content="width=1920, height=1080"> and <script src="gsap.min.js"></script> (a local file). No other scripts, no web fonts, no network requests.
- html, body and #root are exactly 1920x1080 with overflow hidden.
- The root is <div id="root" data-composition-id="main" data-start="0" data-duration="D" data-width="1920" data-height="1080">, where D is the B-roll's duration.
- Every visible timed element has class="clip", data-start and data-duration within 0..D.
- All motion comes from one GSAP timeline, created paused and registered: window.__timelines = window.__timelines || {}; const tl = gsap.timeline({ paused: true }); ... window.__timelines["main"] = tl; tl.seek(0);
- Deterministic only: no Math.random, Date, setTimeout, setInterval, requestAnimationFrame, CSS animations or CSS transitions.
- Images only from the library below, referenced as assets/<path exactly as listed>; list every image you use in "assets".
- Look: a clean, modern brand style. Paper #f7f6f2, ink #27252c, muted #746b7d, violet #7851e8, deep violet #4d2aa1, light violet #916ef0. Arial/Helvetica text, headlines bold with tight letter-spacing; a Georgia italic accent word in violet, as an accent. Small uppercase letter-spaced violet eyebrow labels. Photos as white-bordered prints with a soft shadow, slightly rotated, with translucent violet tape, and a gentle Ken Burns zoom. Numbers count up. In "scene" mode, text on the wall should read against a light wall: ink or violet, very large (200 to 360 px for words behind the head). It is video: keep text short (six words at most per element), and keep the bottom 220 px free of text because captions sit there. Ease with power3.out, finish entrances within the first 0.8 s, then hold; keep the last 0.3 s still because SoloCut fades the B-roll out.

For each B-roll operation give: action (create, update or delete); id (the existing id for update and delete, "" for create); mode ("scene" or "full"); title (a few words); anchorText (three to six consecutive words exactly as spoken in the cut where the B-roll should start; "" on update keeps its place); duration in seconds; html (the full document; "" on update keeps the current one, "" on delete); assets. Return an empty "brolls" list when no B-roll changes.`;

const BROLL_OP_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["action", "id", "mode", "title", "anchorText", "duration", "html", "assets"],
  properties: {
    action: { type: "string", enum: ["create", "update", "delete"] },
    id: { type: "string" },
    mode: { type: "string", enum: ["scene", "full"] },
    title: { type: "string" },
    anchorText: { type: "string" },
    duration: { type: "number" },
    html: { type: "string" },
    assets: { type: "array", items: { type: "string" } },
  },
};

const REFINE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["reply", "cut", "brolls"],
  properties: {
    reply: { type: "string", description: "Short message to the editor about what changed." },
    cut: { anyOf: [RESPONSE_SCHEMA, { type: "null" }] },
    brolls: { type: "array", items: BROLL_OP_SCHEMA },
  },
};

/** The current cut as the model sees it: order, scene, timing and the words inside each segment. */
function describeCut(version, utts, project) {
  const sceneName = Object.fromEntries(project.scenes.map((s) => [s.id, s.name]));
  let total = 0;
  const rows = version.segments
    .filter((s) => s.enabled !== false && s.out > s.in)
    .map((seg, i) => {
      total += seg.out - seg.in;
      const words = utts
        .filter((u) => u.sceneId === seg.sceneId)
        .flatMap((u) => u.words.filter((w) => w.start >= seg.in - 0.05 && w.end <= seg.out + 0.15).map((w) => ({ ...w, u: u.id })));
      const ids = [...new Set(words.map((w) => w.u))].join("+") || "none";
      return `${i + 1}. ${sceneName[seg.sceneId]} | ${seg.in.toFixed(1)}-${seg.out.toFixed(1)}s | from ${ids} | "${words.map((w) => w.w).join(" ")}"`;
    });
  return `Current cut (${rows.length} segments, ${total.toFixed(1)}s total):\n${rows.join("\n")}`;
}

const AUTO_BROLL_INSTRUCTION = `Add B-rolls to this cut. Keep the cut exactly as it is (set "cut" to null). Pick the 3 to 5 moments that gain the most from visuals: workshops and the community, the platform and its apps, key numbers and bold claims. Spread them across the video, none during the opening line or while the speaker introduces himself, and never two back to back. Make each one distinct, and use the library photos where they fit. Make most of them "scene" B-rolls (words behind the speaker's head, callouts and lower thirds in front) and at most one "full" photo card.`;

/** First pass of an AI cut done, design its B-rolls: a chat turn with a fixed instruction that keeps the cut. */
async function autoBrolls({ root, project, version, camera, model, context, library, layout }) {
  const result = await refineCut({ root, project, version: { ...version, brolls: [], ai: undefined }, camera, model, context, instruction: AUTO_BROLL_INSTRUCTION, library, layout });
  return { brolls: result.brolls, reply: result.reply };
}

/** The words of the cut in play order, each tagged with its scene, for placing B-rolls on a phrase. */
function cutWords(segments, utts) {
  return segments
    .filter((s) => s.enabled !== false && s.out > s.in)
    .flatMap((seg) =>
      utts
        .filter((u) => u.sceneId === seg.sceneId)
        .flatMap((u) => u.words)
        .filter((w) => w.start >= seg.in - 0.05 && w.end <= seg.out + 0.15)
        .map((w) => ({ ...w, sceneId: seg.sceneId })),
    );
}

/** Scene and time of the first place the phrase is spoken in the cut. */
function anchorAt(words, phrase) {
  const target = phrase.split(/\s+/).map(norm).filter(Boolean);
  const keys = words.map((w) => norm(w.w));
  for (let len = Math.min(target.length, 6); len >= 2; len--) {
    for (let i = 0; i + len <= keys.length; i++) {
      if (target.slice(0, len).every((w, j) => keys[i + j] === w)) return { sceneId: words[i].sceneId, t: +words[i].start.toFixed(3) };
    }
  }
  return null;
}

function describeBrolls(brolls) {
  if (!brolls?.length) return "There are no B-rolls yet.";
  return `Current B-rolls:\n${brolls
    .map((b) => `--- id ${b.id} | ${b.mode ?? "full"} | "${b.title}" | starts at "${b.anchorText}" | ${b.duration}s | assets: ${b.assets.join(", ") || "none"}\n${b.html}`)
    .join("\n")}`;
}

/** Apply the model's B-roll operations; returns the new list and notes about anything skipped. */
function applyBrollOps(current, ops, words, library) {
  const list = [...(current ?? [])];
  const notes = [];
  const okAssets = (assets) => assets.filter((a) => library.includes(a));
  for (const op of ops ?? []) {
    const i = list.findIndex((b) => b.id === op.id);
    if (op.action === "delete") {
      if (i >= 0) list.splice(i, 1);
      continue;
    }
    const duration = Math.min(12, Math.max(1, op.duration || 4));
    const anchor = op.anchorText ? anchorAt(words, op.anchorText) : null;
    if (op.action === "create") {
      if (!anchor) {
        notes.push(`Skipped "${op.title}": couldn't find "${op.anchorText}" in the cut.`);
        continue;
      }
      if (!/data-composition-id="main"/.test(op.html) || !/__timelines/.test(op.html)) {
        notes.push(`Skipped "${op.title}": its HTML isn't a valid HyperFrames composition.`);
        continue;
      }
      const id = `br-${Math.random().toString(36).slice(2, 8)}`;
      const mode = op.mode === "full" ? "full" : "scene";
      list.push({ id, mode, title: op.title, anchorText: op.anchorText, ...anchor, duration, html: op.html, assets: okAssets(op.assets) });
    } else if (i >= 0) {
      // The mode follows the HTML: an update that keeps the HTML keeps the mode.
      const mode = op.html ? (op.mode === "full" ? "full" : "scene") : (list[i].mode ?? "full");
      const b = { ...list[i], title: op.title || list[i].title, mode, duration };
      if (op.anchorText) {
        if (anchor) Object.assign(b, { anchorText: op.anchorText, ...anchor });
        else notes.push(`Kept "${b.title}" in place: couldn't find "${op.anchorText}" in the cut.`);
      }
      if (op.html) Object.assign(b, { html: op.html, assets: okAssets(op.assets) });
      list[i] = b;
    }
  }
  return { brolls: list, notes };
}

/** One chat turn: revise the version's cut and/or B-rolls following the editor's instruction. */
async function refineCut({ root, project, version, camera, model, context, instruction, library, layout = "" }) {
  const { key, fakePlan, utts } = await prepare(root, project, camera);
  const history = (version.ai?.chat ?? []).map((m) => ({ role: m.role, content: m.text }));
  const extra = [
    { role: "system", content: REFINE_PROMPT },
    { role: "system", content: `${BROLL_PROMPT}\n\n${layout}\n\nImage library:\n${library.join("\n") || "(empty)"}` },
    ...history,
    { role: "user", content: `${describeCut(version, utts, project)}\n\n${describeBrolls(version.brolls)}\n\nEditor: ${instruction}` },
  ];
  const plan = fakePlan
    ? JSON.parse(fs.readFileSync(fakePlan, "utf8"))
    : await askOpenAI({ key, model: model || DEFAULT_LLM, utts, project, context, extra, schema: REFINE_SCHEMA });
  let segments = null;
  let lines = version.ai?.lines ?? [];
  let summary = version.ai?.summary ?? "";
  if (plan.cut) {
    ({ segments, lines } = planToSegments(plan.cut, utts, project, camera));
    if (!segments.length) throw new Error(plan.reply || "The model returned an empty cut");
    summary = plan.cut.summary;
  }
  const words = cutWords(segments ?? version.segments, utts);
  const { brolls, notes } = applyBrollOps(version.brolls, plan.brolls, words, library);
  const reply = [plan.reply || "Updated the cut.", ...notes].join("\n");
  return { segments, lines, summary, reply, brolls, model: model || DEFAULT_LLM };
}

// ---- Captions for the export ---------------------------------------------------

const CAPTION_CHARS = 42; // one comfortable line
const CAPTION_GAP = 0.6; // a pause this long starts a new caption
const CAPTION_HOLD = 0.4; // keep a caption up briefly after its last word

/**
 * Caption cues for each segment of a version, in seconds from that segment's
 * start, built from the word timings of the voice camera's transcript.
 * Returns null when a scene in the cut has no transcript.
 */
function captionCues(project, version) {
  const out = [];
  for (const seg of version.segments) {
    const scene = project.scenes.find((s) => s.id === seg.sceneId);
    const camera = scene.clips[version.audioCamera] ? version.audioCamera : Object.keys(scene.clips)[0];
    const transcript = loadTranscript(project.footageRoot, scene, camera);
    if (!transcript) return null;
    const words = transcript.words.filter((w) => w.start >= seg.in - 0.05 && w.end <= seg.out + 0.15);
    const cues = [];
    let cur = null;
    for (const w of words) {
      const prev = cur?.words.at(-1);
      const text = cur ? `${cur.text} ${w.w}` : w.w;
      const breakHere = !cur || text.length > CAPTION_CHARS || w.start - prev.end > CAPTION_GAP || (/[.?!]$/.test(prev.w) && cur.words.length >= 3);
      if (breakHere) {
        cur = { words: [w], text: w.w };
        cues.push(cur);
      } else {
        cur.words.push(w);
        cur.text = text;
      }
    }
    const dur = seg.out - seg.in;
    out.push(
      cues.map((c, i) => {
        const start = Math.max(0, c.words[0].start - seg.in);
        const next = cues[i + 1] ? cues[i + 1].words[0].start - seg.in : dur;
        return { start: +start.toFixed(3), end: +Math.min(dur, next, c.words.at(-1).end - seg.in + CAPTION_HOLD).toFixed(3), text: c.text };
      }),
    );
  }
  return out;
}

const stamp = (t, sep) => {
  const ms = Math.max(0, Math.round(t * 1000));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor(ms / 60000) % 60;
  const s = Math.floor(ms / 1000) % 60;
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  return sep === "," ? `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms % 1000, 3)}` : `${h}:${pad(m)}:${pad(s)}.${pad(Math.floor((ms % 1000) / 10))}`;
};

/** ASS subtitles for one segment, styled like the viewer captions (white on a soft dark box). */
function toAss(cues, W, H) {
  const size = Math.round(H * 0.045);
  const lines = cues.map((c) => `Dialogue: 0,${stamp(c.start)},${stamp(c.end)},Caption,,0,0,0,,${c.text.replace(/[{}]/g, "").replace(/\n/g, " ")}`);
  return `[Script Info]
ScriptType: v4.00+
PlayResX: ${W}
PlayResY: ${H}
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Caption,Arial,${size},&H00FFFFFF,&H00FFFFFF,&H5A000000,&H5A000000,0,0,0,0,100,100,0,0,3,${Math.round(size * 0.3)},0,2,${Math.round(W * 0.12)},${Math.round(W * 0.12)},${Math.round(H * 0.07)},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${lines.join("\n")}
`;
}

/** Every segment's cues shifted to where that segment lands in the cut. */
function flattenCues(cuesBySegment, segments) {
  const all = [];
  let offset = 0;
  cuesBySegment.forEach((cues, i) => {
    for (const c of cues) all.push({ ...c, start: offset + c.start, end: offset + c.end });
    offset += segments[i].out - segments[i].in;
  });
  return all;
}

/** One SRT for the whole export. */
function toSrt(cuesBySegment, segments) {
  return flattenCues(cuesBySegment, segments)
    .map((c, i) => `${i + 1}\n${stamp(c.start, ",")} --> ${stamp(c.end, ",")}\n${c.text}\n`)
    .join("\n");
}

module.exports = {
  MODEL_NAME,
  DEFAULT_LLM,
  WHISPER,
  modelPath,
  ensureModel,
  transcribeScene,
  loadTranscript,
  utterances,
  getKey,
  setKey,
  clearKey,
  listModels,
  hint,
  aiCut,
  refineCut,
  autoBrolls,
  describeCut,
  applyBrollOps,
  cutWords,
  anchorAt,
  planToSegments,
  findPhrase,
  captionCues,
  toAss,
  toSrt,
  flattenCues,
};
