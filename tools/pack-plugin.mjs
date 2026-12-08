#!/usr/bin/env node
/**
 * SnowLora 插件打包（Node 18+，零依赖，只用内置模块）。
 *
 * 用法：
 *   node tools/pack-plugin.mjs <插件目录> --repo <owner/name> [--tag <tag>]
 *                               [--author <name>] [--notes-file <path>] [--out <dir>]
 *
 * 做的事（产物与维护者的 PowerShell 打包脚本一致）：
 *   1. 读取插件目录根部的 snowlora-plugin.json，按 plugin-spec.md 第 3–5 节校验：
 *      id 规则与保留 id、version 正则、rules 非空且 script 是存在文件的相对路径、
 *      name ≤ 24 / description ≤ 80 / author ≤ 32（按 Unicode 码点计）；
 *   2. 打成 <id>-<version>.zip：文件直接在 zip 根部、条目名用 "/"、按路径排序、
 *      deflate(8)、不使用 zip64、不加密、时间戳固定 1980-01-01 00:00，
 *      因此同样的输入会产出字节完全一致的 zip；
 *   3. 写出 <id>-<version>.index-entry.json（schema 2 里的单个条目，字段顺序见约定第 3 节）；
 *   4. 用 validate-index.mjs 的 zip 解析器与条目校验函数对产物自检，不通过就报错；
 *   5. 打印 gh release create 命令和「把条目粘进索引仓库」的下一步。
 *
 * 排除项与维护者的 PowerShell 打包脚本一致（*.log、名为 out 的目录、*.bak、*.original.js、
 * snowlora-status*.json），另外排除版本库 / 依赖 / 系统垃圾：.git/、.github/、
 * node_modules/、.DS_Store、Thumbs.db。
 *
 * 大小限制与约定第 5 节一致：zip ≤ 20 MB、解压后 ≤ 60 MB、条目数 ≤ 2000，超出报错退出。
 *
 * 退出码：成功 0，参数错误 / 校验失败 / 自检失败 1。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import {
  ID_RE,
  MAX_AUTHOR,
  MAX_DESCRIPTION,
  MAX_ENTRIES,
  MAX_NAME,
  MAX_NOTES,
  MAX_UNCOMPRESSED_BYTES,
  MAX_ZIP_BYTES,
  REPO_RE,
  RESERVED_ID,
  VERSION_RE,
  codePointLength,
  inspectZipBuffer,
  parseZip,
  readZipEntry,
  validateIndex,
} from './validate-index.mjs';

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

const MANIFEST_NAME = 'snowlora-plugin.json';

/** 任意层级都整目录跳过的目录名（小写比较）。 */
const EXCLUDED_DIRS = new Set(['out', '.git', '.github', 'node_modules']);

/** 按文件名后缀排除（小写比较，和 PowerShell 的 -like 一样不区分大小写）。 */
const EXCLUDED_SUFFIXES = ['.log', '.bak', '.original.js'];

/** 精确匹配的文件名（小写）。 */
const EXCLUDED_EXACT = new Set(['.ds_store', 'thumbs.db']);

/** snowlora-status*.json：状态文件里带运行期信息，不该进发布包。 */
const STATUS_JSON_RE = /^snowlora-status.*\.json$/;

// 固定时间戳 1980-01-01 00:00，保证可重复构建。
const DOS_TIME = 0x0000;
const DOS_DATE = 0x0021; // (0 << 9) | (1 << 5) | 1

// 通用标志位 11：条目名是 UTF-8。
const FLAG_UTF8 = 0x0800;

const METHOD_DEFLATE = 8;

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const VERSION_NEEDED = 20;
const VERSION_MADE_BY = 20;

/** 自检时用的 schema 2 外壳（只为了跑 validateIndex，不落盘）。 */
const SHELL_SNOWLORA = {
  version: '0.3.0',
  url: 'https://github.com/SnowLuma/SnowLora/releases/latest',
};

