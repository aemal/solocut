const { contextBridge, ipcRenderer } = require("electron");

const listen = (channel) => (callback) => {
  const handler = (_e, payload) => callback(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
};

contextBridge.exposeInMainWorld("solocut", {
  init: () => ipcRenderer.invoke("init"),
  chooseFolder: () => ipcRenderer.invoke("choose-folder"),
  openProject: (root) => ipcRenderer.invoke("open-project", root),
  rescan: (root) => ipcRenderer.invoke("rescan", root),
  saveProject: (project) => ipcRenderer.invoke("save-project", project),
  ensureProxies: (project) => ipcRenderer.invoke("ensure-proxies", project),
  syncScene: (scene, referenceCamera) => ipcRenderer.invoke("sync-scene", { scene, referenceCamera }),
  waveform: (clip) => ipcRenderer.invoke("waveform", clip),
  fileExists: (files) => ipcRenderer.invoke("file-exists", files),
  render: (project, versionId, quality) => ipcRenderer.invoke("render", { project, versionId, quality }),
  reveal: (file) => ipcRenderer.invoke("reveal", file),
  openPath: (file) => ipcRenderer.invoke("open-path", file),
  aiStatus: (project) => ipcRenderer.invoke("ai-status", project),
  aiDownloadModel: () => ipcRenderer.invoke("ai-download-model"),
  aiTranscribe: (project, camera) => ipcRenderer.invoke("ai-transcribe", { project, camera }),
  aiTranscripts: (project, camera) => ipcRenderer.invoke("ai-transcripts", { project, camera }),
  aiSetKey: (key) => ipcRenderer.invoke("ai-set-key", key),
  aiClearKey: () => ipcRenderer.invoke("ai-clear-key"),
  aiModels: () => ipcRenderer.invoke("ai-models"),
  aiCut: (project, options) => ipcRenderer.invoke("ai-cut", { project, ...options }),
  aiRefine: (project, options) => ipcRenderer.invoke("ai-refine", { project, ...options }),
  brollLibrary: (project) => ipcRenderer.invoke("broll-library", project),
  chooseLibrary: () => ipcRenderer.invoke("choose-library"),
  brollPreview: (project, versionId, brollId) => ipcRenderer.invoke("broll-preview", { project, versionId, brollId }),
  onProgress: listen("progress"),
  onStatus: listen("status"),
  onRenderLog: listen("render-log"),
});
