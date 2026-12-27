import manifest from '../../../package.json' with { type: 'json' };

/** Vite 生产构建注入提交对应的版本，开发和测试使用根清单。 */
declare const __BUILD_VERSION__: string;
export const APP_VERSION = typeof __BUILD_VERSION__ === 'undefined' ? `v${manifest.version}` : __BUILD_VERSION__;