// ---------------------------------------------------------------------------
// CRC32（zip 每个条目都要）
// ---------------------------------------------------------------------------

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------------------
// 文件收集与校验
// ---------------------------------------------------------------------------

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isExcludedFile(name) {
  const lower = name.toLowerCase();
  if (EXCLUDED_EXACT.has(lower)) return true;
  if (EXCLUDED_SUFFIXES.some((suffix) => lower.endsWith(suffix))) return true;
  return STATUS_JSON_RE.test(lower);
}

/**
 * 列出要打包的文件，按 zip 条目名排序。
 * @returns {Array<{ absolutePath: string, entryName: string }>}
 */
export function collectPluginFiles(pluginDir) {
  const files = [];

  const walk = (currentDir, relativeSegments) => {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const segments = [...relativeSegments, entry.name];
      if (entry.isDirectory()) {
        if (EXCLUDED_DIRS.has(entry.name.toLowerCase())) continue;
        walk(path.join(currentDir, entry.name), segments);
      } else if (entry.isFile()) {
        if (isExcludedFile(entry.name)) continue;
        files.push({
          absolutePath: path.join(currentDir, entry.name),
          entryName: segments.join('/'),
        });
      }
      // 符号链接等其它类型跳过：不跟着链接跑到插件目录外面。
    }
  };

  walk(pluginDir, []);
  files.sort((a, b) => (a.entryName < b.entryName ? -1 : a.entryName > b.entryName ? 1 : 0));
  return files;
}

function readManifest(pluginDir) {
  const manifestPath = path.join(pluginDir, MANIFEST_NAME);
  let text;
  try {
    text = fs.readFileSync(manifestPath, 'utf8');
  } catch (error) {
    throw new Error(`读取 ${manifestPath} 失败：${error.message}`);
  }
  try {
    const manifest = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (!isPlainObject(manifest)) throw new Error('根必须是 JSON 对象');
    return manifest;
  } catch (error) {
    throw new Error(`${manifestPath} 不是合法的 snowlora-plugin.json：${error.message}`);
  }
}

function assertCodePoints(value, max, label) {
  const count = codePointLength(value);
  if (count > max) {
    throw new Error(`${label} 长度 ${count} 超过上限 ${max}（按 Unicode 码点计）`);
  }
}

/**
 * 校验 rules[].script：相对路径、不许跑出插件目录、指向的文件必须存在。
 * @returns {string} 归一化后的相对路径（正斜杠）
 */
function validateRuleScript(pluginDir, script, index) {
  const label = `rules[${index}].script`;
  if (typeof script !== 'string' || script.trim() === '') {
    throw new Error(`${label} 必须是非空字符串（相对插件目录的路径，例如 main.js）`);
  }
  if (script.includes('\0')) throw new Error(`${label} 含 NUL 字符`);

  const normalized = script.replace(/\\/g, '/');
  if (normalized.startsWith('/')) throw new Error(`${label}「${script}」不得是绝对路径`);
  if (/^[A-Za-z]:/.test(normalized)) throw new Error(`${label}「${script}」不得含盘符`);
  if (normalized.split('/').includes('..')) throw new Error(`${label}「${script}」不得含 .. 段`);

  const resolved = path.resolve(pluginDir, normalized);
  const relative = path.relative(pluginDir, resolved);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`${label}「${script}」指向插件目录之外`);
  }

  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new Error(`${label}「${script}」指向的文件不存在：${resolved}`);
  }
  if (!stat.isFile()) throw new Error(`${label}「${script}」指向的不是文件：${resolved}`);
  return normalized;
}

/**
 * 校验清单并整理出索引条目需要的字段。
 * @returns {{
 *   id: string, version: string, name: string, description: string,
 *   author: string, minSnowLora: string, notes: string
 * }}
 */
