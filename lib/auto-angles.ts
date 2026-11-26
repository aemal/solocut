import { enabledSegments } from "./project";
import type { AngleSwitch, Project, Scene, Version } from "./types";

/** Seconds on the main camera between inserts, and the length of an insert. */
const MAIN_HOLD: [number, number] = [4, 9];
const INSERT_HOLD: [number, number] = [1.5, 3.2];
const MIN_PIECE = 0.8; // never switch this close to a segment's end

/** Small seeded PRNG so a shuffle can be reproduced from its seed. */
function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const covers = (scene: Scene, camera: string, from: number, to: number) => {
  const clip = scene.clips[camera];
  return !!clip && from >= -clip.offset && to <= clip.duration - clip.offset;
};

/**
 * Random multicam edit: the main camera carries the cut and the other cameras
 * cut in briefly, in shuffled order, wherever they have footage.
 */
export function randomAngles(project: Project, version: Version, main: string, seed = Date.now()): Record<string, AngleSwitch[]> {
  const rand = mulberry32(seed);
  const between = ([a, b]: [number, number]) => a + rand() * (b - a);
  const others = project.cameras.map((c) => c.id).filter((c) => c !== main);
  let queue: string[] = [];
  let lastInsert = "";
  const nextInsert = (scene: Scene, t: number, len: number) => {
    for (let tries = 0; tries < others.length * 2; tries++) {
      if (!queue.length) {
        queue = [...others].sort(() => rand() - 0.5);
        if (queue.length > 1 && queue[0] === lastInsert) queue.push(queue.shift()!);
      }
      const cam = queue.shift()!;
      if (covers(scene, cam, t, t + len)) return (lastInsert = cam);
    }
    return null;
  };

  const angles: Record<string, AngleSwitch[]> = {};
  let current = main;
  let hold = between(MAIN_HOLD);
  const toggle = (scene: Scene, base: string, t: number, end: number) => {
    if (current !== base) {
      current = base;
      hold = between(MAIN_HOLD);
      return;
    }
    const len = between(INSERT_HOLD);
    const cam = nextInsert(scene, t, Math.min(end, t + len));
    if (cam) current = cam;
    hold = len;
  };
  for (const seg of enabledSegments(version)) {
    const scene = project.scenes.find((s) => s.id === seg.sceneId);
    if (!scene) continue;
    const list = (angles[scene.id] ??= []);
    const base = scene.clips[main] ? main : Object.keys(scene.clips)[0];
    // A switch that fell due at the end of the last take happens on this cut.
    if (hold < MIN_PIECE / 2) toggle(scene, base, seg.in, seg.out);
    if (current !== base && !covers(scene, current, seg.in, Math.min(seg.out, seg.in + hold))) current = base;
    // Each segment states its camera at its in point, since takes play out of recording order.
    list.push({ t: seg.in, camera: current });
    let t = seg.in;
    while (t + hold < seg.out - MIN_PIECE) {
      t += hold;
      toggle(scene, base, t, seg.out);
      list.push({ t: +t.toFixed(3), camera: current });
    }
    hold -= seg.out - t;
  }
  for (const list of Object.values(angles)) list.sort((a, b) => a.t - b.t);
  return holdMainDuringBrolls(project, version, angles, main);
}

/** In-scene B-rolls are laid out around the main camera's framing, so no cut-aways while one plays. */
function holdMainDuringBrolls(project: Project, version: Version, angles: Record<string, AngleSwitch[]>, main: string) {
  for (const b of version.brolls ?? []) {
    if (b.mode !== "scene") continue;
    const scene = project.scenes.find((s) => s.id === b.sceneId);
    if (!scene) continue;
    const base = scene.clips[main] ? main : Object.keys(scene.clips)[0];
    const [from, to] = [b.t, b.t + b.duration];
    const list = angles[scene.id] ?? [];
    const after = list.filter((s) => s.t <= to + 1e-6).at(-1)?.camera ?? base;
    // A switch just before the B-roll (often the take's own first frame) also takes the main camera, so it never flashes.
    const kept = list.filter((s) => s.t < from || s.t > to).map((s) => (s.t >= from - 1 && s.t < from ? { ...s, camera: base } : s));
    angles[scene.id] = [...kept, { t: from, camera: base }, { t: +to.toFixed(3), camera: after }].sort((a, b) => a.t - b.t);
  }
  return angles;
}
