export type Clip = {
  file: string;
  proxy: string;
  duration: number;
  width: number;
  height: number;
  fps: number;
  createdAt: string;
  /** Time of the sync clap inside this clip (s). Timeline t = clipTime - offset. */
  offset: number;
  syncConfidence?: number;
};

export type Camera = { id: string; name: string };

export type Scene = {
  id: string;
  name: string;
  recordedAt: string;
  clips: Record<string, Clip>;
  synced: boolean;
};

export type Segment = {
  id: string;
  sceneId: string;
  in: number;
  out: number;
  label: string;
  enabled: boolean;
};

export type AngleSwitch = { t: number; camera: string };

/** A HyperFrames motion graphic shown full screen over the cut, starting where `anchorText` is spoken (scene time t). */
export type BRoll = {
  id: string;
  /** "scene": layered around the speaker (behind / front, with a person matte); "full": a full-frame card. */
  mode?: "scene" | "full";
  title: string;
  anchorText: string;
  sceneId: string;
  t: number;
  duration: number;
  html: string;
  assets: string[];
};

export type Version = {
  id: string;
  name: string;
  /** Set on versions the AI cutter made: why each take was picked. */
  ai?: {
    model: string;
    summary: string;
    lines: AiCutLine[];
    seed: number;
    /** Conversation refining this cut with the AI. */
    chat?: ChatMessage[];
    /** The cut before the last AI change, for Undo. */
    undo?: { segments: Segment[]; angles: Record<string, AngleSwitch[]>; summary: string; lines: AiCutLine[]; brolls?: BRoll[] };
  };
  audioCamera: string;
  segments: Segment[];
  angles: Record<string, AngleSwitch[]>;
  brolls?: BRoll[];
  createdAt: string;
};

export type Project = {
  schema: number;
  footageRoot: string;
  createdAt: string;
  updatedAt: string;
  referenceCamera: string;
  cameras: Camera[];
  scenes: Scene[];
  activeVersionId: string;
  versions: Version[];
  render: { quality: "1080p" | "4k"; captions?: boolean; outputs: { file: string; versionId: string; at: string }[] };
  ai?: { model: string; context: string; assetsDir?: string; autoBrolls?: boolean };
};

export type Utterance = { id: string; sceneId: string; start: number; end: number; text: string; confidence: number; fillers: number };

export type AiStatus = {
  whisper: boolean;
  modelReady: boolean;
  keyHint: string | null;
  defaultModel: string;
  transcribed: Record<string, number | null>;
};

export type AiCutLine = { n: number; text: string; sceneId: string; reason: string; takes: number };

export type ChatMessage = { role: "user" | "assistant"; text: string; at: string };

export type AiCutResult = {
  segments: Omit<Segment, "id">[];
  lines: AiCutLine[];
  summary: string;
  model: string;
};

export type Progress = { task: string; value: number; label: string };

export type MulticamApi = {
  init(): Promise<{ mediaPort: number; lastFolder: string | null }>;
  chooseFolder(): Promise<string | null>;
  openProject(root: string): Promise<{ project: Project; file: string; isNew: boolean }>;
  rescan(root: string): Promise<{ project: Project; file: string; isNew: boolean }>;
  saveProject(project: Project): Promise<string>;
  ensureProxies(project: Project): Promise<{ proxy: string; ready: boolean }[]>;
  syncScene(scene: Scene, referenceCamera: string): Promise<Record<string, { offset: number; confidence: number }>>;
  waveform(clip: Clip): Promise<{ perSecond: number; peaks: number[] }>;
  fileExists(files: string[]): Promise<boolean[]>;
  render(project: Project, versionId: string, quality: string): Promise<string>;
  reveal(file: string): Promise<void>;
  openPath(file: string): Promise<string>;
  aiStatus(project: Project): Promise<AiStatus>;
  aiDownloadModel(): Promise<void>;
  aiTranscribe(project: Project, camera: string): Promise<AiStatus>;
  aiTranscripts(project: Project, camera: string): Promise<Utterance[]>;
  aiSetKey(key: string): Promise<{ hint: string; models: string[] }>;
  aiClearKey(): Promise<void>;
  aiModels(): Promise<string[]>;
  aiCut(
    project: Project,
    options: { camera: string; model: string; context: string; brolls: boolean },
  ): Promise<AiCutResult & { brolls: BRoll[]; brollNote?: string }>;
  aiRefine(
    project: Project,
    options: { versionId: string; model: string; context: string; instruction: string },
  ): Promise<Omit<AiCutResult, "segments"> & { segments: AiCutResult["segments"] | null; reply: string; brolls: BRoll[] }>;
  brollLibrary(project: Project): Promise<{ dir: string; images: string[] }>;
  chooseLibrary(): Promise<string | null>;
  brollPreview(project: Project, versionId: string, brollId: string): Promise<string>;
  onProgress(cb: (p: Progress) => void): () => void;
  onStatus(cb: (s: { message: string }) => void): () => void;
  onRenderLog(cb: (line: string) => void): () => void;
};

declare global {
  interface Window {
    solocut?: MulticamApi;
  }
}
