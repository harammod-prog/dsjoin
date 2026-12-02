'use strict';
/*
 * Preload — the only bridge between the renderer and Node.
 *
 * contextIsolation is on and nodeIntegration is off, so the renderer has no
 * access to fs, child_process or the network stack. Every call goes through a
 * named IPC channel handled in main.js, which is also where the API bearer
 * token lives: the token is never exposed to page code.
 *
 * `get/post/put/del` resolve with the response body and REJECT on failure, so
 * the UI can use ordinary try/catch instead of checking a status flag.
 */
const { contextBridge, ipcRenderer } = require('electron');

async function call(method, path, body) {
  const res = await ipcRenderer.invoke('api', { method, path, body });
  if (!res || !res.ok) throw new Error((res && res.error) || 'Request failed');
  return res.data;
}

// Keep one listener per channel no matter how many times the UI subscribes —
// a tab switch that re-registered would otherwise duplicate every log line.
function listener(channel) {
  const subs = new Set();
  ipcRenderer.on(channel, (_e, payload) => {
    subs.forEach((fn) => { try { fn(payload); } catch (_) {} });
  });
  return (fn) => {
    if (typeof fn === 'function') subs.add(fn);
    return () => subs.delete(fn);
  };
}

const onLog = listener('log');
const onStatus = listener('status');
const onBackendReady = listener('backend-ready');
const onBackendError = listener('backend-error');
// main.js sends the first-run environment report on 'runtime' (browser found,
// extensions, data folder, writability). Bridged so the UI can show it; a UI
// that ignores it is unaffected.
const onRuntime = listener('runtime');

contextBridge.exposeInMainWorld('api', {
  get: (p) => call('GET', p),
  post: (p, b) => call('POST', p, b === undefined ? {} : b),
  put: (p, b) => call('PUT', p, b === undefined ? {} : b),
  del: (p) => call('DELETE', p),

  onLog,
  onStatus,
  onBackendReady,
  onBackendError,
  onRuntime,

  pickFile: (kind) => ipcRenderer.invoke('pick-file', kind),
  readImportFile: (p) => ipcRenderer.invoke('read-import-file', p),
  saveFile: (name, content) => ipcRenderer.invoke('save-file', { name, content }),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  paths: () => ipcRenderer.invoke('paths'),
});
