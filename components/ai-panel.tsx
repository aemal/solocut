"use client";

import { Button, ProgressBar } from "@heroui/react";
import { Check, Clapperboard, Download, KeyRound, SendHorizontal, Shuffle, Sparkles, Trash2, Undo2, Wand2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { randomAngles } from "@/lib/auto-angles";
import { brollWindows, formatTime, uid } from "@/lib/project";
import type { AiStatus, BRoll, ChatMessage, MulticamApi, Progress, Project, Version } from "@/lib/types";

type Update = (fn: (p: Project) => Project) => void;
type UpdateVersion = (fn: (v: Version) => Version) => void;

// Optional context for the AI, for example the product name, how the speaker's name is spelled and what the video is for.
const DEFAULT_CONTEXT = "";

const errorText = (e: unknown) => (e instanceof Error ? e.message.replace(/^Error invoking remote method '[\w-]+': (Error: )?/, "") : String(e));

/** AI cutter: local whisper transcript + OpenAI picks the best take of every line. */
export function AiPanel({
  api,
  project,
  version,
  progress,
  update,
  updateVersion,
  onTranscribed,
  onCreated,
}: {
  api: MulticamApi;
  project: Project;
  version: Version;
  progress?: Progress;
  update: Update;
  updateVersion: UpdateVersion;
  onTranscribed(): void;
  onCreated(): void;
}) {
  const [status, setStatus] = useState<AiStatus | null>(null);
  const [busy, setBusy] = useState<"" | "model" | "transcribe" | "key" | "cut" | "chat">("");
  const [draft, setDraft] = useState("");
  const chatEnd = useRef<HTMLDivElement>(null);
  const [error, setError] = useState("");
  const [keyDraft, setKeyDraft] = useState("");
  const [editingKey, setEditingKey] = useState(false);
  const [models, setModels] = useState<string[]>([]);
  const camera = version.audioCamera;
  const settings = {
    model: project.ai?.model ?? status?.defaultModel ?? "gpt-5",
    context: project.ai?.context ?? DEFAULT_CONTEXT,
    autoBrolls: project.ai?.autoBrolls ?? true,
  };

  const refresh = useCallback(async () => setStatus(await api.aiStatus(project)), [api, project]);
  useEffect(() => {
    refresh();
    // Only re-check when the footage or voice camera changes, not on every edit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, project.footageRoot, camera]);
  useEffect(() => {
    if (status?.keyHint) api.aiModels().then(setModels, () => {});
  }, [api, status?.keyHint]);

  const run = async (kind: typeof busy, fn: () => Promise<unknown>) => {
    setError("");
    setBusy(kind);
    try {
      await fn();
      return true;
    } catch (e) {
      setError(errorText(e));
      return false;
    } finally {
      setBusy("");
    }
  };

  const setSettings = (patch: Partial<typeof settings>) => update((p) => ({ ...p, ai: { ...settings, ...patch } }));

  const scenesDone = status ? Object.values(status.transcribed).filter((n) => n !== null).length : 0;
  const words = status ? Object.values(status.transcribed).reduce<number>((a, n) => a + (n ?? 0), 0) : 0;
  const allTranscribed = !!status && scenesDone === project.scenes.length;
  const ready = allTranscribed && !!status?.keyHint;

  async function createCut() {
    const result = await api.aiCut(project, { camera, model: settings.model, context: settings.context, brolls: settings.autoBrolls });
    const seed = Date.now();
    update((p) => {
      const id = uid("v");
      const n = p.versions.filter((v) => v.ai).length + 1;
      const v: Version = {
        id,
        name: `AI cut ${n}`,
        audioCamera: camera,
        segments: result.segments.map((s) => ({ ...s, id: uid("seg") })),
        angles: {},
        brolls: result.brolls,
        createdAt: new Date().toISOString(),
        ai: {
          model: result.model,
          summary: result.summary,
          lines: result.lines,
          seed,
          chat: result.brollNote ? [{ role: "assistant", text: result.brollNote, at: new Date().toISOString() }] : [],
        },
      };
      v.angles = randomAngles(p, v, camera, seed);
      return { ...p, versions: [...p.versions, v], activeVersionId: id };
    });
    onCreated();
  }

  // Chat: each message asks the AI to revise the whole cut; the previous cut is kept for Undo.
  async function sendChat(preset?: string) {
    const instruction = (preset ?? draft).trim();
    if (!instruction) return;
    const now = () => new Date().toISOString();
    const userMsg: ChatMessage = { role: "user", text: instruction, at: now() };
    setDraft("");
    const ok = await run("chat", async () => {
      const result = await api.aiRefine(project, { versionId: version.id, model: settings.model, context: settings.context, instruction });
      updateVersion((v) => {
        const seed = v.ai?.seed ?? Date.now();
        const next: Version = { ...v, brolls: result.brolls };
        // A null cut means only B-rolls changed: keep the takes. The same seed gives the same angles,
        // re-planned so the main camera holds while each in-scene B-roll plays.
        if (result.segments) next.segments = result.segments.map((s) => ({ ...s, id: uid("seg") }));
        next.angles = randomAngles(project, next, v.audioCamera, seed);
        next.ai = {
          model: result.model,
          summary: result.summary,
          lines: result.lines,
          seed,
          chat: [...(v.ai?.chat ?? []), userMsg, { role: "assistant", text: result.reply, at: now() }],
          undo: { segments: v.segments, angles: v.angles, summary: v.ai?.summary ?? "", lines: v.ai?.lines ?? [], brolls: v.brolls },
        };
        return next;
      });
    });
    // Keep what was typed when the request failed, so it can be sent again.
    if (!ok && !preset) setDraft(instruction);
  }

  const undo = () =>
    updateVersion((v) => {
      if (!v.ai?.undo) return v;
      const { segments, angles, summary, lines, brolls } = v.ai.undo;
      const chat = [...(v.ai.chat ?? []), { role: "assistant" as const, text: "Undid the last change.", at: new Date().toISOString() }];
      return { ...v, segments, angles, brolls, ai: { ...v.ai, summary, lines, chat, undo: undefined } };
    });

  const chat = version.ai?.chat ?? [];
  useEffect(() => {
    chatEnd.current?.scrollIntoView({ block: "nearest" });
  }, [chat.length, busy]);

  const shuffle = () =>
    updateVersion((v) => {
      const seed = Date.now();
      return { ...v, angles: randomAngles(project, v, v.audioCamera, seed), ai: v.ai ? { ...v.ai, seed } : v.ai };
    });

  const showProgress = progress && progress.value < 1 && (busy === "model" || busy === "transcribe");

  return (
    <div className="scroll-y -mr-1 flex min-h-0 flex-1 flex-col gap-3 pr-1 text-[12px]">
      <Step n={1} title="Transcribe locally" done={allTranscribed}>
        {!status ? (
          <p className="text-[var(--muted-ink)]">Checking…</p>
        ) : !status.whisper ? (
          <p className="text-[#b4234b]">whisper-cli not found. Install it with: brew install whisper-cpp</p>
        ) : !status.modelReady ? (
          <Button size="sm" variant="secondary" isDisabled={!!busy} onPress={() => run("model", async () => (await api.aiDownloadModel(), await refresh()))}>
            <Download size={14} /> {busy === "model" ? "Downloading…" : "Download whisper model (574 MB)"}
          </Button>
        ) : allTranscribed ? (
          <p className="text-[var(--muted-ink)]">
            {scenesDone} scenes · {words.toLocaleString()} words from {project.cameras.find((c) => c.id === camera)?.name ?? camera}
          </p>
        ) : (
          <Button
            size="sm"
            variant="secondary"
            isDisabled={!!busy}
            onPress={() =>
              run("transcribe", async () => {
                setStatus(await api.aiTranscribe(project, camera));
                onTranscribed();
              })
            }
          >
            <Wand2 size={14} /> {busy === "transcribe" ? "Transcribing…" : `Transcribe ${project.scenes.length - scenesDone} scenes with whisper`}
          </Button>
        )}
        {showProgress && (
          <div className="mt-2">
            <ProgressBar aria-label={progress.label} value={progress.value * 100} size="sm">
              <ProgressBar.Track>
                <ProgressBar.Fill />
              </ProgressBar.Track>
            </ProgressBar>
            <p className="mt-1 text-[11px] text-[var(--muted-ink)]">{progress.label}</p>
          </div>
        )}
      </Step>

      <Step n={2} title="OpenAI key" done={!!status?.keyHint}>
        {status?.keyHint && !editingKey ? (
          <div className="flex items-center gap-1">
            <KeyRound size={13} className="text-[var(--violet)]" />
            <span className="flex-1 text-[var(--muted-ink)]">
              In Keychain · <span className="mono">{status.keyHint}</span>
            </span>
            <Button size="sm" variant="ghost" onPress={() => setEditingKey(true)}>
              Replace
            </Button>
            <Button
              isIconOnly
              size="sm"
              variant="ghost"
              aria-label="Remove key from Keychain"
              onPress={() => run("key", async () => (await api.aiClearKey(), await refresh()))}
            >
              <Trash2 size={13} />
            </Button>
          </div>
        ) : (
          <form
            className="flex gap-1"
            onSubmit={(e) => {
              e.preventDefault();
              run("key", async () => {
                const { models } = await api.aiSetKey(keyDraft);
                setModels(models);
                setKeyDraft("");
                setEditingKey(false);
                await refresh();
              });
            }}
          >
            <input
              type="password"
              autoComplete="off"
              placeholder="sk-…"
              value={keyDraft}
              onChange={(e) => setKeyDraft(e.target.value)}
              className="field min-w-0 flex-1"
              aria-label="OpenAI API key"
            />
            <Button size="sm" type="submit" variant="primary" isDisabled={!keyDraft.trim() || busy === "key"}>
              {busy === "key" ? "Checking…" : "Save"}
            </Button>
          </form>
        )}
        {(!status?.keyHint || editingKey) && (
          <p className="mt-1 text-[11px] text-[var(--muted-ink)]">Checked with OpenAI, then stored in your macOS Keychain. It never leaves this Mac except to OpenAI.</p>
        )}
      </Step>

      <Step n={3} title="Pick the best takes" done={!!version.ai}>
        <label className="mb-1 block text-[11px] text-[var(--muted-ink)]" htmlFor="ai-model">
          Model
        </label>
        <input
          id="ai-model"
          list="ai-models"
          value={settings.model}
          onChange={(e) => setSettings({ model: e.target.value })}
          className="field mono mb-2 w-full"
        />
        <datalist id="ai-models">
          {models.map((m) => (
            <option key={m} value={m} />
          ))}
        </datalist>
        <label className="mb-1 block text-[11px] text-[var(--muted-ink)]" htmlFor="ai-context">
          Context for the AI
        </label>
        <textarea
          id="ai-context"
          rows={4}
          value={settings.context}
          onChange={(e) => setSettings({ context: e.target.value })}
          className="field mb-2 w-full resize-none leading-snug"
        />
        <label className="mb-2 flex cursor-pointer items-center gap-2">
          <input
            type="checkbox"
            checked={settings.autoBrolls}
            onChange={(e) => setSettings({ autoBrolls: e.target.checked })}
            className="accent-[var(--purple)]"
          />
          <span className="font-semibold">Add B-rolls automatically</span>
          <span className="text-[11px] text-[var(--muted-ink)]">3–5, HyperFrames</span>
        </label>
        <Button variant="primary" fullWidth isDisabled={!ready || !!busy} onPress={() => run("cut", createCut)}>
          <Sparkles size={15} /> {busy === "cut" ? (progress?.label === "Designing B-rolls…" ? "Designing B-rolls…" : "AI is picking takes…") : "Create AI cut"}
        </Button>
        {busy === "cut" && (
          <p className="mt-1 text-[11px] text-[var(--muted-ink)]">
            Reading the transcript and comparing retakes{settings.autoBrolls ? ", then designing B-rolls" : ""}. This can take a few minutes.
          </p>
        )}
        {!ready && status && <p className="mt-1 text-[11px] text-[var(--muted-ink)]">Finish steps 1 and 2 first.</p>}
      </Step>

      {error && <p className="max-h-28 overflow-auto rounded-md bg-[#b4234b0d] p-2 text-[11px] text-[#b4234b]">{error}</p>}

      {version.segments.length > 0 && (
        <section className="rounded-[10px] border border-[var(--line)] p-2.5">
          <div className="mb-1.5 flex items-center justify-between">
            <span className="font-semibold">Refine “{version.name}” with AI</span>
            {version.ai?.undo && (
              <Button size="sm" variant="ghost" isDisabled={!!busy} onPress={undo}>
                <Undo2 size={13} /> Undo
              </Button>
            )}
          </div>
          {chat.length === 0 && (
            <p className="mb-2 text-[11px] text-[var(--muted-ink)]">
              Tell the AI what to change, for example “keep it under 45 seconds”, “use another take for L3”, “add a B-roll of the workshop photos
              when I talk about in-person workshops” or “make the B-rolls more energetic”.
            </p>
          )}
          <div className="mb-2 flex max-h-72 flex-col gap-1.5 overflow-y-auto">
            {chat.map((m, i) => (
              <p
                key={i}
                className={`max-w-[88%] whitespace-pre-wrap rounded-[10px] px-2.5 py-1.5 leading-snug ${
                  m.role === "user" ? "self-end bg-[var(--purple)] text-white" : "self-start bg-[var(--default)]"
                }`}
              >
                {m.text}
              </p>
            ))}
            {busy === "chat" && <p className="self-start rounded-[10px] bg-[var(--default)] px-2.5 py-1.5 text-[var(--muted-ink)]">Reworking the cut…</p>}
            <div ref={chatEnd} />
          </div>
          <form
            className="flex items-end gap-1"
            onSubmit={(e) => {
              e.preventDefault();
              sendChat();
            }}
          >
            <textarea
              rows={2}
              value={draft}
              placeholder={ready ? "What should change?" : "Finish steps 1 and 2 first"}
              disabled={!ready || !!busy}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  sendChat();
                }
              }}
              className="field min-w-0 flex-1 resize-none leading-snug"
              aria-label="Message to the AI"
            />
            <Button isIconOnly type="submit" variant="primary" aria-label="Send" isDisabled={!ready || !!busy || !draft.trim()}>
              <SendHorizontal size={15} />
            </Button>
          </form>
        </section>
      )}

      <BrollList
        api={api}
        project={project}
        version={version}
        update={update}
        updateVersion={updateVersion}
        busy={busy === "chat" ? "Reworking…" : !status?.keyHint ? "Add your OpenAI key in step 2 first" : !ready || busy ? "Finish steps 1 and 2 first" : ""}
        onAsk={sendChat}
      />

      <section className="rounded-[10px] border border-[var(--line)] p-2.5">
        <div className="mb-1 flex items-center justify-between">
          <span className="font-semibold">Cameras for “{version.name}”</span>
          <Button size="sm" variant="secondary" isDisabled={!version.segments.length} onPress={shuffle}>
            <Shuffle size={13} /> Shuffle
          </Button>
        </div>
        <p className="text-[11px] text-[var(--muted-ink)]">
          {project.cameras.find((c) => c.id === camera)?.name ?? camera} carries the cut; the other cameras cut in for a few seconds in random order.
        </p>
      </section>

      {version.ai && (
        <section className="rounded-[10px] border border-[var(--line)] p-2.5">
          <p className="mb-2 font-semibold">Why these takes</p>
          <p className="mb-2 text-[11px] text-[var(--muted-ink)]">{version.ai.summary}</p>
          <ol className="flex flex-col gap-1.5">
            {version.ai.lines.map((l) => (
              <li key={l.n} className="leading-snug">
                <span className="mono mr-1 text-[var(--violet)]">L{l.n}</span>
                {l.text}
                <span className="block text-[11px] text-[var(--muted-ink)]">
                  {l.takes > 1 ? `Best of ${l.takes} takes · ` : ""}
                  {l.reason}
                </span>
              </li>
            ))}
          </ol>
        </section>
      )}
    </div>
  );
}