export function validateManifest(manifest, options = {}) {
  const id = manifest.id;
  if (typeof id !== 'string' || id === '') throw new Error('清单缺少 id');
  if (!ID_RE.test(id)) {
    throw new Error(`id「${id}」不符合 ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`);
  }
  if (id.toLowerCase() === RESERVED_ID) {
    throw new Error(`id 不得是保留 id ${RESERVED_ID}（不区分大小写）`);
  }

  const version = manifest.version;
  if (typeof version !== 'string' || version === '') throw new Error('清单缺少 version');
  if (!VERSION_RE.test(version)) throw new Error(`version「${version}」不符合版本号正则`);

  const name = manifest.name;
  if (typeof name !== 'string' || name === '') throw new Error('清单缺少 name');
  if (codePointLength(name) < 1) throw new Error('name 不能为空');
  assertCodePoints(name, MAX_NAME, 'name');

  let description = '';
  if (manifest.description !== undefined && manifest.description !== null) {
    if (typeof manifest.description !== 'string') throw new Error('description 必须是字符串');
    description = manifest.description;
  }
  assertCodePoints(description, MAX_DESCRIPTION, 'description');

  let minSnowLora = '';
  if (manifest.minSnowLora !== undefined && manifest.minSnowLora !== null) {
    if (typeof manifest.minSnowLora !== 'string') throw new Error('minSnowLora 必须是字符串');
    minSnowLora = manifest.minSnowLora;
    if (minSnowLora !== '' && !VERSION_RE.test(minSnowLora)) {
      throw new Error(`minSnowLora「${minSnowLora}」不符合版本号正则`);
    }
  }

  // --author 优先；没给就用清单里的 author；两者都没有就报错。
  let author = '';
  if (options.author !== undefined && options.author !== null && String(options.author).trim() !== '') {
    author = String(options.author);
  } else if (typeof manifest.author === 'string') {
    author = manifest.author;
  }
  if (author.trim() === '') {
    throw new Error('清单里没有 author，请用 --author 指定（或在 snowlora-plugin.json 里补 author）');
  }
  assertCodePoints(author, MAX_AUTHOR, 'author');

  const notes = typeof options.notes === 'string' ? options.notes : '';
  assertCodePoints(notes, MAX_NOTES, 'notes');

  if (!Array.isArray(manifest.rules) || manifest.rules.length === 0) {
    throw new Error('rules 必须是非空数组（没有规则等于装了个不会被注入的目录）');
  }

  return { id, version, name, description, author, minSnowLora, notes };
}

// ---------------------------------------------------------------------------
// zip 写入（deflate，无 zip64，固定时间戳）
// ---------------------------------------------------------------------------

/**
 * 把文件打成 zip 缓冲区。条目名按传入顺序写入，调用方负责排序。
 * @param {Array<{ absolutePath: string, entryName: string }>} files
 * @returns {Buffer}
 */
