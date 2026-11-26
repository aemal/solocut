"use client";

import { Button, Chip, ProgressBar } from "@heroui/react";
import { ArrowDown, ArrowUp, Copy, Film, FolderSearch, Mic, Play, Plus, RefreshCw, Scissors, Sparkles, Trash2 } from "lucide-react";
import { AiPanel } from "./ai-panel";
import { FRAME, cameraColor, cutDuration, enabledSegments, formatTime, sceneRange, uid } from "@/lib/project";
import type { MulticamApi, Progress, Project, Scene, Version } from "@/lib/types";
import { useEffect, useRef, useState } from "react";

type Update = (fn: (p: Project) => Project) => void;
type UpdateVersion = (fn: (v: Version) => Version) => void;

export function ScenePanel({
  project,
  version,
  scene,
  onScene,
  onResync,
  update,
  updateVersion,
}: {
  project: Project;
  version: Version;
  scene: Scene;
  onScene(id: string): void;
  onResync(id: string): void;
  update: Update;
  updateVersion: UpdateVersion;
}) {
  const nudge = (cam: string, delta: number) =>
    update((p) => ({
      ...p,
      scenes: p.scenes.map((s) =>
        s.id !== scene.id ? s : { ...s, clips: { ...s.clips, [cam]: { ...s.clips[cam], offset: Math.max(0, s.clips[cam].offset + delta) } } },
      ),
    }));

  return (
    <aside className="scroll-y flex w-[250px] shrink-0 flex-col gap-3">
      <section className="panel p-3">
        <div className="eyebrow mb-2">Scenes</div>
        <div className="flex flex-col gap-1.5">
          {project.scenes.map((s) => {
            const r = sceneRange(s);
            const active = s.id === scene.id;
            const takes = version.segments.filter((x) => x.sceneId === s.id).length;
            return (
              <button
                key={s.id}
                onClick={() => onScene(s.id)}
                className="rounded-[10px] border px-3 py-2 text-left transition"
                style={{ borderColor: active ? "var(--violet)" : "var(--line)", background: active ? "#7757d80d" : "#fff" }}
              >
                <div className="flex items-center justify-between">
                  <span className="text-[14px] font-semibold">{s.name}</span>
                  <span className="mono text-[11px] text-[var(--muted-ink)]">{formatTime(r.end - r.start, false)}</span>
                </div>
                <div className="mt-1 flex items-center gap-1.5 text-[11px] text-[var(--muted-ink)]">
                  {new Date(s.recordedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                  <span className="ml-1 flex gap-1">
                    {project.cameras.map((c) => (
                      <span
                        key={c.id}
                        title={c.name}
                        className="inline-block h-2 w-2 rounded-full"
                        style={{ background: s.clips[c.id] ? cameraColor(project, c.id) : "#e8e5df" }}
                      />
                    ))}
                  </span>
                  {takes > 0 && <span className="ml-auto">{takes} cut{takes === 1 ? "" : "s"}</span>}
                </div>
              </button>
            );
          })}
        </div>
      </section>

      <section className="panel p-3">
        <div className="mb-2 flex items-center justify-between">
          <span className="eyebrow">Voice track</span>
          <Mic size={13} className="text-[var(--muted-ink)]" />
        </div>
        <p className="mb-2 text-[12px] leading-snug text-[var(--muted-ink)]">
          The voice you hear now and in the final render. Video angles stay independent.
        </p>
        <div className="flex flex-col gap-1.5">
          {project.cameras.map((c, i) => (
            <Button
              key={c.id}
              size="sm"
              fullWidth
              variant={version.audioCamera === c.id ? "primary" : "tertiary"}
              onPress={() => updateVersion((v) => ({ ...v, audioCamera: c.id }))}
            >
              <span className="h-2 w-2 rounded-full" style={{ background: cameraColor(project, c.id) }} />
              {c.name} voice
              {i === 0 && <span className="text-[10px] opacity-70">(recommended)</span>}
            </Button>
          ))}
        </div>
      </section>

      <section className="panel p-3">
        <div className="mb-2 flex items-center justify-between">
          <span className="eyebrow">Clap sync</span>
          {scene.synced ? (
            <Chip size="sm" color="success" variant="soft">
              synced
            </Chip>
          ) : (
            <Chip size="sm" color="warning" variant="soft">
              not synced
            </Chip>
          )}
        </div>
        <div className="flex flex-col gap-2">
          {project.cameras
            .filter((c) => scene.clips[c.id])
            .map((c) => {
              const clip = scene.clips[c.id];
              return (
                <div key={c.id} className="flex items-center gap-2 text-[12px]">
                  <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: cameraColor(project, c.id) }} />
                  <div className="min-w-0 flex-1">
                    <div className="font-semibold">{c.name}</div>
                    <div className="mono text-[11px] text-[var(--muted-ink)]">
                      clap @ {clip.offset.toFixed(3)}s{c.id === project.referenceCamera ? " · ref" : ""}
                    </div>
                  </div>
                  {c.id !== project.referenceCamera && (
                    <div className="flex gap-1">
                      <Button size="sm" variant="tertiary" className="min-w-0 px-2" onPress={() => nudge(c.id, -FRAME)} aria-label="One frame earlier">
                        −1f
                      </Button>
                      <Button size="sm" variant="tertiary" className="min-w-0 px-2" onPress={() => nudge(c.id, FRAME)} aria-label="One frame later">
                        +1f
                      </Button>
                    </div>
                  )}
                </div>
              );
            })}
        </div>
        <Button size="sm" variant="secondary" fullWidth className="mt-3" onPress={() => onResync(scene.id)}>
          <RefreshCw size={14} /> Re-detect clap
        </Button>
      </section>

      <KeyHelp />
    </aside>
  );
}

