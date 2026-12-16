/** 展示用的格式化：文件大小与 UTC 时间。 */

/** 换算进制。 */
const BYTES_PER_UNIT = 1024;

/** 大小单位，从字节到 GB。 */
const SIZE_UNITS = ['B', 'KB', 'MB', 'GB'] as const;

/** 小数位数。 */
const SIZE_DECIMALS = 1;

/** UTC 日期时间格式；时间统一按 UTC 展示，避免与本地时区混淆。 */
const UTC_DATE_TIME_FORMAT = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'UTC',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

/** 把字节数写成带单位的文案。 */
export function formatByteSize(bytes: number): string {
  let value = bytes;
  let unitIndex = 0;
  while (value >= BYTES_PER_UNIT && unitIndex < SIZE_UNITS.length - 1) {
    value /= BYTES_PER_UNIT;
    unitIndex += 1;
  }
  if (unitIndex === 0) {
    return `${bytes} ${SIZE_UNITS[0]}`;
  }
  return `${value.toFixed(SIZE_DECIMALS)} ${SIZE_UNITS[unitIndex]}`;
}

/** 把 UTC ISO 8601 时间写成 `年/月/日 时:分 UTC`；解析不了时原样返回。 */
export function formatUtcDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return `${UTC_DATE_TIME_FORMAT.format(date)} UTC`;
}