export function buildZipBuffer(files) {
  if (files.length === 0) throw new Error('没有可打包的文件');
  if (files.length > MAX_ENTRIES) {
    throw new Error(`条目数 ${files.length} 超过上限 ${MAX_ENTRIES}`);
  }

  const records = [];
  let totalUncompressed = 0;

  for (const file of files) {
    const data = fs.readFileSync(file.absolutePath);
    const name = Buffer.from(file.entryName, 'utf8');
    if (name.length > 0xffff) throw new Error(`条目名过长：${file.entryName}`);
    const compressed = zlib.deflateRawSync(data);

    totalUncompressed += data.length;
    if (totalUncompressed > MAX_UNCOMPRESSED_BYTES) {
      throw new Error(`解压后总大小超过 60 MB（上限 ${MAX_UNCOMPRESSED_BYTES} 字节）`);
    }

    records.push({ name, data, compressed, crc: crc32(data), localOffset: 0 });
  }

  const chunks = [];
  let offset = 0;

  for (const record of records) {
    if (offset > 0xffffffff) throw new Error('zip 偏移超过 4 GB，需要 zip64，不支持');
    record.localOffset = offset;

    const header = Buffer.alloc(30);
    header.writeUInt32LE(SIG_LOCAL, 0);
    header.writeUInt16LE(VERSION_NEEDED, 4);
    header.writeUInt16LE(FLAG_UTF8, 6);
    header.writeUInt16LE(METHOD_DEFLATE, 8);
    header.writeUInt16LE(DOS_TIME, 10);
    header.writeUInt16LE(DOS_DATE, 12);
    header.writeUInt32LE(record.crc, 14);
    header.writeUInt32LE(record.compressed.length, 18);
    header.writeUInt32LE(record.data.length, 22);
    header.writeUInt16LE(record.name.length, 26);
    header.writeUInt16LE(0, 28);

    chunks.push(header, record.name, record.compressed);
    offset += header.length + record.name.length + record.compressed.length;
  }

  const centralStart = offset;
  const centralChunks = [];

  for (const record of records) {
    const header = Buffer.alloc(46);
    header.writeUInt32LE(SIG_CENTRAL, 0);
    header.writeUInt16LE(VERSION_MADE_BY, 4);
    header.writeUInt16LE(VERSION_NEEDED, 6);
    header.writeUInt16LE(FLAG_UTF8, 8);
    header.writeUInt16LE(METHOD_DEFLATE, 10);
    header.writeUInt16LE(DOS_TIME, 12);
    header.writeUInt16LE(DOS_DATE, 14);
    header.writeUInt32LE(record.crc, 16);
    header.writeUInt32LE(record.compressed.length, 20);
    header.writeUInt32LE(record.data.length, 24);
    header.writeUInt16LE(record.name.length, 28);
    header.writeUInt16LE(0, 30); // extra
    header.writeUInt16LE(0, 32); // comment
    header.writeUInt16LE(0, 34); // disk start
    header.writeUInt16LE(0, 36); // internal attrs
    header.writeUInt32LE(0, 38); // external attrs
    header.writeUInt32LE(record.localOffset, 42);

    centralChunks.push(header, record.name);
    offset += header.length + record.name.length;
  }

  const centralSize = offset - centralStart;
  if (offset > 0xffffffff) throw new Error('中央目录偏移超过 4 GB，需要 zip64，不支持');

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(SIG_EOCD, 0);
  eocd.writeUInt16LE(0, 4); // 本磁盘号
  eocd.writeUInt16LE(0, 6); // 中央目录所在磁盘号
  eocd.writeUInt16LE(records.length, 8);
  eocd.writeUInt16LE(records.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(centralStart, 16);
  eocd.writeUInt16LE(0, 20); // 注释长度

  return Buffer.concat([...chunks, ...centralChunks, eocd]);
}

// ---------------------------------------------------------------------------
// 自检（复用 validate-index.mjs）
// ---------------------------------------------------------------------------

function selfCheck(zipBuffer, expectedFiles, entry) {
  const zip = parseZip(zipBuffer);
  const info = inspectZipBuffer(zipBuffer, {
    expectId: entry.id,
    expectVersion: entry.version,
  });

  if (info.entryCount !== expectedFiles.length) {
    throw new Error(`条目数 ${info.entryCount} 与预期 ${expectedFiles.length} 不一致`);
  }

  const expectedNames = expectedFiles.map((file) => file.entryName).sort();
  const actualNames = zip.entries.map((item) => item.name).sort();
  if (expectedNames.length !== actualNames.length) {
    throw new Error('zip 条目名数量与预期不一致');
  }
  for (let i = 0; i < expectedNames.length; i += 1) {
    if (expectedNames[i] !== actualNames[i]) {
      throw new Error(`zip 条目名 ${actualNames[i]} 与预期 ${expectedNames[i]} 不一致`);
    }
  }

  for (const file of expectedFiles) {
    const expected = fs.readFileSync(file.absolutePath);
    const actual = readZipEntry(zipBuffer, zip, file.entryName);
    if (!actual || !actual.equals(expected)) {
      throw new Error(`zip 条目 ${file.entryName} 的内容与源文件不一致`);
    }
  }

  // 把条目放进一个最小的 schema 2 外壳，交给索引校验函数检查字段、长度、url、sha256。
  const shell = {
    schema: 2,
    updatedAt: new Date().toISOString(),
    snowlora: { ...SHELL_SNOWLORA },
    plugins: [entry],
  };
  const { globalErrors, entries } = validateIndex(shell);
  if (globalErrors.length > 0) {
    throw new Error(`索引条目自检失败：${globalErrors.join('；')}`);
  }
  if (entries.length !== 1) throw new Error('索引条目自检失败：没有拿到条目');
  if (entries[0].errors.length > 0) {
    throw new Error(`索引条目自检失败：${entries[0].errors.join('；')}`);
  }
}

// ---------------------------------------------------------------------------
// 打包
// ---------------------------------------------------------------------------

function safeUnlink(file) {
  try {
    fs.unlinkSync(file);
  } catch {
    /* 文件可能还没写出来 */
  }
}

/**
 * 打包一个插件。
 * @param {{
 *   pluginDir: string, repo: string, tag?: string, author?: string,
 *   notesFile?: string, outDir?: string
 * }} options
 */
export function packPlugin(options) {
  if (!options || typeof options.pluginDir !== 'string' || options.pluginDir === '') {
    throw new Error('缺少插件目录');
  }

  const pluginDir = path.resolve(options.pluginDir);
  let stat;
  try {
    stat = fs.statSync(pluginDir);
  } catch {
    throw new Error(`插件目录不存在：${pluginDir}`);
  }
  if (!stat.isDirectory()) throw new Error(`不是目录：${pluginDir}`);

  const repo = typeof options.repo === 'string' ? options.repo : '';
  if (repo.trim() === '') {
    throw new Error('缺少 --repo：需要开发者仓库 owner/name，例如 --repo LilycleHeart/qq-enhance-snowlora');
  }
  if (!REPO_RE.test(repo)) {
    throw new Error(`--repo「${repo}」不是 owner/name 格式（两段各允许字母、数字、. _ -）`);
  }

  const manifest = readManifest(pluginDir);

  let notes = '';
  if (typeof options.notesFile === 'string' && options.notesFile.trim() !== '') {
    const notesPath = path.resolve(options.notesFile);
    try {
      notes = fs.readFileSync(notesPath, 'utf8').replace(/^\uFEFF/, '');
    } catch (error) {
      throw new Error(`读取 --notes-file ${notesPath} 失败：${error.message}`);
    }
  }

  const fields = validateManifest(manifest, { author: options.author, notes });

  // rules[].script 要指向真实存在的文件，否则装上也注入不了。
  for (let i = 0; i < manifest.rules.length; i += 1) {
    const rule = manifest.rules[i];
    if (!isPlainObject(rule)) throw new Error(`rules[${i}] 必须是对象`);
    validateRuleScript(pluginDir, rule.script, i);
  }

  const { id, version, name, description, author, minSnowLora } = fields;

  let tag;
  if (options.tag !== undefined && options.tag !== null && String(options.tag).trim() !== '') {
    tag = String(options.tag);
  } else {
    tag = `v${version}`;
  }
  if (/[\s\\/]/.test(tag)) throw new Error(`--tag「${tag}」不能包含空白或斜杠（它要出现在 URL 路径里）`);

  const fileName = `${id}-${version}.zip`; // 版本里的 "+" 原样保留在文件名里
  const entryName = `${id}-${version}.index-entry.json`;

  const files = collectPluginFiles(pluginDir);
  if (files.length === 0) throw new Error(`${id}：没有可打包的文件`);
  if (!files.some((file) => file.entryName === MANIFEST_NAME)) {
    throw new Error(`${id}：zip 根部缺少 ${MANIFEST_NAME}`);
  }

  const zipBuffer = buildZipBuffer(files);
  if (zipBuffer.length > MAX_ZIP_BYTES) {
    throw new Error(`zip 大小 ${zipBuffer.length} 字节超过 20 MB（上限 ${MAX_ZIP_BYTES} 字节）`);
  }

  const outDir = path.resolve(options.outDir ?? 'dist');
  fs.mkdirSync(outDir, { recursive: true });
  const zipPath = path.join(outDir, fileName);
  const entryPath = path.join(outDir, entryName);

  fs.writeFileSync(zipPath, zipBuffer);

  // 自检读回磁盘上的文件，确保写出来的就是解析器看到的那一份。
  const written = fs.readFileSync(zipPath);
  const sha256 = crypto.createHash('sha256').update(written).digest('hex');

  // 字段顺序与约定第 3 节一致；minSnowLora 为空时不写（和维护者脚本相同）。
  const entry = { id, name, author, repo, description, version };
  if (minSnowLora !== '') entry.minSnowLora = minSnowLora;
  entry.url = `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(fileName)}`;
  entry.sha256 = sha256;
  entry.size = written.length;
  entry.notes = fields.notes;

  try {
    selfCheck(written, files, entry);
  } catch (error) {
    safeUnlink(zipPath);
    safeUnlink(entryPath);
    throw new Error(`自检失败：${error.message}`);
  }

  fs.writeFileSync(entryPath, `${JSON.stringify(entry, null, 2)}\n`);

  return {
    id,
    version,
    tag,
    repo,
    zipPath,
    entryPath,
    entry,
    sha256,
    size: written.length,
    fileCount: files.length,
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function printUsage() {
  console.log(`用法：
  node tools/pack-plugin.mjs <插件目录> --repo <owner/name> [--tag <tag>]
                              [--author <name>] [--notes-file <path>] [--out <dir>]

参数：
  <插件目录>           含 snowlora-plugin.json 的插件目录
  --repo <owner/name>  必填。开发者仓库，索引条目的 repo 字段和 url 前缀都用它
  --tag <tag>          release tag，默认 v<version>
  --author <name>      作者名；省略时用清单里的 author，两者都没有就报错
  --notes-file <path>  更新说明文件，内容写进索引条目的 notes
  --out <dir>          产物目录，默认 ./dist
  -h, --help           显示本帮助

产物：<id>-<version>.zip 与 <id>-<version>.index-entry.json。
打出 zip 后会用 tools/validate-index.mjs 的解析器和校验函数自检，失败时退出码为 1。`);
}

function parseArgs(argv) {
  const args = { pluginDir: '', repo: '', tag: '', author: '', notesFile: '', outDir: 'dist', help: false };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      args.help = true;
    } else if (arg === '--repo' || arg === '--tag' || arg === '--author' || arg === '--notes-file' || arg === '--out') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`${arg} 需要一个值`);
      }
      i += 1;
      if (arg === '--repo') args.repo = value;
      else if (arg === '--tag') args.tag = value;
      else if (arg === '--author') args.author = value;
      else if (arg === '--notes-file') args.notesFile = value;
      else args.outDir = value;
    } else if (arg.startsWith('--')) {
      throw new Error(`未知参数：${arg}`);
    } else if (args.pluginDir === '') {
      args.pluginDir = arg;
    } else {
      throw new Error(`多余的参数：${arg}`);
    }
  }

  return args;
}

