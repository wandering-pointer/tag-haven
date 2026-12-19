/** 校验仓库语言包，仅同步到指定工作区的构建目录。 */
import { copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 与桌面启动时的语言包读取上限保持一致。 */
const MAX_PACK_BYTES = 512 * 1024;
const MAX_EXTERNAL_BYTES = 8 * 1024 * 1024;
const ROOT = fileURLToPath(new URL('../', import.meta.url));

/** 允许译者调整参数顺序，但不能省略或增加参数。 */
function parameters(text) {
  return (text.match(/\{\w+\}/g) ?? []).sort().join('');
}

/** 只接受标准名称的 JSON，不分发其他文件或目录链接。 */
export function copyLanguages(root, target) {
  if (!['desktop', 'web'].includes(target)) throw new Error('未知语言包构建目标');
  const source = path.join(root, 'languages');
  const output = path.join(root, 'apps', target, 'dist', 'languages');
  if (!lstatSync(source).isDirectory()) throw new Error('语言包目录无效');
  const files = readdirSync(source).filter(file => file.endsWith('.json'));
  const packs = new Map();
  let remaining = MAX_EXTERNAL_BYTES;
  for (const file of files) {
    const full = path.join(source, file);
    const stat = lstatSync(full);
    if (!stat.isFile() || stat.size > MAX_PACK_BYTES) throw new Error(`语言包文件无效：${file}`);
    const pack = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(full)));
    const { locale, name, description, messages } = pack;
    if (typeof locale !== 'string' || locale.length > 35 || !/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(locale) ||
        new Intl.Locale(locale).baseName !== locale || file !== `${locale}.json` ||
        typeof name !== 'string' || !name.trim() || name.trim().length > 64 || /[\u0000-\u001f]/.test(name.trim()) ||
        (description !== undefined && typeof description !== 'string') ||
        !messages || typeof messages !== 'object' || Array.isArray(messages) || !Object.keys(messages).length) {
      throw new Error(`语言包名称或内容无效：${file}`);
    }
    remaining -= stat.size;
    packs.set(locale, messages);
  }
  if (remaining < 0) throw new Error('附加语言包合计超过 8 MiB');
  const english = packs.get('en-US') ?? packs.values().next().value;
  for (const [locale, messages] of packs) {
    for (const key of Object.keys(messages)) {
      const text = messages[key];
      if (!/^[a-zA-Z][\w-]*(?:\.[\w-]+)+$/.test(key) || typeof text !== 'string' ||
          !text.trim() || (Object.hasOwn(english, key) && parameters(text) !== parameters(english[key]))) {
        throw new Error(`语言包 ${locale} 的键、译文或占位符无效：${key}`);
      }
    }
  }
  mkdirSync(output, { recursive: true });
  if (!lstatSync(output).isDirectory()) throw new Error('语言包产物目录无效');
  // tsc 不清理旧资源；仅移除已从源目录撤下的生成副本。
  for (const file of readdirSync(output)) {
    const full = path.resolve(output, file);
    if (path.dirname(full) !== output || !file.endsWith('.json')) continue;
    if (!lstatSync(full).isFile()) throw new Error(`异常的语言包产物：${file}`);
    if (!files.includes(file)) unlinkSync(full);
  }
  for (const file of files) copyFileSync(path.join(source, file), path.join(output, file));
  if (target === 'web') writeFileSync(path.join(output, '..', 'language-files.json'), JSON.stringify(files));
  return files;
}

if (path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log('已复制语言包：', copyLanguages(ROOT, process.argv[2]).join('、'));
}
