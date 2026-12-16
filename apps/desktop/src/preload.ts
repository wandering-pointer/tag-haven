import { contextBridge, ipcRenderer } from 'electron';

// 只暴露端口查询：返回纯十进制端口字符串；未就绪、已退出、打包态或来源不可信时返回空字符串。
// 主机固定为 127.0.0.1，项目访问密钥不经 IPC 传递。
contextBridge.exposeInMainWorld('tagHaven', {
  getServerPort: (): Promise<string> => ipcRenderer.invoke('app:get-server-port'),
});
