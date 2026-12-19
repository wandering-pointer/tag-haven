#!/usr/bin/env node
/**
 * 文档结构校验。
 *
 * 校验项：
 * 1. docs/ 只保留一个总索引 docs/索引.md。
 * 2. 每篇正文都被总索引直接收录。
 * 3. 所有相对链接都指向真实存在的文件（围栏代码块里的示例链接除外）。
 * 4. 从 docs/索引.md 出发能到达全部文档，不存在孤儿文档。
 * 5. AGENTS.md 只通过 docs/索引.md 进入文档。
 * 6. 正文 H1 与文件名一致；索引 H1 以「索引」结尾。
 * 7. 每篇文档都有以「> 」开头的一行摘要。
 * 8. docs/ 下不出现 README.md。
 * 9. docs/ 下每个文件都已纳入 Git 跟踪。
 * 10. 正文不超过 300 行、索引不超过 150 行、AGENTS.md 不超过 80 行。
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const DOCS = join(ROOT, 'docs');
const INDEX_NAME = '索引.md';
const AGENTS = join(ROOT, 'AGENTS.md');

/** 各类文件的行数上限。 */
const MAX_LINES = {
  body: 300,
  index: 150,
  agents: 80,
};

const problems = [];

function fail(file, message) {
  problems.push({ file, message });
}

function toPosix(path) {
  return path.split(sep).join('/');
}

function display(absolute) {
  return toPosix(relative(ROOT, absolute));
}

function walk(directory, result = []) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const absolute = join(directory, entry.name);
    if (entry.isDirectory()) {
      walk(absolute, result);
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      result.push(absolute);
    }
  }
  return result;
}

function readMarkdown(absolute) {
  return readFileSync(absolute, 'utf8');
}

/** 去掉围栏代码块，避免示例里的链接被当成真实链接。 */
function stripCodeFences(content) {
  return content.replace(/^```[\s\S]*?^```/gm, '');
}

/** 统计行数，末尾换行不算一行。 */
function countLines(content) {
  const lines = content.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines.length;
}

/** 提取 markdown 中的相对链接目标（已解析为绝对路径）。 */
function extractLinks(absolute, content) {
  const links = [];
  const pattern = /\[[^\]]*\]\(([^()\s]+)(?:\s+"[^"]*")?\)/g;
  let match;

  while ((match = pattern.exec(content)) !== null) {
    const raw = match[1].trim().replace(/^<|>$/g, '');
    if (
      raw.startsWith('http://') ||
      raw.startsWith('https://') ||
      raw.startsWith('mailto:') ||
      raw.startsWith('#')
    ) {
      continue;
    }

    const target = raw.split('#')[0].split('?')[0];
    if (!target) {
      continue;
    }

    let decoded = target;
    try {
      decoded = decodeURIComponent(target);
    } catch {
      // 保留原样；下面仍会检查文件是否存在。
    }

    links.push({
      raw,
      absolute: decoded.startsWith('/')
        ? join(ROOT, decoded.slice(1))
        : resolve(dirname(absolute), decoded),
    });
  }

  return links;
}

function firstHeadingLine(content) {
  return content.split(/\r?\n/).find((line) => line.trim().startsWith('# '));
}

function hasSummary(content) {
  const lines = content.split(/\r?\n/);
  const headingIndex = lines.findIndex((line) => line.trim().startsWith('# '));
  if (headingIndex === -1) {
    return false;
  }

  return lines
    .slice(headingIndex + 1, headingIndex + 12)
    .some((line) => line.trim().startsWith('> ') || line.trim() === '>');
}

if (!existsSync(DOCS)) {
  console.error('未找到 docs 目录。');
  process.exit(1);
}

const documents = walk(DOCS);

const rootIndex = join(DOCS, INDEX_NAME);
for (const absolute of documents) {
  if (absolute !== rootIndex && absolute.split(sep).pop() === INDEX_NAME) {
    fail(display(absolute), '单索引结构下只能保留 docs/索引.md');
  }
}

// 规则 8：docs 下不允许出现 README。
for (const absolute of documents) {
  if (/^readme\.md$/i.test(absolute.split(sep).pop())) {
    fail(display(absolute), 'docs 下不得使用 README.md，索引用 索引.md');
  }
}

const linksByFile = new Map();
for (const absolute of documents) {
  linksByFile.set(absolute, extractLinks(absolute, stripCodeFences(readMarkdown(absolute))));
}

