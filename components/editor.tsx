"use client";

import { Button, Chip, ProgressBar } from "@heroui/react";
import {
  ChevronFirst,
  FolderOpen,
  Mic,
  Pause,
  Play,
  Rewind,
  FastForward,
  Scissors,
  SquareArrowLeft,
  SquareArrowRight,
  Clapperboard,
  Maximize,
  Minimize,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  FRAME,
  activeVersion,
  brollWindows,
  cameraAt,
  cameraColor,
  cutDuration,
  enabledSegments,
  formatTime,
  mediaUrl,
  sceneRange,
  uid,
  voiceCamera,
} from "@/lib/project";
import type { MulticamApi, Progress, Project, Scene, Utterance, Version } from "@/lib/types";
import { CutPanel, ScenePanel } from "./side-panels";
import { Timeline, type Peaks } from "./timeline";

type Mode = "edit" | "cut";

export function Editor() {
  const [api, setApi] = useState<MulticamApi | null>(null);
  const [port, setPort] = useState(0);
  const [project, setProject] = useState<Project | null>(null);
  const [status, setStatus] = useState("Starting…");
  const [progress, setProgress] = useState<Record<string, Progress>>({});
  const [saveState, setSaveState] = useState<"saved" | "saving" | "dirty">("saved");

  useEffect(() => {
    const multicam = window.solocut;
    if (!multicam) {
      setStatus("Open this page inside the Electron app (npm run dev).");
      return;
    }
    setApi(multicam);
    const offs = [
      multicam.onProgress((p) => setProgress((prev) => ({ ...prev, [p.task]: p }))),
      multicam.onStatus((s) => setStatus(s.message)),
    ];
    multicam.init().then(async ({ mediaPort, lastFolder }) => {
      setPort(mediaPort);
      if (lastFolder) await openFolder(multicam, lastFolder);
      else setStatus("Choose your footage folder to begin.");
    });
    return () => offs.forEach((off) => off());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function openFolder(multicam: MulticamApi, folder: string, rescan = false) {
    setStatus("Opening project…");
    const { project: loaded } = rescan ? await multicam.rescan(folder) : await multicam.openProject(folder);
    let p = loaded;
    setProject(p);
    // First open: align every scene by its clap before anything else.
    const unsynced = p.scenes.filter((s) => !s.synced && Object.keys(s.clips).length > 1);
    for (let i = 0; i < unsynced.length; i++) {
      const scene = unsynced[i];
      setProgress((prev) => ({
        ...prev,
        sync: { task: "sync", value: i / unsynced.length, label: `Syncing ${scene.name} by clap (${i + 1}/${unsynced.length})` },
      }));
      p = applySync(p, scene.id, await multicam.syncScene(scene, p.referenceCamera));
      setProject(p);
    }
    if (unsynced.length) {
      setProgress((prev) => ({ ...prev, sync: { task: "sync", value: 1, label: "All scenes synced" } }));
      await multicam.saveProject(p);
    }
    setStatus("");
    multicam.ensureProxies(p);
  }

  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const update = useCallback(
    (fn: (p: Project) => Project) => {
      setProject((prev) => {
        if (!prev) return prev;
        const next = fn(prev);
        setSaveState("dirty");
        if (saveTimer.current) clearTimeout(saveTimer.current);
        saveTimer.current = setTimeout(async () => {
          setSaveState("saving");
          await api?.saveProject(next);
          setSaveState("saved");
        }, 500);
        return next;
      });
    },
    [api],
  );

  if (!project || !api) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-5">
        <Brand />
        <p className="text-sm text-[var(--muted-ink)]">{status}</p>
        {api && !project && (
          <Button
            variant="primary"
            onPress={async () => {
              const folder = await api.chooseFolder();
              if (folder) openFolder(api, folder);
            }}
          >
            <FolderOpen size={16} /> Choose footage folder
          </Button>
        )}
      </div>
    );
  }

  return (
    <Workspace
      key={project.footageRoot}
      api={api}
      port={port}
      project={project}
      update={update}
      saveState={saveState}
      progress={progress}
      onOpenFolder={async () => {
        const folder = await api.chooseFolder();
        if (folder) openFolder(api, folder);
      }}
      onResync={async (sceneId) => {
        const scene = project.scenes.find((s) => s.id === sceneId)!;
        setProgress((prev) => ({ ...prev, sync: { task: "sync", value: 0.3, label: `Syncing ${scene.name} by clap…` } }));
        const result = await api.syncScene(scene, project.referenceCamera);
        update((p) => applySync(p, sceneId, result));
        setProgress((prev) => ({ ...prev, sync: { task: "sync", value: 1, label: `${scene.name} synced` } }));
      }}
    />
  );
}

