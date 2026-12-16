/// <reference types="vite/client" />

declare module '*.vue' {
  import type { DefineComponent } from 'vue';
  const component: DefineComponent<Record<string, unknown>, Record<string, unknown>, unknown>;
  export default component;
}

/**
 * Electron 预加载暴露的受限桥接。
 * 只声明取本机后端端口这一个能力：主机、项目访问密钥与其它信息都不经 IPC 传递。
 */
interface Window {
  tagHaven?: {
    /** 取本机后端端口；未就绪、已退出、打包态或非受信来源时返回空字符串。 */
    getServerPort(): Promise<string>;
  };
}