// 规则 3：相对链接必须可解析到真实文件。
for (const [absolute, links] of linksByFile) {
  for (const link of links) {
    if (!existsSync(link.absolute)) {
      fail(display(absolute), `链接目标不存在：${link.raw}`);
    }
  }
}

// 规则 2：正文必须被 docs/索引.md 直接收录。
for (const absolute of documents) {
  const name = absolute.split(sep).pop();
  if (name === INDEX_NAME) {
    continue;
  }

  if (!existsSync(rootIndex)) {
    fail(display(absolute), '缺少总索引 docs/索引.md');
    continue;
  }

  const linked = linksByFile.get(rootIndex).some((link) => link.absolute === absolute);
  if (!linked) {
    fail(display(absolute), '未被总索引直接收录：docs/索引.md');
  }
}

// 规则 6、7、10：标题、摘要与行数。
for (const absolute of documents) {
  const name = absolute.split(sep).pop();
  const content = readMarkdown(absolute);
  const heading = firstHeadingLine(content);
  const expectedTitle = name === INDEX_NAME ? null : name.replace(/\.md$/, '');

  if (!heading) {
    fail(display(absolute), '缺少一级标题');
  } else {
    const title = heading.trim().replace(/^#\s+/, '').trim();
    if (expectedTitle === null) {
      if (!title.endsWith('索引')) {
        fail(display(absolute), `索引的一级标题必须以「索引」结尾，当前为「${title}」`);
      }
    } else if (title !== expectedTitle) {
      fail(
        display(absolute),
        `一级标题必须与文件名一致：期望「${expectedTitle}」，当前为「${title}」`,
      );
    }
  }

  if (!hasSummary(content)) {
    fail(display(absolute), '缺少以「> 」开头的摘要行');
  }

  const limit = name === INDEX_NAME ? MAX_LINES.index : MAX_LINES.body;
  const lines = countLines(content);
  if (lines > limit) {
    fail(display(absolute), `共 ${lines} 行，超过上限 ${limit} 行`);
  }
}

// 规则 4：总索引必须存在（正文直链检查已覆盖收录关系）。
if (!existsSync(rootIndex)) {
  fail(display(DOCS), `缺少总索引 ${INDEX_NAME}`);
}

// 规则 5、10：AGENTS.md 只能通过总索引入口进入文档，且不超过行数上限。
if (!existsSync(AGENTS)) {
  fail('AGENTS.md', '缺少 AGENTS.md');
} else {
  const agentsContent = readMarkdown(AGENTS);
  const agentsLinks = extractLinks(AGENTS, agentsContent).filter(
    (link) => link.absolute === DOCS || link.absolute.startsWith(DOCS + sep),
  );

  if (agentsLinks.length === 0) {
    fail('AGENTS.md', `缺少指向 ${display(join(DOCS, INDEX_NAME))} 的文档入口`);
  }

  for (const link of agentsLinks) {
    if (link.absolute !== join(DOCS, INDEX_NAME)) {
      fail('AGENTS.md', `文档入口只能是 ${display(join(DOCS, INDEX_NAME))}，当前另有：${link.raw}`);
    }
  }

  const agentsLines = countLines(agentsContent);
  if (agentsLines > MAX_LINES.agents) {
    fail('AGENTS.md', `共 ${agentsLines} 行，超过上限 ${MAX_LINES.agents} 行`);
  }
}

// 规则 9：docs 下每个文件都必须纳入 Git 跟踪。
function readTrackedPaths() {
  try {
    const output = execFileSync('git', ['ls-files', '-z', '--', 'docs'], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return new Set(
      output
        .split('\0')
        .filter(Boolean)
        .map((item) => resolve(ROOT, item)),
    );
  } catch {
    return null;
  }
}

const trackedPaths = readTrackedPaths();
if (trackedPaths === null) {
  console.warn('跳过 Git 跟踪检查：当前环境无法执行 git。');
} else {
  for (const absolute of documents) {
    if (!trackedPaths.has(absolute)) {
      fail(display(absolute), '未纳入 Git 跟踪，请执行：git add "' + display(absolute) + '"');
    }
  }
}

if (problems.length > 0) {
  console.error(`文档校验未通过，共 ${problems.length} 处问题：\n`);
  for (const problem of problems) {
    console.error(`  ${problem.file}\n    ${problem.message}`);
  }
  process.exit(1);
}

const count = (name) => documents.filter((item) => item.endsWith(name)).length;
console.log(
  `文档校验通过：${documents.length} 篇文档（索引 ${count(INDEX_NAME)} 篇），` +
    '索引链、链接、标题与长度均正常。',
);
