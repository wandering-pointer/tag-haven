/** 限制后台缩略图并发，滚动离开视口的行在解码前即可取消。 */
const MAX_CONCURRENT = 3;
const waiting = new Set<() => void>();
let running = 0;

/** 取队首，完成或失败后将槽位交给下一项。 */
function pump(): void {
  while (running < MAX_CONCURRENT && waiting.size) {
    const start = waiting.values().next().value!;
    waiting.delete(start);
    running++;
    start();
  }
}

/** 返回取消函数：未开始的直接出队，已开始的忽略迟到响应。 */
export function enqueueThumbnail(load: () => Promise<string | null>, show: (url: string) => void): () => void {
  let cancelled = false;
  const start = async () => {
    try {
      const url = await load();
      if (url && !cancelled) show(url);
    } catch {
      // 系统缺少解码器或切换项目时沿用文件类型图标。
    } finally {
      running--;
      pump();
    }
  };
  waiting.add(start);
  pump();
  return () => {
    cancelled = true;
    waiting.delete(start);
  };
}
