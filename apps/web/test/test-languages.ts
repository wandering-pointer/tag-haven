/** 测试不启动桌面壳，显式注入与发布版相同的磁盘语言包。 */
import zh from '../../../languages/zh-CN.json';
import en from '../../../languages/en-US.json';
import { installLanguagePacks } from '../src/i18n/core';

export const testPacks = [zh, en];
installLanguagePacks(testPacks);
export { setLocalePreference } from '../src/i18n/core';