function applySync(p: Project, sceneId: string, result: Record<string, { offset: number; confidence: number }>): Project {
  return {
    ...p,
    scenes: p.scenes.map((s) =>
      s.id !== sceneId
        ? s
        : {
            ...s,
            synced: true,
            clips: Object.fromEntries(
              Object.entries(s.clips).map(([cam, c]) => [
                cam,
                { ...c, offset: result[cam]?.offset ?? c.offset, syncConfidence: result[cam]?.confidence },
              ]),
            ),
          },
    ),
  };
}

function Brand() {
  return (
    <div className="flex items-center gap-2 text-[22px] font-semibold tracking-[-1.2px]">
      <img src="solocut-icon.svg" alt="" width={28} height={28} />
      SoloCut<span className="-ml-1.5 text-[var(--violet)]">.</span>
      <span className="ml-1 text-[13px] font-medium tracking-normal text-[var(--muted-ink)]">
        <em>multicam</em> editor
      </span>
    </div>
  );
}

type WorkspaceProps = {
  api: MulticamApi;
  port: number;
  project: Project;
  update(fn: (p: Project) => Project): void;
  saveState: string;
  progress: Record<string, Progress>;
  onOpenFolder(): void;
  onResync(sceneId: string): void;
};

function Workspace({ api, port, project, update, saveState, progress, onOpenFolder, onResync }: WorkspaceProps) {
  const version = activeVersion(project);
  const [sceneId, setSceneId] = useState(project.scenes[0]?.id);
  const scene = project.scenes.find((s) => s.id === sceneId) ?? project.scenes[0];
  const range = sceneRange(scene);

  const [playing, setPlaying] = useState(false);
  const [mode, setMode] = useState<Mode>("edit");
  const [inPoint, setInPoint] = useState<number | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [displayT, setDisplayT] = useState(0);
  const [activeCam, setActiveCam] = useState(voiceCamera(version, scene));
  const [cutIndex, setCutIndex] = useState(0);
  const [proxyReady, setProxyReady] = useState<Record<string, boolean>>({});
  const [peaks, setPeaks] = useState<Record<string, Peaks | undefined>>({});
  const [toast, setToast] = useState("");
  const [utterances, setUtterances] = useState<Utterance[]>([]);
  const stage = useRef<HTMLDivElement>(null);
  const [fullscreen, setFullscreen] = useState(false);

  const clock = useRef({ t: 0, playing: false, last: 0 });
  const videos = useRef<Record<string, HTMLVideoElement | null>>({});
  const mainCanvas = useRef<HTMLCanvasElement>(null);
  const latest = useRef({ project, version, scene, mode, cutIndex });
  latest.current = { project, version, scene, mode, cutIndex };

  // The viewer can go full screen on its own (F), e.g. to watch the cut.
  useEffect(() => {
    const onChange = () => setFullscreen(document.fullscreenElement === stage.current && !!stage.current);
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);
  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) document.exitFullscreen();
    else stage.current?.requestFullscreen();
  }, []);

  // Transcript (from the AI cutter) shown as captions on the viewer.
  const loadTranscripts = useCallback(
    () => api.aiTranscripts(latest.current.project, version.audioCamera).then(setUtterances, () => setUtterances([])),
    [api, version.audioCamera],
  );
  useEffect(() => {
    loadTranscripts();
  }, [loadTranscripts, project.footageRoot]);

  const flash = useCallback((message: string) => {
    setToast(message);
    setTimeout(() => setToast((m) => (m === message ? "" : m)), 1800);
  }, []);

  // Proxy availability (polls while the background proxy job is still running).
  useEffect(() => {
    let stop = false;
    const clips = project.scenes.flatMap((s) => Object.values(s.clips));
    const check = async () => {
      const exists = await api.fileExists(clips.map((c) => c.proxy));
      if (stop) return;
      const map = Object.fromEntries(clips.map((c, i) => [c.proxy, exists[i]]));
      setProxyReady((prev) => {
        // Never swap sources under a playing video.
        if (clock.current.playing) return prev;
        return JSON.stringify(prev) === JSON.stringify(map) ? prev : map;
      });
      if (exists.some((e) => !e)) setTimeout(check, 8000);
    };
    check();
    return () => {
      stop = true;
    };
  }, [api, project.scenes]);

  // Waveforms for the current scene.
  useEffect(() => {
    setPeaks({});
    for (const [cam, clip] of Object.entries(scene.clips)) {
      api.waveform(clip).then((p) => setPeaks((prev) => ({ ...prev, [cam]: p })));
    }
  }, [api, scene.id, scene.clips]);

  const seek = useCallback((t: number) => {
    const r = sceneRange(latest.current.scene);
    clock.current.t = Math.max(r.start, Math.min(r.end, t));
    setDisplayT(clock.current.t);
  }, []);

  const setPlay = useCallback((value: boolean) => {
    clock.current.playing = value;
    clock.current.last = performance.now();
    setPlaying(value);
  }, []);

  // On scene change, park the playhead at the clap.
  const pendingSeek = useRef<number | null>(null);
  useEffect(() => {
    clock.current.t = pendingSeek.current ?? Math.max(range.start, 0);
    pendingSeek.current = null;
    setDisplayT(clock.current.t);
    setInPoint(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scene.id]);

  const goToScene = useCallback((id: string, t?: number) => {
    if (id === latest.current.scene.id) {
      if (t !== undefined) {
        clock.current.t = t;
        setDisplayT(t);
      }
      return;
    }
    pendingSeek.current = t ?? null;
    setSceneId(id);
  }, []);

  // ---- Playback engine ----------------------------------------------------
  useEffect(() => {
    let raf = 0;
    let lastPublish = 0;
    let lastDrawn: string | null = null;
    const tick = (now: number) => {
      const { project, version, scene, mode, cutIndex } = latest.current;
      const c = clock.current;
      const voice = voiceCamera(version, scene);
      const master = videos.current[voice];
      const masterClip = scene.clips[voice];
      const masterTime = c.t + masterClip.offset;
      const masterInRange = masterTime >= 0 && masterTime < masterClip.duration - 0.05;
      const r = sceneRange(scene);

      if (c.playing) {
        const dt = (now - c.last) / 1000;
        const waiting = masterInRange && master && (master.readyState < 3 || master.seeking);
        if (!waiting) {
          if (masterInRange && master && !master.paused && Math.abs(master.currentTime - masterClip.offset - c.t) < 0.4) {
            c.t = master.currentTime - masterClip.offset;
          } else {
            c.t += dt;
          }
        }
        if (mode === "cut") {
          const segs = enabledSegments(version);
          const seg = segs[cutIndex];
          if (!seg) {
            c.playing = false;
            setPlaying(false);
          } else if (seg.sceneId === scene.id && c.t >= seg.out) {
            const next = segs[cutIndex + 1];
            if (!next) {
              c.playing = false;
              setPlaying(false);
              setCutIndex(0);
              setMode("edit");
              c.t = seg.out;
            } else {
              latest.current.cutIndex = cutIndex + 1;
              setCutIndex(cutIndex + 1);
              if (next.sceneId === scene.id) c.t = next.in;
              else {
                pendingSeek.current = next.in;
                setSceneId(next.sceneId);
              }
            }
          }
        } else if (c.t >= r.end) {
          c.t = r.end;
          c.playing = false;
          setPlaying(false);
        }
      }
      c.last = now;

      // Keep every angle locked to the clock.
      for (const [cam, clip] of Object.entries(scene.clips)) {
        const v = videos.current[cam];
        if (!v || v.readyState < 1) continue;
        const want = c.t + clip.offset;
        const inRange = want >= 0 && want < clip.duration - 0.05;
        v.muted = cam !== voice;
        v.style.opacity = inRange ? "1" : "0.15";
        if (!inRange) {
          if (!v.paused) v.pause();
          continue;
        }
        if (c.playing) {
          if (v.paused) {
            v.currentTime = want;
            v.play().catch(() => {});
          } else {
            const drift = v.currentTime - want;
            if (Math.abs(drift) > 0.25 && !v.seeking) v.currentTime = want;
            else if (cam === voice) v.playbackRate = 1;
            else v.playbackRate = Math.max(0.92, Math.min(1.08, 1 - drift * 2));
          }
        } else {
          if (!v.paused) v.pause();
          if (!v.seeking && Math.abs(v.currentTime - want) > 0.02) v.currentTime = want;
        }
      }

      // Main viewer mirrors the active angle.
      const cam = cameraAt(version, scene, c.t);
      const canvas = mainCanvas.current;
      if (canvas) {
        const g = canvas.getContext("2d")!;
        const v = videos.current[cam];
        const clip = scene.clips[cam];
        const t = c.t + clip.offset;
        const inRange = t >= 0 && t < clip.duration;
        if (v && inRange && v.readyState >= 2 && !v.seeking) {
          g.drawImage(v, 0, 0, canvas.width, canvas.height);
          lastDrawn = cam;
        } else if (inRange && v && lastDrawn === cam) {
          // Mid-seek: keep the previous frame of this angle on screen.
        } else {
          lastDrawn = null;
          g.fillStyle = "#1d1b21";
          g.fillRect(0, 0, canvas.width, canvas.height);
          g.fillStyle = "#746b7d";
          g.font = "32px Arial";
          g.textAlign = "center";
          g.fillText(v && v.readyState < 2 ? "Loading…" : `No footage from ${cam} here`, canvas.width / 2, canvas.height / 2);
        }
      }
      if (now - lastPublish > 66) {
        lastPublish = now;
        setDisplayT(c.t);
        setActiveCam((prev) => (prev === cam ? prev : cam));
      }
      void project;
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);

  // ---- Editing actions ------------------------------------------------------
  const updateVersion = useCallback(
    (fn: (v: Version) => Version) =>
      update((p) => ({ ...p, versions: p.versions.map((v) => (v.id === p.activeVersionId ? fn(v) : v)) })),
    [update],
  );

  const switchCamera = useCallback(
    (cameraId: string) => {
      const { scene, version } = latest.current;
      if (!scene.clips[cameraId]) return;
      const t = clock.current.t;
      if (cameraAt(version, scene, t) === cameraId) return;
      updateVersion((v) => {
        const list = (v.angles[scene.id] ?? []).filter((s) => Math.abs(s.t - t) > 0.2);
        list.push({ t: Math.round(t * 1000) / 1000, camera: cameraId });
        list.sort((a, b) => a.t - b.t);
        return { ...v, angles: { ...v.angles, [scene.id]: list } };
      });
      setActiveCam(cameraId);
    },
    [updateVersion],
  );

  const markIn = useCallback(() => {
    setInPoint(clock.current.t);
    flash(`In point at ${formatTime(clock.current.t - sceneRange(latest.current.scene).start)}`);
  }, [flash]);

  const markOut = useCallback(() => {
    const t = clock.current.t;
    const { scene, project } = latest.current;
    setInPoint((start) => {
      if (start === null || t - start < FRAME * 3) {
        flash(start === null ? "Press I to set an in point first" : "Out point must be after the in point");
        return start;
      }
      const id = uid("seg");
      updateVersion((v) => {
        const order = (s: { sceneId: string; in: number }) =>
          project.scenes.findIndex((x) => x.id === s.sceneId) * 1e6 + s.in;
        const segments = [...v.segments];
        const seg = { id, sceneId: scene.id, in: start, out: t, label: `Take ${v.segments.length + 1}`, enabled: true };
        const at = segments.findIndex((s) => order(s) > order(seg));
        segments.splice(at < 0 ? segments.length : at, 0, seg);
        return { ...v, segments };
      });
      setSelectedId(id);
      flash("Cut segment added");
      return null;
    });
  }, [flash, updateVersion]);

  const startCut = useCallback(
    (fromIndex = 0) => {
      const segs = enabledSegments(latest.current.version);
      if (!segs.length) {
        flash("Mark some segments with I / O first");
        return;
      }
      const seg = segs[Math.min(fromIndex, segs.length - 1)];
      setMode("cut");
      latest.current.mode = "cut";
      latest.current.cutIndex = fromIndex;
      setCutIndex(fromIndex);
      goToScene(seg.sceneId, seg.in);
      setPlay(true);
    },
    [flash, goToScene, setPlay],
  );

  const exitCut = useCallback(() => {
    setMode("edit");
    setPlay(false);
  }, [setPlay]);

  const trimSelected = useCallback(
    (edge: "in" | "out") => {
      if (!selectedId) return flash("Select a segment first");
      const t = clock.current.t;
      updateVersion((v) => ({
        ...v,
        segments: v.segments.map((s) =>
          s.id !== selectedId ? s : edge === "in" ? { ...s, in: Math.min(t, s.out - FRAME) } : { ...s, out: Math.max(t, s.in + FRAME) },
        ),
      }));
    },
    [flash, selectedId, updateVersion],
  );

  // ---- Keyboard ---------------------------------------------------------------
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (target.tagName === "INPUT" || target.tagName === "TEXTAREA") return;
      const c = clock.current;
      const cams = latest.current.project.cameras;
      if (e.key === " ") {
        e.preventDefault();
        setPlay(!c.playing);
      } else if (/^[1-9]$/.test(e.key) && cams[+e.key - 1]) switchCamera(cams[+e.key - 1].id);
      else if (e.key === "i") markIn();
      else if (e.key === "o") markOut();
      else if (e.key === "p") (latest.current.mode === "cut" ? exitCut() : startCut());
      else if (e.key === "ArrowLeft") seek(c.t - (e.shiftKey ? 1 : FRAME));
      else if (e.key === "ArrowRight") seek(c.t + (e.shiftKey ? 1 : FRAME));
      else if (e.key === "j") seek(c.t - 5);
      else if (e.key === "l") seek(c.t + 5);
      else if (e.key === "[") trimSelected("in");
      else if (e.key === "]") trimSelected("out");
      else if (e.key === "f") toggleFullscreen();
      else if (e.key === "Escape") {
        // The first Esc only leaves full screen.
        if (document.fullscreenElement) return void document.exitFullscreen();
        setInPoint(null);
        if (latest.current.mode === "cut") exitCut();
      } else if ((e.key === "Backspace" || e.key === "Delete") && selectedId) {
        updateVersion((v) => ({ ...v, segments: v.segments.filter((s) => s.id !== selectedId) }));
        setSelectedId(null);
      } else return;
      if (e.key !== " ") e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [exitCut, markIn, markOut, seek, selectedId, setPlay, startCut, switchCamera, toggleFullscreen, trimSelected, updateVersion]);

  // ---- Derived display ----------------------------------------------------------
  const segs = enabledSegments(version);
  const cutTotal = cutDuration(segs);
  const cutPos = useMemo(() => {
    if (mode !== "cut") return 0;
    const done = cutDuration(segs.slice(0, cutIndex));
    const seg = segs[cutIndex];
    return done + (seg ? Math.max(0, Math.min(seg.out - seg.in, displayT - seg.in)) : 0);
  }, [mode, segs, cutIndex, displayT]);
  // While playing, the highlighted cut follows the playhead (cut preview: the segment being played).
  const playingSegId = useMemo(() => {
    if (mode === "cut") return segs[cutIndex]?.id ?? null;
    return version.segments.find((s) => s.sceneId === scene.id && displayT >= s.in && displayT < s.out)?.id ?? null;
  }, [mode, segs, cutIndex, version.segments, scene.id, displayT]);
  useEffect(() => {
    if (playing || mode === "cut") setSelectedId(playingSegId);
  }, [playing, mode, playingSegId]);
  // B-roll under the playhead: by cut time while playing the cut, by take time otherwise.
  const windows = useMemo(() => brollWindows(version), [version]);
  const activeBroll = useMemo(() => {
    if (mode === "cut") {
      const w = windows.find((x) => cutPos >= x.start && cutPos < x.end);
      return w ? { broll: w.broll, local: cutPos - w.start } : null;
    }
    const b = (version.brolls ?? []).find((x) => x.sceneId === scene.id && displayT >= x.t && displayT < x.t + x.duration);
    return b ? { broll: b, local: displayT - b.t } : null;
  }, [mode, windows, cutPos, version.brolls, scene.id, displayT]);
  const brollFrame = useRef<HTMLIFrameElement>(null);
  const [stageSize, setStageSize] = useState({ w: 1280, h: 720 });
  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setStageSize({ w: e.contentRect.width, h: e.contentRect.height }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const syncBroll = useCallback(() => {
    if (!activeBroll) return;
    brollFrame.current?.contentWindow?.postMessage({ type: "solocut-seek", t: activeBroll.local, playing }, "*");
  }, [activeBroll, playing]);
  useEffect(syncBroll, [syncBroll]);

  const caption = useMemo(
    () => utterances.find((u) => u.sceneId === scene.id && displayT >= u.start - 0.1 && displayT <= u.end + 0.3)?.text,
    [utterances, scene.id, displayT],
  );
  const activeName = project.cameras.find((c) => c.id === activeCam)?.name ?? activeCam;
  const busy = Object.values(progress).filter((p) => p.value < 1);

  return (
    <div className="flex h-full flex-col">
      {/* Top bar */}
      <header className="drag-region flex h-[56px] shrink-0 items-center gap-4 border-b border-[var(--line)] pl-[88px] pr-4">
        <Brand />
        <div className="ml-4 flex min-w-0 items-center gap-2 text-[13px] text-[var(--muted-ink)]">
          <span className="truncate">{project.footageRoot.split("/").pop()}</span>
          <span>·</span>
          <span>{saveState === "saved" ? "Saved to solocut-project.json" : saveState === "saving" ? "Saving…" : "Unsaved changes"}</span>
        </div>
        <div className="ml-auto flex items-center gap-3">
          {busy.map((p) => (
            <div key={p.task} className="flex w-[260px] flex-col gap-1">
              <span className="truncate text-[11px] text-[var(--muted-ink)]">{p.label}</span>
              <ProgressBar aria-label={p.label} value={p.value * 100} size="sm">
                <ProgressBar.Track>
                  <ProgressBar.Fill />
                </ProgressBar.Track>
              </ProgressBar>
            </div>
          ))}
          <Button size="sm" variant="tertiary" onPress={onOpenFolder}>
            <FolderOpen size={15} /> Open folder
          </Button>
        </div>
      </header>

      <div className="flex min-h-0 flex-1 gap-3 p-3">
        <ScenePanel
          project={project}
          version={version}
          scene={scene}
          onScene={(id) => {
            if (mode === "cut") exitCut();
            goToScene(id);
          }}
          onResync={onResync}
          update={update}
          updateVersion={updateVersion}
        />

        {/* Center: viewer, angles, transport, timeline */}
        <main className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
          <div className="flex min-h-0 flex-1 gap-3">
            <div
              ref={stage}
              onDoubleClick={toggleFullscreen}
              className={`group relative flex min-h-0 min-w-0 flex-1 items-center justify-center overflow-hidden bg-[var(--stage)] ${fullscreen ? "bg-black" : "rounded-[14px]"}`}
            >
              <canvas ref={mainCanvas} width={1280} height={720} className="absolute inset-0 h-full w-full object-contain" />
              {activeBroll && (
                <iframe
                  ref={brollFrame}
                  key={`${activeBroll.broll.id}-${activeBroll.broll.html.length}`}
                  src={`http://127.0.0.1:${port}/broll/${activeBroll.broll.id}/index.html?v=${activeBroll.broll.html.length}`}
                  onLoad={syncBroll}
                  title={`B-roll: ${activeBroll.broll.title}`}
                  sandbox="allow-scripts"
                  className="pointer-events-none absolute left-1/2 top-1/2 border-0"
                  style={{
                    width: 1920,
                    height: 1080,
                    transform: `translate(-50%, -50%) scale(${Math.min(stageSize.w / 1920, stageSize.h / 1080)})`,
                  }}
                />
              )}
              {!fullscreen && (
              <div className="absolute left-3 top-3 flex items-center gap-2">
                <span
                  className="rounded-md px-2 py-1 text-[12px] font-semibold text-white"
                  style={{ background: cameraColor(project, activeCam) }}
                >
                  {activeName}
                </span>
                <span className="rounded-md bg-black/50 px-2 py-1 text-[12px] text-white/80">{scene.name}</span>
              </div>
              )}
              {activeBroll && !fullscreen && (
                <span className="absolute right-3 top-12 rounded-md bg-[#d08a3c] px-2 py-1 text-[12px] font-semibold text-white">
                  B-roll · {activeBroll.broll.title}
                  {activeBroll.broll.mode === "scene" && <span className="font-normal opacity-80"> · depth on export</span>}
                </span>
              )}
              {mode === "cut" && !fullscreen && (
                <span className="absolute right-3 top-3 flex items-center gap-2 rounded-md bg-[var(--purple)] px-2 py-1 text-[12px] font-semibold text-white">
                  <span className="live-dot bg-white" /> CUT PREVIEW · segment {cutIndex + 1}/{segs.length}
                </span>
              )}
              {caption && (
                <p
                  className={`absolute left-1/2 line-clamp-2 max-w-[78%] -translate-x-1/2 rounded-md bg-black/60 text-center leading-snug text-white ${
                    fullscreen ? "bottom-14 px-4 py-1.5 text-[26px]" : "bottom-12 px-3 py-1 text-[14px]"
                  }`}
                >
                  {caption}
                </p>
              )}
              {mode === "cut" ? (
                <span
                  className={`mono absolute left-3 rounded-md bg-[var(--purple)] px-2 py-1 text-white ${fullscreen ? "bottom-4 left-4 text-[16px]" : "bottom-3 text-[13px]"}`}
                  title="Time into the cut / total length of the cut"
                >
                  {formatTime(cutPos, false)} / {formatTime(cutTotal, false)}
                </span>
              ) : (
                !fullscreen && (
                  <span className="mono absolute bottom-3 left-3 rounded-md bg-black/55 px-2 py-1 text-[13px] text-white">
                    {formatTime(displayT - range.start)}
                  </span>
                )
              )}
              {fullscreen && mode === "cut" && cutTotal > 0 && (
                <div className="absolute inset-x-0 bottom-0 h-1 bg-white/15">
                  <div className="h-full bg-[var(--violet)]" style={{ width: `${(cutPos / cutTotal) * 100}%` }} />
                </div>
              )}
              {fullscreen && (
                <span className="absolute right-4 top-4 rounded-md bg-black/50 px-2.5 py-1 text-[12px] text-white/70 opacity-0 transition-opacity group-hover:opacity-100">
                  P play cut · Space pause · Esc exit full screen
                </span>
              )}
              <button
                onClick={toggleFullscreen}
                aria-label={fullscreen ? "Exit full screen" : "Full screen"}
                title={fullscreen ? "Exit full screen (Esc)" : "Full screen (F)"}
                className={`absolute rounded-md bg-black/50 p-1.5 text-white/85 transition-opacity hover:opacity-100 ${fullscreen ? "bottom-4 right-4 opacity-0 group-hover:opacity-100" : "bottom-3 right-3 opacity-70"}`}
              >
                {fullscreen ? <Minimize size={16} /> : <Maximize size={16} />}
              </button>
              {toast && (
                <span className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-md bg-white px-3 py-1.5 text-[13px] font-medium shadow">
                  {toast}
                </span>
              )}
            </div>

            {/* Angle strip: fixed order so a click always means the same camera */}
            <div className="flex w-[250px] shrink-0 flex-col gap-2">
              <div className="eyebrow px-1">Angles · click or press 1–{project.cameras.length}</div>
              {project.cameras.map((cam, i) => {
                const clip = scene.clips[cam.id];
                const color = cameraColor(project, cam.id);
                const isActive = cam.id === activeCam;
                return (
                  <button
                    key={cam.id}
                    disabled={!clip}
                    onClick={() => switchCamera(cam.id)}
                    className="relative min-h-0 w-full flex-1 overflow-hidden rounded-[10px] bg-[var(--stage)] text-left transition disabled:cursor-not-allowed"
                    style={{ outline: isActive ? `3px solid ${color}` : "1px solid var(--line)", outlineOffset: isActive ? 2 : 0 }}
                  >
                    {clip ? (
                      <video
                        key={clip.file}
                        ref={(el) => {
                          videos.current[cam.id] = el;
                        }}
                        src={mediaUrl(port, proxyReady[clip.proxy] ? clip.proxy : clip.file)}
                        preload="auto"
                        playsInline
                        muted
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <span className="flex h-full items-center justify-center text-[12px] text-white/50">No clip in this scene</span>
                    )}
                    <span className="absolute left-2 top-2 flex items-center gap-1.5">
                      <span className="rounded px-1.5 py-0.5 text-[11px] font-bold text-white" style={{ background: color }}>
                        {i + 1}
                      </span>
                      <span className="rounded bg-black/55 px-1.5 py-0.5 text-[11px] text-white">{cam.name}</span>
                    </span>
                    {clip && cam.id === voiceCamera(version, scene) && (
                      <span className="absolute right-2 top-2 rounded bg-black/55 p-1 text-white" title="Voice track">
                        <Mic size={12} />
                      </span>
                    )}
                    {clip && !proxyReady[clip.proxy] && (
                      <span className="absolute bottom-2 right-2 rounded bg-black/55 px-1.5 py-0.5 text-[10px] text-white/70">
                        original 4K
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Transport */}
          <div className="panel flex shrink-0 items-center gap-2 px-3 py-2">
            <Button isIconOnly size="sm" variant="ghost" aria-label="Scene start" onPress={() => seek(range.start)}>
              <ChevronFirst size={16} />
            </Button>
            <Button isIconOnly size="sm" variant="ghost" aria-label="Back 5 seconds" onPress={() => seek(clock.current.t - 5)}>
              <Rewind size={16} />
            </Button>
            <Button isIconOnly variant="primary" aria-label={playing ? "Pause" : "Play"} onPress={() => setPlay(!playing)}>
              {playing ? <Pause size={18} /> : <Play size={18} />}
            </Button>
            <Button isIconOnly size="sm" variant="ghost" aria-label="Forward 5 seconds" onPress={() => seek(clock.current.t + 5)}>
              <FastForward size={16} />
            </Button>
            {mode === "cut" ? (
              <span className="mono mx-2 whitespace-nowrap text-[13px] text-[var(--purple)]" title="Time into the cut / total length of the cut">
                <span className="mr-1.5 font-sans text-[10px] font-bold tracking-wider">CUT</span>
                {formatTime(cutPos)} <span className="opacity-70">/ {formatTime(cutTotal)}</span>
              </span>
            ) : (
              <span className="mono mx-2 whitespace-nowrap text-[13px]">
                {formatTime(displayT - range.start)} <span className="text-[var(--muted-ink)]">/ {formatTime(range.end - range.start, false)}</span>
              </span>
            )}
            <div className="mx-1 h-6 w-px bg-[var(--line)]" />
            <Button size="sm" variant="secondary" onPress={markIn}>
              <SquareArrowRight size={15} /> In <kbd>I</kbd>
            </Button>
            <Button size="sm" variant="secondary" onPress={markOut}>
              <SquareArrowLeft size={15} /> Out <kbd>O</kbd>
            </Button>
            {inPoint !== null && (
              <Chip size="sm" color="accent" variant="soft">
                In at {formatTime(inPoint - range.start)}
              </Chip>
            )}
            <div className="ml-auto flex items-center gap-3">
              {mode !== "cut" && (
                <span className="whitespace-nowrap text-[12px] text-[var(--muted-ink)]" title="Total length of the enabled takes">
                  {segs.length} {segs.length === 1 ? "take" : "takes"} · <span className="mono font-semibold text-[var(--ink)]">{formatTime(cutTotal, false)}</span>
                </span>
              )}
              {mode === "cut" ? (
                <Button size="sm" variant="danger-soft" onPress={exitCut}>
                  <Clapperboard size={15} /> Exit preview <kbd>P</kbd>
                </Button>
              ) : (
                <Button size="sm" variant="primary" onPress={() => startCut(0)}>
                  <Scissors size={15} /> Play cut <kbd>P</kbd>
                </Button>
              )}
            </div>
          </div>

          {mode === "cut" && cutTotal > 0 && <CutRuler segs={segs} total={cutTotal} position={cutPos} index={cutIndex} brolls={windows} onJump={startCut} />}

          <div className="panel shrink-0 p-2">
            <Timeline
              project={project}
              scene={scene}
              version={version}
              clock={clock}
              peaks={peaks}
              inPoint={inPoint}
              selectedId={selectedId}
              following={playing}
              onSeek={(t) => {
                if (mode === "cut") exitCut();
                seek(t);
              }}
              onSelect={setSelectedId}
              onTrim={(id, edge, t) =>
                updateVersion((v) => ({
                  ...v,
                  segments: v.segments.map((s) =>
                    s.id !== id ? s : edge === "in" ? { ...s, in: Math.min(t, s.out - FRAME) } : { ...s, out: Math.max(t, s.in + FRAME) },
                  ),
                }))
              }
              onDeleteSwitch={(t) =>
                updateVersion((v) => ({ ...v, angles: { ...v.angles, [scene.id]: (v.angles[scene.id] ?? []).filter((s) => s.t !== t) } }))
              }
            />
          </div>
        </main>

        <CutPanel
          api={api}
          project={project}
          version={version}
          selectedId={selectedId}
          progress={progress.render}
          aiProgress={progress.ai}
          onTranscribed={loadTranscripts}
          update={update}
          updateVersion={updateVersion}
          onSelect={(id) => {
            const seg = version.segments.find((s) => s.id === id);
            setSelectedId(id);
            if (seg) {
              if (mode === "cut") exitCut();
              goToScene(seg.sceneId, seg.in);
            }
          }}
          onPlaySegment={(id) => {
            const index = segs.findIndex((s) => s.id === id);
            if (index >= 0) startCut(index);
          }}
        />
      </div>
    </div>
  );
}

function CutRuler({
  segs,
  total,
  position,
  index,
  brolls,
  onJump,
}: {
  segs: { id: string; out: number; in: number; label: string }[];
  total: number;
  position: number;
  index: number;
  brolls: { broll: { id: string; title: string }; start: number; end: number }[];
  onJump(i: number): void;
}) {
  return (
    <div className="panel p-1">
      <div className="relative flex h-[22px] overflow-hidden rounded-md">
      {segs.map((s, i) => (
        <button
          key={s.id}
          onClick={() => onJump(i)}
          title={s.label}
          className="h-full truncate border-r-2 border-white px-1.5 text-left text-[10px] font-semibold text-white"
          style={{ width: `${((s.out - s.in) / total) * 100}%`, background: i === index ? "#6950cb" : "#9c86e6" }}
        >
          {s.label}
        </button>
      ))}
      {brolls.map((w) => (
        <span
          key={w.broll.id}
          title={`B-roll: ${w.broll.title}`}
          className="pointer-events-none absolute bottom-0 h-[5px] rounded-sm bg-[#d08a3c]"
          style={{ left: `${(w.start / total) * 100}%`, width: `${(Math.min(w.end, total) - w.start) / total * 100}%` }}
        />
      ))}
      <span className="pointer-events-none absolute bottom-0 top-0 w-[2px] bg-[var(--ink)]" style={{ left: `${(position / total) * 100}%` }} />
      </div>
    </div>
  );
}
