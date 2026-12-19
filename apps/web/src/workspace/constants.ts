/**
 * 工作台内存示例共用的常量。
 * 文案集中在这里，保证「只是内存示例」这件事在每个入口都写清楚。
 */
import { t } from '../i18n';

/** 文件根的目录路径：空串。 */
export const ROOT_SPACE_PATH = '';

/** 文件根的显示名。 */
export function rootSpaceText(): string {
  return t('space.root');
}

/** 当前所选目录下直属文件的所在目录文案。 */
export function currentSpaceText(): string {
  return t('space.current');
}

/** 每条操作结果都带这句，说明数据只在内存里。 */
export function demoNoticeSuffix(): string {
  return t('demo.noticeSuffix');
}

/** 页面顶部的示例说明。 */
export function demoNoticeText(): string {
  return t('demo.noticeText');
}
