const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("deepIp", {
  state: () => ipcRenderer.invoke("dip:state"),
  rotate: () => ipcRenderer.invoke("dip:rotate"),
  restart: () => ipcRenderer.invoke("dip:restart"),
  copy: (text) => ipcRenderer.invoke("dip:copy", text),
  setConfig: (patch) => ipcRenderer.invoke("dip:config-set", patch),
  warp: (enable) => ipcRenderer.invoke("dip:warp", enable),
  checkUpdate: () => ipcRenderer.invoke("dip:update-check"),
  installUpdate: () => ipcRenderer.invoke("dip:update-install"),
  applyUpdate: () => ipcRenderer.invoke("dip:update-apply"),
  updatePage: () => ipcRenderer.invoke("dip:update-page"),
  quit: () => ipcRenderer.invoke("dip:quit"),
  onState: (handler) => {
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on("dip:state", listener);
    return () => ipcRenderer.removeListener("dip:state", listener);
  },
  onLog: (handler) => {
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on("dip:log", listener);
    return () => ipcRenderer.removeListener("dip:log", listener);
  },
});