function KeyHelp() {
  const rows: [string, string][] = [
    ["Space", "Play / pause"],
    ["1 2 3", "Switch angle (recorded)"],
    ["I / O", "Mark in / out → segment"],
    ["P", "Play the cut"],
    ["F", "Full screen viewer"],
    ["[ / ]", "Trim selected to playhead"],
    ["← →", "Frame step (⇧ 1s)"],
    ["J / L", "−5s / +5s"],
    ["⌫", "Delete selected segment"],
  ];
  return (
    <section className="panel p-3">
      <div className="eyebrow mb-2">Keys</div>
      <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[12px]">
        {rows.map(([k, label]) => (
          <div key={k} className="contents">
            <kbd className="justify-self-start">{k}</kbd>
            <span className="text-[var(--muted-ink)]">{label}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

export function CutPanel({
  api,
  project,
  version,
  selectedId,
  progress,
  aiProgress,
  update,
  updateVersion,
  onSelect,
  onPlaySegment,
  onTranscribed,
}: {
  api: MulticamApi;
  project: Project;
  version: Version;
  selectedId: string | null;
  progress?: Progress;
  aiProgress?: Progress;
  update: Update;
  updateVersion: UpdateVersion;
  onSelect(id: string): void;
  onPlaySegment(id: string): void;
  onTranscribed(): void;
}) {
  const [tab, setTab] = useState<"manual" | "ai">("manual");
  const [lastOutput, setLastOutput] = useState<string | null>(project.render.outputs.at(-1)?.file ?? null);
  const [error, setError] = useState("");
  const [rendering, setRendering] = useState(false);
  const [log, setLog] = useState<string[]>([]);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!selectedId) return;
    listRef.current?.querySelector(`[data-seg="${selectedId}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [selectedId]);
  useEffect(() => api.onRenderLog((line) => setLog((l) => [...l.slice(-20), line])), [api]);
  const enabled = enabledSegments(version);

  const newVersion = (copy: boolean) =>
    update((p) => {
      const id = uid("v");
      const base = copy
        ? structuredClone(version)
        : { ...version, segments: [], angles: {} };
      const v: Version = {
        ...base,
        id,
        name: copy ? `${version.name} copy` : `Version ${p.versions.length + 1}`,
        createdAt: new Date().toISOString(),
        segments: base.segments.map((s) => ({ ...s, id: uid("seg") })),
      };
      return { ...p, versions: [...p.versions, v], activeVersionId: id };
    });

  const move = (id: string, dir: -1 | 1) =>
    updateVersion((v) => {
      const segs = [...v.segments];
      const i = segs.findIndex((s) => s.id === id);
      const j = i + dir;
      if (j < 0 || j >= segs.length) return v;
      [segs[i], segs[j]] = [segs[j], segs[i]];
      return { ...v, segments: segs };
    });

  const patch = (id: string, fields: Partial<Version["segments"][number]>) =>
    updateVersion((v) => ({ ...v, segments: v.segments.map((s) => (s.id === id ? { ...s, ...fields } : s)) }));

  async function render() {
    setError("");
    setRendering(true);
    setLog([]);
    try {
      const file = await api.render(project, version.id, project.render.quality);
      setLastOutput(file);
      update((p) => ({
        ...p,
        render: { ...p.render, outputs: [...p.render.outputs, { file, versionId: version.id, at: new Date().toISOString() }] },
      }));
    } catch (e) {
      setError(e instanceof Error ? e.message.replace(/^Error invoking remote method 'render': /, "") : String(e));
    } finally {
      setRendering(false);
    }
  }

  return (
    <aside className="flex w-[330px] shrink-0 flex-col gap-3">
      <section className="panel p-3">
        <div className="mb-2 flex items-center justify-between">
          <span className="eyebrow">Versions</span>
          <div className="flex gap-1">
            <Button size="sm" variant="ghost" onPress={() => newVersion(false)} aria-label="New empty version">
              <Plus size={14} /> New
            </Button>
            <Button size="sm" variant="ghost" onPress={() => newVersion(true)} aria-label="Duplicate version">
              <Copy size={14} /> Duplicate
            </Button>
          </div>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {project.versions.map((v) => (
            <Button
              key={v.id}
              size="sm"
              variant={v.id === version.id ? "primary" : "tertiary"}
              onPress={() => update((p) => ({ ...p, activeVersionId: v.id }))}
            >
              {v.name}
            </Button>
          ))}
        </div>
        <div className="mt-2 flex items-center gap-1">
          <input
            className="inline-edit flex-1 text-[14px] font-semibold"
            value={version.name}
            onChange={(e) => updateVersion((v) => ({ ...v, name: e.target.value }))}
            aria-label="Version name"
          />
          {project.versions.length > 1 && (
            <Button
              isIconOnly
              size="sm"
              variant="ghost"
              aria-label="Delete version"
              onPress={() => {
                if (!confirm(`Delete "${version.name}"?`)) return;
                update((p) => {
                  const versions = p.versions.filter((v) => v.id !== version.id);
                  return { ...p, versions, activeVersionId: versions[0].id };
                });
              }}
            >
              <Trash2 size={14} />
            </Button>
          )}
        </div>
      </section>

      <section className="panel flex min-h-0 flex-1 flex-col p-3">
        <div className="mb-3 grid grid-cols-2 gap-0.5 rounded-[10px] bg-[var(--default)] p-0.5" role="tablist" aria-label="How to cut">
          {(
            [
              ["manual", "Cut myself", Scissors],
              ["ai", "AI cut", Sparkles],
            ] as const
          ).map(([id, label, Icon]) => (
            <button
              key={id}
              role="tab"
              aria-selected={tab === id}
              onClick={() => setTab(id)}
              className="flex items-center justify-center gap-1.5 rounded-[8px] py-1.5 text-[12px] font-semibold"
              style={tab === id ? { background: "#fff", color: "var(--purple)", boxShadow: "0 1px 2px #0000001a" } : { color: "var(--muted-ink)" }}
            >
              <Icon size={13} /> {label}
            </button>
          ))}
        </div>
        {tab === "ai" ? (
          <AiPanel
            api={api}
            project={project}
            version={version}
            progress={aiProgress}
            update={update}
            updateVersion={updateVersion}
            onTranscribed={onTranscribed}
            onCreated={() => setTab("manual")}
          />
        ) : (
        <>
        <div className="mb-2 flex items-center justify-between">
          <span className="eyebrow">Cut list</span>
          <span className="mono text-[11px] text-[var(--muted-ink)]">
            {enabled.length}/{version.segments.length} on · {formatTime(cutDuration(enabled), false)}
          </span>
        </div>
        {version.segments.length === 0 && (
          <p className="text-[13px] leading-relaxed text-[var(--muted-ink)]">
            Play a scene, press <kbd>I</kbd> where a good take starts and <kbd>O</kbd> where it ends. Mark every take of a
            sentence, then untick the ones you <em>don&apos;t</em> want.
          </p>
        )}
        <div ref={listRef} className="scroll-y -mr-1 flex min-h-0 flex-1 flex-col gap-1.5 pr-1">
          {version.segments.map((s, i) => {
            const scene = project.scenes.find((x) => x.id === s.sceneId);
            const r = scene ? sceneRange(scene) : { start: 0 };
            const switches = (version.angles[s.sceneId] ?? []).filter((a) => a.t > s.in && a.t < s.out).length;
            const selected = s.id === selectedId;
            return (
              <div
                key={s.id}
                data-seg={s.id}
                onClick={() => onSelect(s.id)}
                className="cursor-pointer rounded-[10px] border px-2 py-1.5"
                style={{
                  borderColor: selected ? "var(--violet)" : "var(--line)",
                  background: selected ? "#7757d80d" : "#fff",
                  opacity: s.enabled ? 1 : 0.55,
                }}
              >
                <div className="flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={s.enabled}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => patch(s.id, { enabled: e.target.checked })}
                    className="accent-[var(--purple)]"
                    aria-label="Include in cut"
                  />
                  <span className="mono w-5 text-[11px] text-[var(--muted-ink)]">{i + 1}</span>
                  <input
                    className="inline-edit flex-1 text-[13px] font-semibold"
                    value={s.label}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => patch(s.id, { label: e.target.value })}
                    aria-label="Segment label"
                  />
                  <Button isIconOnly size="sm" variant="ghost" aria-label="Play from this segment" onPress={() => onPlaySegment(s.id)}>
                    <Play size={13} />
                  </Button>
                </div>
                <div className="flex items-center gap-1 pl-[38px] text-[11px] text-[var(--muted-ink)]">
                  <span className="min-w-0 truncate">
                    {scene?.name} · <span className="mono">{formatTime(s.in - r.start)}</span> · {(s.out - s.in).toFixed(1)}s
                    {switches > 0 && ` · ${switches} angle${switches === 1 ? "" : "s"}`}
                  </span>
                  <span className="ml-auto flex">
                    <IconBtn label="Move up" onPress={() => move(s.id, -1)}>
                      <ArrowUp size={12} />
                    </IconBtn>
                    <IconBtn label="Move down" onPress={() => move(s.id, 1)}>
                      <ArrowDown size={12} />
                    </IconBtn>
                    <IconBtn label="Delete segment" onPress={() => updateVersion((v) => ({ ...v, segments: v.segments.filter((x) => x.id !== s.id) }))}>
                      <Trash2 size={12} />
                    </IconBtn>
                  </span>
                </div>
              </div>
            );
          })}
        </div>
        </>
        )}
      </section>

      <section className="panel p-3">
        <div className="mb-2 flex items-center justify-between">
          <span className="eyebrow">Final render · ffmpeg</span>
          <div className="flex gap-1">
            {(["1080p", "4k"] as const).map((q) => (
              <Button
                key={q}
                size="sm"
                variant={project.render.quality === q ? "secondary" : "ghost"}
                onPress={() => update((p) => ({ ...p, render: { ...p.render, quality: q } }))}
              >
                {q === "4k" ? "4K" : q}
              </Button>
            ))}
          </div>
        </div>
        <label className="mb-2 flex cursor-pointer items-center gap-2 text-[12px]">
          <input
            type="checkbox"
            checked={!!project.render.captions}
            onChange={(e) => update((p) => ({ ...p, render: { ...p.render, captions: e.target.checked } }))}
            className="accent-[var(--purple)]"
          />
          <span className="font-semibold">Burn in captions</span>
          <span className="text-[var(--muted-ink)]">from the transcript</span>
        </label>
        <Button variant="primary" fullWidth isDisabled={rendering || enabled.length === 0} onPress={render}>
          <Film size={16} /> {rendering ? "Rendering…" : `Render "${version.name}"`}
        </Button>
        {rendering && progress && (
          <ProgressBar aria-label="Render progress" value={progress.value * 100} size="sm" className="mt-2">
            <ProgressBar.Track>
              <ProgressBar.Fill />
            </ProgressBar.Track>
          </ProgressBar>
        )}
        {rendering && log.length > 0 && (
          <p className="mono mt-2 line-clamp-3 break-all text-[10px] text-[var(--muted-ink)]">{log.at(-1)}</p>
        )}
        {error && <p className="mt-2 max-h-24 overflow-auto text-[11px] text-[#b4234b]">{error}</p>}
        {lastOutput && !rendering && (
          <div className="mt-2 flex items-center gap-1 text-[11px]">
            <span className="min-w-0 flex-1 truncate text-[var(--muted-ink)]" title={lastOutput}>
              {lastOutput.split("/").pop()}
            </span>
            <Button size="sm" variant="ghost" onPress={() => api.openPath(lastOutput)}>
              <Play size={12} /> Open
            </Button>
            <Button size="sm" variant="ghost" onPress={() => api.reveal(lastOutput)}>
              <FolderSearch size={12} /> Reveal
            </Button>
          </div>
        )}
      </section>
    </aside>
  );
}

function IconBtn({ label, onPress, children }: { label: string; onPress(): void; children: React.ReactNode }) {
  return (
    <button
      aria-label={label}
      title={label}
      onClick={(e) => {
        e.stopPropagation();
        onPress();
      }}
      className="rounded p-1 hover:bg-[var(--default)]"
    >
      {children}
    </button>
  );
}