/** The version's B-rolls with where they play, plus the image folder the AI picks photos from. */
function BrollList({
  api,
  project,
  version,
  update,
  updateVersion,
  busy,
  onAsk,
}: {
  api: MulticamApi;
  project: Project;
  version: Version;
  update: Update;
  updateVersion: UpdateVersion;
  /** "" when the AI can take a request, otherwise why not (shown while it works). */
  busy: string;
  onAsk(instruction: string): void;
}) {
  const [library, setLibrary] = useState<{ dir: string; images: string[] } | null>(null);
  const [previewing, setPreviewing] = useState("");
  const [previewError, setPreviewError] = useState("");
  const previewDepth = async (id: string) => {
    setPreviewing(id);
    setPreviewError("");
    try {
      await api.brollPreview(project, version.id, id);
    } catch (e) {
      setPreviewError(errorText(e));
    } finally {
      setPreviewing("");
    }
  };
  useEffect(() => {
    api.brollLibrary(project).then(setLibrary, () => setLibrary(null));
    // Only the folder matters, not every project edit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, project.ai?.assetsDir]);
  const placed = new Map(brollWindows(version).map((w) => [w.broll.id, w]));
  const brolls = version.brolls ?? [];
  const fullFrame = brolls.filter((b) => b.mode !== "scene");
  const toScene = (list: BRoll[]) =>
    `Redo ${list.length === 1 ? "this B-roll" : "these B-rolls"} as in-scene B-rolls (mode "scene"), keeping each one's id, place and message: ` +
    list.map((b) => `"${b.title}" (id ${b.id})`).join(", ") +
    ". Put the key words or number large on the wall behind my head and add a callout or lower third in front where it helps; use photos as prints on the wall rather than full-screen.";
  const folder = library?.dir.split("/").slice(-3).join("/");

  return (
    <section className="rounded-[10px] border border-[var(--line)] p-2.5">
      <div className="mb-1.5 flex items-center justify-between">
        <span className="flex items-center gap-1.5 font-semibold">
          <Clapperboard size={13} className="text-[var(--violet)]" /> B-rolls
        </span>
        <span className="text-[11px] text-[var(--muted-ink)]">HyperFrames</span>
      </div>
      {brolls.length === 0 ? (
        <p className="mb-2 text-[11px] text-[var(--muted-ink)]">None yet. Ask for them in the chat above, or tick “Add B-rolls automatically” before creating an AI cut.</p>
      ) : (
        <ul className="mb-2 flex flex-col gap-1">
          {brolls.map((b) => {
            const w = placed.get(b.id);
            return (
              <li key={b.id} className="flex items-center gap-1.5 rounded-md bg-[var(--default)] px-2 py-1">
                <span className="min-w-0 flex-1 leading-snug">
                  <span className="block truncate font-semibold">{b.title}</span>
                  <span className="block truncate text-[11px] text-[var(--muted-ink)]">
                    {b.mode === "scene" ? "In scene" : "Full frame"} · {w ? `${formatTime(w.start, false)} · ${b.duration.toFixed(1)}s` : "Not in the cut"} · “
                    {b.anchorText}”
                  </span>
                </span>
                {b.mode !== "scene" && (
                  <button
                    aria-label={`Make ${b.title} in-scene`}
                    title={busy && busy !== "Reworking…" ? busy : "Ask the AI to redo this B-roll around you: words behind your head, callouts in front"}
                    disabled={!!busy}
                    onClick={() => onAsk(toScene([b]))}
                    className="rounded px-1.5 py-0.5 text-[11px] font-semibold text-[var(--purple)] hover:bg-white disabled:opacity-50"
                  >
                    Make in-scene
                  </button>
                )}
                {b.mode === "scene" && w && (
                  <button
                    aria-label={`Preview depth for ${b.title}`}
                    title="Render this moment with you cut out, so words sit behind you"
                    disabled={!!previewing}
                    onClick={() => previewDepth(b.id)}
                    className="rounded px-1.5 py-0.5 text-[11px] font-semibold text-[var(--purple)] hover:bg-white disabled:opacity-50"
                  >
                    {previewing === b.id ? "Rendering…" : "Preview depth"}
                  </button>
                )}
                <button
                  aria-label={`Remove B-roll ${b.title}`}
                  title="Remove"
                  onClick={() => updateVersion((v) => ({ ...v, brolls: (v.brolls ?? []).filter((x) => x.id !== b.id) }))}
                  className="rounded p-1 hover:bg-white"
                >
                  <Trash2 size={13} />
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {fullFrame.length > 0 && busy && busy !== "Reworking…" && <p className="mb-2 text-[11px] font-semibold text-[#b4234b]">{busy} to use Make in-scene.</p>}
      {fullFrame.length > 1 && (
        <Button size="sm" variant="secondary" fullWidth className="mb-2" isDisabled={!!busy} onPress={() => onAsk(toScene(fullFrame))}>
          <Sparkles size={13} /> {busy === "Reworking…" ? "Reworking B-rolls…" : `Make all ${fullFrame.length} in-scene`}
        </Button>
      )}
      {previewError && <p className="mb-2 max-h-20 overflow-auto text-[11px] text-[#b4234b]">{previewError}</p>}
      <div className="flex items-center gap-1 text-[11px] text-[var(--muted-ink)]">
        <span className="min-w-0 flex-1 truncate" title={library?.dir}>
          {library ? `${library.images.length} images from …/${folder}` : "Image folder not found"}
        </span>
        <Button
          size="sm"
          variant="ghost"
          onPress={async () => {
            const dir = await api.chooseLibrary();
            if (dir) update((p) => ({ ...p, ai: { model: p.ai?.model ?? "gpt-5", context: p.ai?.context ?? DEFAULT_CONTEXT, ...p.ai, assetsDir: dir } }));
          }}
        >
          Change
        </Button>
      </div>
    </section>
  );
}

function Step({ n, title, done, children }: { n: number; title: string; done: boolean; children: React.ReactNode }) {
  return (
    <section className="rounded-[10px] border border-[var(--line)] p-2.5">
      <div className="mb-1.5 flex items-center gap-2">
        <span
          className="flex h-5 w-5 items-center justify-center rounded-full text-[11px] font-semibold"
          style={{ background: done ? "var(--violet)" : "var(--default)", color: done ? "#fff" : "var(--ink)" }}
        >
          {done ? <Check size={12} /> : n}
        </span>
        <span className="font-semibold">{title}</span>
      </div>
      {children}
    </section>
  );
}
