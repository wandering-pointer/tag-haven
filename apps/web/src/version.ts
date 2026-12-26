import manifest from '../../../package.json' with { type: 'json' };

/** 由构建时的根清单提供，离线或后端未就绪时也可显示。 */
export const APP_VERSION = `v${manifest.version}`;
