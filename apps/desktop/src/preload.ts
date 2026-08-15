import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('tagHaven', {
  getServerPort: (): Promise<string> => ipcRenderer.invoke('app:get-server-port'),
});
