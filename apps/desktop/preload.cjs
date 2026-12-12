const { contextBridge, ipcRenderer } = require("electron");

if (process.isMainFrame) {
  contextBridge.exposeInMainWorld("fractalDesktop", {
    openProject: () => ipcRenderer.invoke("fractal:open-project"),
    saveProject: () => ipcRenderer.invoke("fractal:save-project"),
    exportWav: (range) => ipcRenderer.invoke("fractal:export-wav", range),
    relinkWav: () => ipcRenderer.invoke("fractal:relink-wav"),
    openRecent: (index) => ipcRenderer.invoke("fractal:open-recent", index),
    loadWorkspace: () => ipcRenderer.invoke("fractal:load-workspace"),
    saveWorkspace: (layout) => ipcRenderer.invoke("fractal:save-workspace", layout),
    onFileAction: (listener) => {
      const receive = (_event, action, index) => listener(action, index);
      ipcRenderer.on("fractal:file-action", receive);
      return () => ipcRenderer.removeListener("fractal:file-action", receive);
    },
  });
}
