const { contextBridge, ipcRenderer } = require('electron');

const call = (method) => async (...args) => {
  const { value, error } = await ipcRenderer.invoke('ezq:call', method, ...args);
  if (error !== undefined) throw new Error(error);
  return value;
};

const subscribe = (channel) => (cb) => {
  const listener = (_event, ...data) => cb(...data);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.off(channel, listener);
};

contextBridge.exposeInMainWorld('ezq', {
  getState: call('getState'),
  createSink: call('createSink'),
  updateSink: call('updateSink'),
  deleteSink: call('deleteSink'),
  setDefault: call('setDefault'),
  savePreset: call('savePreset'),
  deletePreset: call('deletePreset'),
  undo: call('undo'),
  redo: call('redo'),
  setEq: (id, eq, preset, edit) => ipcRenderer.send('ezq:setEq', id, eq, preset, edit),
  setAnalyzer: (ids) => ipcRenderer.send('ezq:setAnalyzer', ids),
  viewChanged: (view, call) => ipcRenderer.send('ezq:view', view, call),
  onSetView: subscribe('ezq:setView'),
  onNotice: subscribe('ezq:notice'),
  onState: subscribe('ezq:state'),
  onSpectrum: subscribe('ezq:spectrum'),
});
