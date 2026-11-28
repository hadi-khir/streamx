// What only the app can do for the page: the system's folder picker, for where downloads go
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('streamer', {
	chooseFolder: (current) => ipcRenderer.invoke('choose-folder', current)
});
