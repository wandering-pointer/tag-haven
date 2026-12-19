/// <reference types="vite/client" />

declare module '*.vue' {
  import type { DefineComponent } from 'vue';
  const component: DefineComponent<Record<string, unknown>, Record<string, unknown>, unknown>;
  export default component;
}

/**
 * Electron 预加载暴露的受限桥接。
 * 复制和缩略图只接收项目文件标识，不接受任意磁盘路径。
 */
interface Window {
  tagHaven?: {
    /** 取本机后端端口；未就绪、已退出、打包态或非受信来源时返回空字符串。 */
    getServerPort(): Promise<string>;
    /** 选择项目目录；返回绝对路径，取消、不可用或非受信来源时返回 null。 */
    selectProjectDirectory(): Promise<string | null>;
    /** 将项目原件复制到系统文件剪贴板。 */
    copyFile?(fileId: string): Promise<boolean>;
    /** 读取或生成最长边不超过 96 像素的缩略图。 */
    thumbnail?(fileId: string): Promise<string | null>;
  };
}
