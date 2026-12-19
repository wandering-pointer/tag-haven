/** 只借用标准包的键类型；类型导入在构建后擦除，不把译文打进 JS。 */
import type english from '../../../../languages/en-US.json';

/** 新增界面键时由类型检查核对标准包。 */
export type MessageKey = keyof typeof english.messages;
