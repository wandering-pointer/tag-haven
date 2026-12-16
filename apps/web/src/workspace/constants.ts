/**
 * 工作台内存示例共用的常量。
 * 文案集中在这里，保证「只是内存示例」这件事在每个入口都写清楚。
 */

/** 文件根的空间路径：空串。 */
export const ROOT_SPACE_PATH = '';

/** 文件根的显示名。 */
export const ROOT_SPACE_TEXT = '（文件根）';

/** 每条操作结果都带这句，说明数据只在内存里。 */
export const DEMO_NOTICE_SUFFIX = '（仅内存示例，未写入磁盘）';

/** 页面顶部的示例说明。 */
export const DEMO_NOTICE_TEXT =
  '当前的文件、标签与赋标结果只保存在浏览器内存里，刷新页面即丢失；没有写入磁盘、JSON 或 SQLite，也不代表真实项目数据。';