function printNextSteps(result, notesFile) {
  const notesArg = notesFile ? notesFile : '<说明>';
  console.log('');
  console.log('下一步 1（在你的仓库创建 release，tag、文件名必须和下面的 url 完全对应）：');
  console.log(
    `  gh release create "${result.tag}" --repo ${result.repo} --title "${result.tag}" ` +
      `--latest=false --notes-file ${notesArg} "${result.zipPath}"`,
  );
  console.log('');
  console.log(
    '  为什么加 --latest=false：同一个仓库可能还有面向其他平台（例如 LiteLoader）的 release，' +
      '不要让 SnowLora 版抢走 latest。',
  );
  console.log('');
  console.log('下一步 2：');
  console.log(
    `  把 ${result.entryPath} 的内容粘进 LilycleHeart/snowlora-plugins 的 plugins.json 并提 PR。`,
  );
}

function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    console.error(`✗ 参数: ${error.message}`);
    printUsage();
    return 1;
  }

  if (args.help) {
    printUsage();
    return 0;
  }

  let result;
  try {
    result = packPlugin(args);
  } catch (error) {
    console.error(`✗ ${error.message}`);
    return 1;
  }

  console.log(`✓ ${result.id} ${result.version}`);
  console.log(`  zip:         ${result.zipPath}`);
  console.log(`  ${result.fileCount} 个文件，${result.size} 字节，sha256 ${result.sha256}`);
  console.log(`  index-entry: ${result.entryPath}`);
  printNextSteps(result, args.notesFile);
  return 0;
}

const isMain = (() => {
  const script = process.argv[1];
  if (!script) return false;
  try {
    return path.resolve(script).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();
  } catch {
    return false;
  }
})();

if (isMain) {
  process.exitCode = main(process.argv.slice(2));
}
