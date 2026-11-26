import type { BRoll, Project, Scene, Segment, Version } from "./types";

export const FRAME = 1 / 30;

/** Per-camera colors drawn from the landing page palette. */
export const CAMERA_COLORS = ["#7757d8", "#d08a3c", "#3f8f7a", "#c2508a", "#4a6fd1"];

export function cameraColor(project: Project, cameraId: string) {
  const i = project.cameras.findIndex((c) => c.id === cameraId);
  return CAMERA_COLORS[(i < 0 ? 0 : i) % CAMERA_COLORS.length];
}

export function uid(prefix: string) {
  return `${prefix}-${Math.random().toString(36).slice(2, 8)}${Date.now().toString(36).slice(-3)}`;
}

/** Timeline range of a scene: the union of every clip's coverage. */
export function sceneRange(scene: Scene) {
  const clips = Object.values(scene.clips);
  return {
    start: Math.min(...clips.map((c) => -c.offset)),
    end: Math.max(...clips.map((c) => c.duration - c.offset)),
  };
}

export function activeVersion(project: Project): Version {
  return project.versions.find((v) => v.id === project.activeVersionId) ?? project.versions[0];
}

export function voiceCamera(version: Version, scene: Scene) {
  return scene.clips[version.audioCamera] ? version.audioCamera : Object.keys(scene.clips)[0];
}

export function cameraAt(version: Version, scene: Scene, t: number) {
  let cam = voiceCamera(version, scene);
  for (const s of version.angles[scene.id] ?? []) {
    if (s.t <= t + 1e-6 && scene.clips[s.camera]) cam = s.camera;
  }
  return cam;
}

export function enabledSegments(version: Version) {
  return version.segments.filter((s) => s.enabled && s.out - s.in > FRAME);
}

export function cutDuration(segments: Segment[]) {
  return segments.reduce((sum, s) => sum + (s.out - s.in), 0);
}

/** Where each B-roll plays in the cut (seconds from the cut's start); B-rolls whose take isn't in the cut are left out. */
export function brollWindows(version: Version): { broll: BRoll; start: number; end: number }[] {
  const segs = enabledSegments(version);
  const out: { broll: BRoll; start: number; end: number }[] = [];
  for (const b of version.brolls ?? []) {
    let offset = 0;
    for (const seg of segs) {
      if (seg.sceneId === b.sceneId && b.t >= seg.in - 1e-3 && b.t < seg.out) {
        const start = offset + Math.max(0, b.t - seg.in);
        out.push({ broll: b, start, end: start + b.duration });
        break;
      }
      offset += seg.out - seg.in;
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

export function formatTime(seconds: number, withFrames = true) {
  const sign = seconds < 0 ? "-" : "";
  const s = Math.abs(seconds);
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  const f = Math.floor((s % 1) * 30);
  const base = `${sign}${m}:${String(sec).padStart(2, "0")}`;
  return withFrames ? `${base}:${String(f).padStart(2, "0")}` : base;
}

export function mediaUrl(port: number, file: string) {
  return `http://127.0.0.1:${port}/?p=${encodeURIComponent(file)}`;
}
