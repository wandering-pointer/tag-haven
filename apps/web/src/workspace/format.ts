/** 展示用的格式化：文件大小与本地时间。 */

/** 换算进制。 */
const BYTES_PER_UNIT = 1024;

/** 大小单位，从字节到 GB。 */
const SIZE_UNITS = ['B', 'KB', 'MB', 'GB'] as const;

/** 小数位数。 */
const SIZE_DECIMALS = 1;

/** 补零到两位。 */
function padTwo(value: number): string {
  return String(value).padStart(2, '0');
}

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

/**
 * 把 UTC ISO 8601 时间写成本地时区的 `年/月/日 时:分`；解析不了时原样返回。
 * 存储与传输保持 UTC，只在展示时换算到用户本机时区。
 */
export function formatLocalDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  const year = date.getFullYear();
  const month = padTwo(date.getMonth() + 1);
  const day = padTwo(date.getDate());
  const hours = padTwo(date.getHours());
  const minutes = padTwo(date.getMinutes());
  return `${year}/${month}/${day} ${hours}:${minutes}`;
}
