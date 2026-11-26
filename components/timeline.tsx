"use client";

import { useEffect, useRef, useState } from "react";
import { cameraColor, formatTime, sceneRange } from "@/lib/project";
import type { Project, Scene, Segment, Version } from "@/lib/types";

type Peaks = { perSecond: number; peaks: number[] };

type Props = {
  project: Project;
  scene: Scene;
  version: Version;
  clock: React.RefObject<{ t: number }>;
  peaks: Record<string, Peaks | undefined>;
  inPoint: number | null;
  selectedId: string | null;
  following: boolean;
  onSeek(t: number): void;
  onSelect(id: string | null): void;
  onTrim(id: string, edge: "in" | "out", t: number): void;
  onDeleteSwitch(t: number): void;
};

const RULER = 22;
const ANGLE = 20;
const SEGMENTS = 30;
const WAVE = 28;
const EDGE_PX = 6;

export function Timeline(props: Props) {
  const { project, scene, version, clock, peaks, inPoint, selectedId, following } = props;
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const staticRef = useRef<HTMLCanvasElement | null>(null);
  const [width, setWidth] = useState(800);
  const range = sceneRange(scene);
  const total = range.end - range.start;
  const [view, setView] = useState({ start: range.start, pps: width / total });
  const viewRef = useRef(view);
  viewRef.current = view;
  const dragRef = useRef<null | { kind: "seek" } | { kind: "trim"; id: string; edge: "in" | "out" }>(null);
  const cams = project.cameras.filter((c) => scene.clips[c.id]);
  const height = RULER + ANGLE + SEGMENTS + cams.length * WAVE + 8;
  const sceneSegments = version.segments.filter((s) => s.sceneId === scene.id);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => setWidth(Math.max(200, Math.floor(entry.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Fit the whole scene whenever the scene or the width changes.
  useEffect(() => {
    setView({ start: range.start, pps: width / total });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scene.id, width]);

  const xOf = (t: number) => (t - viewRef.current.start) * viewRef.current.pps;
  const tOf = (x: number) => viewRef.current.start + x / viewRef.current.pps;

  // Static layer: ruler, angles, segments, waveforms.
  useEffect(() => {
    const dpr = window.devicePixelRatio || 1;
    const c = staticRef.current ?? document.createElement("canvas");
    staticRef.current = c;
    c.width = width * dpr;
    c.height = height * dpr;
    const g = c.getContext("2d")!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, width, height);
    g.fillStyle = "#fff";
    g.fillRect(0, 0, width, height);
    const x = (t: number) => (t - view.start) * view.pps;
    const visibleEnd = view.start + width / view.pps;

    // Ruler
    g.fillStyle = "#f7f6f2";
    g.fillRect(0, 0, width, RULER);
    const steps = [1, 2, 5, 10, 15, 30, 60, 120, 300];
    const step = steps.find((s) => s * view.pps >= 70) ?? 600;
    g.font = "10px ui-monospace, Menlo, monospace";
    g.textBaseline = "middle";
    for (let t = Math.ceil((view.start - range.start) / step) * step + range.start; t < visibleEnd; t += step) {
      const px = x(t);
      g.fillStyle = "#e8e5df";
      g.fillRect(px, RULER - 6, 1, 6);
      g.fillStyle = "#746b7d";
      g.fillText(formatTime(t - range.start, false), px + 3, RULER / 2);
    }

    // Angle lane
    let y = RULER;
    const switches = (version.angles[scene.id] ?? []).filter((s) => scene.clips[s.camera]);
    const firstCam = scene.clips[version.audioCamera] ? version.audioCamera : Object.keys(scene.clips)[0];
    const bounds = [{ t: range.start, camera: firstCam }, ...switches];
    bounds.forEach((b, i) => {
      const end = bounds[i + 1]?.t ?? range.end;
      g.fillStyle = cameraColor(project, b.camera);
      g.globalAlpha = 0.85;
      g.fillRect(x(b.t), y + 3, Math.max(1, x(end) - x(b.t)), ANGLE - 6);
      g.globalAlpha = 1;
      if (i > 0) {
        g.fillStyle = "#27252c";
        g.fillRect(x(b.t) - 0.5, y, 1.5, ANGLE);
      }
    });

    // Segment lane
    y += ANGLE;
    g.fillStyle = "#fbfaf7";
    g.fillRect(0, y, width, SEGMENTS);
    for (const seg of sceneSegments) {
      const sx = x(seg.in);
      const sw = Math.max(2, x(seg.out) - sx);
      const selected = seg.id === selectedId;
      g.fillStyle = seg.enabled ? (selected ? "#6950cb" : "#9c86e6") : "#d9d4ca";
      roundRect(g, sx, y + 4, sw, SEGMENTS - 8, 5);
      g.fill();
      if (selected) {
        g.strokeStyle = "#27252c";
        g.lineWidth = 1.5;
        g.stroke();
      }
      if (sw > 30) {
        g.save();
        g.beginPath();
        g.rect(sx + 4, y, sw - 8, SEGMENTS);
        g.clip();
        g.fillStyle = seg.enabled ? "#fff" : "#746b7d";
        g.font = "600 11px Arial";
        g.fillText(seg.label, sx + 6, y + SEGMENTS / 2);
        g.restore();
      }
    }
    if (inPoint !== null) {
      g.fillStyle = "#7757d8";
      g.fillRect(x(inPoint) - 1, y, 2, SEGMENTS);
      g.beginPath();
      g.moveTo(x(inPoint), y);
      g.lineTo(x(inPoint) + 8, y);
      g.lineTo(x(inPoint), y + 8);
      g.fill();
    }

    // Waveforms, aligned to the clap
    y += SEGMENTS;
    for (const cam of cams) {
      const clip = scene.clips[cam.id];
      const p = peaks[cam.id];
      const mid = y + WAVE / 2;
      g.fillStyle = "#f7f6f2";
      g.fillRect(0, y + 1, width, WAVE - 2);
      const color = cameraColor(project, cam.id);
      g.fillStyle = color;
      if (p) {
        const isVoice = cam.id === version.audioCamera;
        g.globalAlpha = isVoice ? 0.95 : 0.55;
        for (let px = 0; px < width; px++) {
          const t0 = tOfView(view, px) + clip.offset;
          const t1 = tOfView(view, px + 1) + clip.offset;
          if (t1 < 0 || t0 > clip.duration) continue;
          const a = Math.max(0, Math.floor(t0 * p.perSecond));
          const b = Math.min(p.peaks.length, Math.max(a + 1, Math.ceil(t1 * p.perSecond)));
          let m = 0;
          for (let i = a; i < b; i++) if (p.peaks[i] > m) m = p.peaks[i];
          const h = Math.max(1, Math.min(1, Math.sqrt(m)) * (WAVE / 2 - 3));
          g.fillRect(px, mid - h, 1, h * 2);
        }
        g.globalAlpha = 1;
      }
      g.fillStyle = "#27252c";
      g.font = "600 10px Arial";
      g.fillText(`${cam.name}${cam.id === version.audioCamera ? "  · voice" : ""}`, 6, y + 9);
      y += WAVE;
    }

    // Clap marker (t = 0)
    g.strokeStyle = "#d08a3c";
    g.setLineDash([3, 3]);
    g.beginPath();
    g.moveTo(x(0), RULER);
    g.lineTo(x(0), height);
    g.stroke();
    g.setLineDash([]);
    g.fillStyle = "#d08a3c";
    g.font = "600 9px Arial";
    g.fillText("CLAP", x(0) + 3, RULER + ANGLE + SEGMENTS - 4);
    drawFrame();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [width, height, view, project, scene, version, peaks, inPoint, selectedId]);

  function drawFrame() {
    const canvas = canvasRef.current;
    const layer = staticRef.current;
    if (!canvas || !layer) return;
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== width * dpr || canvas.height !== height * dpr) {
      canvas.width = width * dpr;
      canvas.height = height * dpr;
    }
    const g = canvas.getContext("2d")!;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.drawImage(layer, 0, 0);
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    const px = xOf(clock.current.t);
    g.fillStyle = "#27252c";
    g.fillRect(px - 0.75, 0, 1.5, height);
    g.beginPath();
    g.moveTo(px - 6, 0);
    g.lineTo(px + 6, 0);
    g.lineTo(px, 8);
    g.fill();
  }

  // Playhead layer, every frame; pages the view while following playback.
  useEffect(() => {
    let raf = 0;
    const loop = () => {
      const v = viewRef.current;
      const t = clock.current.t;
      const visible = width / v.pps;
      if (following && !dragRef.current && (t > v.start + visible * 0.95 || t < v.start)) {
        setView({ ...v, start: Math.max(range.start, Math.min(t - visible * 0.1, range.end - visible)) });
      }
      drawFrame();
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  });

  function hitEdge(x: number, y: number) {
    if (y < RULER + ANGLE || y > RULER + ANGLE + SEGMENTS) return null;
    for (const s of sceneSegments) {
      if (Math.abs(xOf(s.in) - x) <= EDGE_PX) return { id: s.id, edge: "in" as const };
      if (Math.abs(xOf(s.out) - x) <= EDGE_PX) return { id: s.id, edge: "out" as const };
    }
    return null;
  }

  function local(e: React.MouseEvent) {
    const r = canvasRef.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  function onMouseDown(e: React.MouseEvent) {
    if (e.button !== 0) return;
    const { x, y } = local(e);
    const edge = hitEdge(x, y);
    if (edge) {
      dragRef.current = { kind: "trim", ...edge };
      props.onSelect(edge.id);
      return;
    }
    if (y >= RULER + ANGLE && y <= RULER + ANGLE + SEGMENTS) {
      const t = tOf(x);
      const seg = sceneSegments.find((s) => t >= s.in && t <= s.out);
      props.onSelect(seg?.id ?? null);
    }
    dragRef.current = { kind: "seek" };
    props.onSeek(tOf(x));
  }

  function onMouseMove(e: React.MouseEvent) {
    const { x, y } = local(e);
    const drag = dragRef.current;
    canvasRef.current!.style.cursor = drag?.kind === "trim" || hitEdge(x, y) ? "ew-resize" : "pointer";
    if (!drag) return;
    const t = Math.max(range.start, Math.min(range.end, tOf(x)));
    if (drag.kind === "seek") props.onSeek(t);
    else {
      props.onTrim(drag.id, drag.edge, t);
      props.onSeek(t);
    }
  }

  function onContextMenu(e: React.MouseEvent) {
    e.preventDefault();
    const { x, y } = local(e);
    if (y < RULER || y > RULER + ANGLE) return;
    const sw = (version.angles[scene.id] ?? []).find((s) => Math.abs(xOf(s.t) - x) <= EDGE_PX);
    if (sw) props.onDeleteSwitch(sw.t);
  }

  function onWheel(e: React.WheelEvent) {
    const v = viewRef.current;
    if (e.ctrlKey || e.metaKey) {
      const { x } = local(e);
      const anchor = tOf(x);
      const pps = Math.min(400, Math.max(width / total, v.pps * Math.exp(-e.deltaY * 0.01)));
      setView({ pps, start: clampStart(anchor - x / pps, pps) });
    } else {
      const delta = (Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY) / v.pps;
      setView({ ...v, start: clampStart(v.start + delta, v.pps) });
    }
  }

  function clampStart(start: number, pps: number) {
    return Math.max(range.start, Math.min(start, range.end - width / pps));
  }

  useEffect(() => {
    const up = () => (dragRef.current = null);
    window.addEventListener("mouseup", up);
    return () => window.removeEventListener("mouseup", up);
  }, []);

  const zoomed = view.pps > (width / total) * 1.01;
  return (
    <div ref={wrapRef} className="relative w-full">
      <canvas
        ref={canvasRef}
        style={{ width, height, display: "block", borderRadius: 10 }}
        onMouseDown={onMouseDown}
        onMouseMove={onMouseMove}
        onContextMenu={onContextMenu}
        onWheel={onWheel}
      />
      <div className="mt-1 flex items-center justify-between text-[11px] text-[var(--muted-ink)]">
        <span>
          Click to seek · drag segment edges to trim · right-click a camera switch to remove it · ⌘/pinch-scroll to zoom
        </span>
        {zoomed && (
          <button className="underline" onClick={() => setView({ start: range.start, pps: width / total })}>
            Fit scene
          </button>
        )}
      </div>
    </div>
  );
}

function tOfView(view: { start: number; pps: number }, x: number) {
  return view.start + x / view.pps;
}

function roundRect(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  g.beginPath();
  g.roundRect(x, y, w, h, Math.min(r, w / 2));
}

export type { Peaks, Segment };
