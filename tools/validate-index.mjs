#!/usr/bin/env node
/**
 * SnowLora 插件索引校验（Node 18+，零依赖，只用内置模块）。
 *
 * 用法：
 *   node tools/validate-index.mjs [plugins.json] [--download] [--only <id,...>]
 *   node tools/validate-index.mjs --local-zip <path>
 *
 * 默认只做静态检查，规则见 snowlora-installer/docs/plugin-update-contract.md 第 3 节：
 *   schema、updatedAt、snowlora、id（正则 / 保留 id / 全小写 / 不重复）、
 *   name/author/description/notes 的码点长度、repo 格式、url 格式与仓库一致性、
 *   sha256、size 上限、version/minSnowLora 版本正则。
 *
 * --download  下载每个条目（或 --only 指定的条目）的 zip 并校验：
 *             跳转白名单（第一跳 github.com，之后只允许
 *             objects.githubusercontent.com / release-assets.githubusercontent.com）、
 *             大小 / sha256 与索引一致、zip 结构与路径安全、根部的
 *             snowlora-plugin.json 与索引条目一致。
 *
 * --only      只检查指定 id（逗号分隔，不区分大小写）。静态错误和下载校验都只针对这些条目。
 *
 * --local-zip 只检查一个本地 zip（调试打包脚本用，不访问网络）。
 *
 * 输出：每条一行，通过写 "✓ id version"，失败写 "✗ id: 原因"；最后汇总，有失败时退出码为 1。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------
// 常量与正则（与 docs/index.schema.json、plugin-spec.md 保持一致）
// ---------------------------------------------------------------------------

export const MAX_ZIP_BYTES = 20 * 1024 * 1024; // 20 MB
export const MAX_UNCOMPRESSED_BYTES = 60 * 1024 * 1024; // 60 MB
export const MAX_ENTRIES = 2000;
export const MAX_INDEX_BYTES = 1024 * 1024; // plugins.json 整体 1 MB

export const MAX_NAME = 24;
export const MAX_AUTHOR = 32;
export const MAX_DESCRIPTION = 80;
export const MAX_NOTES = 2000;

export const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const REPO_RE = /^([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})$/;
export const VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+snowlora\.(\d+))?$/;
export const SHA256_RE = /^[0-9a-f]{64}$/;
export const UPDATED_AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
export const URL_RE = /^https:\/\/github\.com\/([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})\/releases\/download\/([^/]+)\/([^/]+\.zip)$/;
export const SNOWLORA_URL_RE = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/releases\/(?:latest|tag\/[^/]+)$/;

export const RESERVED_ID = 'snowlora-settings';

const INDEX_FIELDS = new Set(['schema', 'updatedAt', 'snowlora', 'plugins']);
const SNOWLORA_FIELDS = new Set(['version', 'url']);
const ENTRY_FIELDS = new Set([
  'id',
  'name',
  'author',
  'repo',
  'description',
  'version',
  'minSnowLora',
  'url',
  'sha256',
  'size',
  'notes',
]);

const DOWNLOAD_HOST = 'github.com';
const REDIRECT_HOSTS = new Set(['objects.githubusercontent.com', 'release-assets.githubusercontent.com']);
const MAX_REDIRECTS = 5;

// zip 结构签名
const SIG_EOCD = 0x06054b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

/** 按 Unicode 码点计长度（"😀".length 是 2，码点是 1）。 */
export function codePointLength(value) {
  return Array.from(String(value)).length;
}

function unique(list) {
  return [...new Set(list)];
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function describe(value) {
  if (typeof value === 'string') return JSON.stringify(value);
  if (value === undefined) return 'undefined';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

// ---------------------------------------------------------------------------
// 索引静态校验
// ---------------------------------------------------------------------------

/**
 * 校验一份已解析的索引对象。
 * @returns {{ globalErrors: string[], entries: Array<{id:any,version:any,entry:any,errors:string[]}> }}
 */
export function validateIndex(index, options = {}) {
  const globalErrors = [];

  if (!isPlainObject(index)) {
    return { globalErrors: ['索引根必须是 JSON 对象'], entries: [] };
  }

  for (const key of Object.keys(index)) {
    if (!INDEX_FIELDS.has(key)) globalErrors.push(`未知字段 ${key}（schema 2 不允许）`);
  }

  if (index.schema !== 2) {
    globalErrors.push(`schema 必须是 2，实际为 ${describe(index.schema)}`);
  }

  if (typeof index.updatedAt !== 'string' || !UPDATED_AT_RE.test(index.updatedAt)) {
    globalErrors.push('updatedAt 必须是 UTC 时间字符串，格式 yyyy-MM-ddTHH:mm:ssZ（可带小数秒）');
  }

  if (!isPlainObject(index.snowlora)) {
    globalErrors.push('缺少 snowlora 对象');
  } else {
    for (const key of Object.keys(index.snowlora)) {
      if (!SNOWLORA_FIELDS.has(key)) globalErrors.push(`snowlora 里的未知字段 ${key}（schema 2 不允许）`);
    }
    if (typeof index.snowlora.version !== 'string' || !VERSION_RE.test(index.snowlora.version)) {
      globalErrors.push('snowlora.version 必须是合法版本号（见 plugin-spec.md 第 5 节正则）');
    }
    if (typeof index.snowlora.url !== 'string' || !SNOWLORA_URL_RE.test(index.snowlora.url)) {
      globalErrors.push('snowlora.url 必须是 GitHub release 地址（.../releases/latest 或 .../releases/tag/<tag>）');
    }
  }

  if (!Array.isArray(index.plugins)) {
    globalErrors.push('plugins 必须是数组');
    return { globalErrors, entries: [] };
  }

  const all = index.plugins.map((entry) => validateEntry(entry));

  // id 不区分大小写，索引内不得重复；重复时整份索引无效，所以每条重复项都标错。
  const byId = new Map();
  for (const result of all) {
    if (typeof result.id !== 'string' || result.id === '') continue;
    const key = result.id.toLowerCase();
    if (!byId.has(key)) byId.set(key, []);
    byId.get(key).push(result);
  }
  for (const [, group] of byId) {
    if (group.length < 2) continue;
    for (const result of group) {
      result.errors.push(`id 在索引内重复（${group.length} 条，id 不区分大小写）`);
    }
  }

  let selected = all;
  if (Array.isArray(options.only) && options.only.length > 0) {
    const wanted = new Set(options.only.map((id) => String(id).toLowerCase()));
    const available = new Set(all.map((result) => (typeof result.id === 'string' ? result.id.toLowerCase() : '')));
    for (const id of wanted) {
      if (!available.has(id)) globalErrors.push(`--only 指定的 id 不在索引里：${id}`);
    }
    selected = all.filter((result) => typeof result.id === 'string' && wanted.has(result.id.toLowerCase()));
  }

  return { globalErrors, entries: selected };
}

function validateEntry(entry) {
  const result = {
    id: isPlainObject(entry) ? entry.id : undefined,
    version: isPlainObject(entry) ? entry.version : undefined,
    entry,
    errors: [],
  };
  const errors = result.errors;

  if (!isPlainObject(entry)) {
    errors.push('条目必须是 JSON 对象');
    return result;
  }

  for (const key of Object.keys(entry)) {
    if (!ENTRY_FIELDS.has(key)) errors.push(`未知字段 ${key}（schema 2 不允许）`);
  }

  // id
  if (typeof entry.id !== 'string' || entry.id === '') {
    errors.push('缺少 id（必须是非空字符串）');
  } else {
    if (!ID_RE.test(entry.id)) {
      errors.push(`id「${entry.id}」不符合 ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`);
    }
    if (entry.id.toLowerCase() === RESERVED_ID) {
      errors.push(`id 不得是保留 id ${RESERVED_ID}（不区分大小写）`);
    }
    if (entry.id !== entry.id.toLowerCase()) {
      errors.push('id 必须全小写');
    }
  }

  // name
  if (entry.name === undefined) {
    errors.push('缺少 name');
  } else if (typeof entry.name !== 'string') {
    errors.push('name 必须是字符串');
  } else {
    const length = codePointLength(entry.name);
    if (length < 1 || length > MAX_NAME) {
      errors.push(`name 长度 ${length} 不在 1–${MAX_NAME}（按 Unicode 码点计）`);
    }
  }

  // author（必填：设置页会把缺作者的条目跳过，用户装第三方插件前要看到是谁写的）
  if (entry.author === undefined) {
    errors.push('缺少 author');
  } else {
    if (typeof entry.author !== 'string') {
      errors.push('author 必须是字符串');
    } else {
      const length = codePointLength(entry.author);
      if (length < 1 || length > MAX_AUTHOR) {
        errors.push(`author 长度 ${length} 不在 1–${MAX_AUTHOR}（按 Unicode 码点计）`);
      }
    }
  }

  // repo
  if (typeof entry.repo !== 'string' || entry.repo === '') {
    errors.push('缺少 repo');
  } else if (!REPO_RE.test(entry.repo)) {
    errors.push(`repo「${entry.repo}」必须是 owner/name，两段各匹配 ^[A-Za-z0-9_.-]{1,100}$`);
  }

  // description（可选，可为空串）
  if (entry.description !== undefined) {
    if (typeof entry.description !== 'string') {
      errors.push('description 必须是字符串');
    } else {
      const length = codePointLength(entry.description);
      if (length > MAX_DESCRIPTION) {
        errors.push(`description 长度 ${length} 超过 ${MAX_DESCRIPTION}（按 Unicode 码点计）`);
      }
    }
  }

  // version
  if (typeof entry.version !== 'string' || entry.version === '') {
    errors.push('缺少 version');
  } else if (!VERSION_RE.test(entry.version)) {
    errors.push(`version「${entry.version}」不符合版本号规则`);
  }

  // minSnowLora（可选）
  if (entry.minSnowLora !== undefined) {
    if (typeof entry.minSnowLora !== 'string' || !VERSION_RE.test(entry.minSnowLora)) {
      errors.push(`minSnowLora「${entry.minSnowLora}」不符合版本号规则`);
    }
  }

  // url
  validateUrl(entry, errors);

  // sha256
  if (typeof entry.sha256 !== 'string' || entry.sha256 === '') {
    errors.push('缺少 sha256');
  } else if (!SHA256_RE.test(entry.sha256)) {
    errors.push('sha256 必须是 64 位小写十六进制');
  }

  // size
  if (entry.size === undefined) {
    errors.push('缺少 size');
  } else if (!Number.isSafeInteger(entry.size) || entry.size <= 0) {
    errors.push('size 必须是正整数');
  } else if (entry.size > MAX_ZIP_BYTES) {
    errors.push(`size ${entry.size} 超过 20 MB（${MAX_ZIP_BYTES} 字节）`);
  }

  // notes（可选）
  if (entry.notes !== undefined) {
    if (typeof entry.notes !== 'string') {
      errors.push('notes 必须是字符串');
    } else {
      const length = codePointLength(entry.notes);
      if (length > MAX_NOTES) {
        errors.push(`notes 长度 ${length} 超过 ${MAX_NOTES}（按 Unicode 码点计）`);
      }
    }
  }

  return result;
}

function validateUrl(entry, errors) {
  if (typeof entry.url !== 'string' || entry.url === '') {
    errors.push('缺少 url');
    return;
  }

  let parsed;
  try {
    parsed = new URL(entry.url);
  } catch {
    errors.push(`url 无法解析：${entry.url}`);
    return;
  }

  if (parsed.protocol !== 'https:') errors.push('url 必须使用 https');
  if (parsed.search !== '') errors.push('url 不得带 query');
  if (parsed.hash !== '') errors.push('url 不得带 hash');
  if (parsed.username !== '' || parsed.password !== '') errors.push('url 不得带凭据');
  if (parsed.port !== '') errors.push('url 不得带端口');

  const match = URL_RE.exec(entry.url);
  if (!match) {
    errors.push('url 必须形如 https://github.com/<owner>/<repo>/releases/download/<tag>/<文件名>.zip');
    return;
  }

  const repoMatch = typeof entry.repo === 'string' ? REPO_RE.exec(entry.repo) : null;
  if (repoMatch) {
    const sameOwner = match[1].toLowerCase() === repoMatch[1].toLowerCase();
    const sameRepo = match[2].toLowerCase() === repoMatch[2].toLowerCase();
    if (!sameOwner || !sameRepo) {
      errors.push(`url 里的仓库 ${match[1]}/${match[2]} 与 repo 字段 ${entry.repo} 不一致（不区分大小写）`);
    }
  }
}

// ---------------------------------------------------------------------------
// zip 中央目录解析（只读、防御性）
// ---------------------------------------------------------------------------

function findEocd(buf) {
  const min = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= min; i -= 1) {
    if (buf.readUInt32LE(i) !== SIG_EOCD) continue;
    const commentLength = buf.readUInt16LE(i + 20);
    if (i + 22 + commentLength === buf.length) return i;
  }
  throw new Error('找不到 zip 中央目录结束记录（EOCD），不是完整 zip');
}

function rejectZip64Extra(extra, name) {
  let p = 0;
  while (p + 4 <= extra.length) {
    const id = extra.readUInt16LE(p);
    const size = extra.readUInt16LE(p + 2);
    if (id === 0x0001) throw new Error(`条目 ${name} 使用了 zip64 扩展，不支持`);
    p += 4 + size;
  }
}

function checkEntryName(name) {
  if (name.length === 0) throw new Error('zip 里存在空条目名');
  if (name.includes('\0')) throw new Error(`条目 ${JSON.stringify(name)} 含 NUL 字符`);
  if (/^[\\/]/.test(name)) throw new Error(`条目 ${name} 是绝对路径`);
  if (/^[A-Za-z]:/.test(name)) throw new Error(`条目 ${name} 含盘符`);
  const segments = name.split(/[\\/]/);
  if (segments.includes('..')) throw new Error(`条目 ${name} 含 .. 段`);
}

/**
 * 解析 zip 中央目录，做结构、加密、压缩方式和路径安全检查。
 * @returns {{ entries: Array<object>, totalUncompressed: number }}
 */
export function parseZip(buf) {
  if (!Buffer.isBuffer(buf)) throw new Error('内部错误：parseZip 需要 Buffer');
  if (buf.length < 22) throw new Error('文件太小，不是 zip');

  const eocd = findEocd(buf);
  const diskNumber = buf.readUInt16LE(eocd + 4);
  const centralDisk = buf.readUInt16LE(eocd + 6);
  const entriesOnDisk = buf.readUInt16LE(eocd + 8);
  const totalEntries = buf.readUInt16LE(eocd + 10);
  const centralSize = buf.readUInt32LE(eocd + 12);
  const centralOffset = buf.readUInt32LE(eocd + 16);

  if (eocd >= 20 && buf.readUInt32LE(eocd - 20) === SIG_ZIP64_LOCATOR) {
    throw new Error('使用了 zip64，不支持');
  }
  if (diskNumber !== 0 || centralDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw new Error('不支持分卷 zip');
  }
  if (totalEntries === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    throw new Error('使用了 zip64，不支持');
  }
  if (totalEntries > MAX_ENTRIES) {
    throw new Error(`条目数 ${totalEntries} 超过上限 ${MAX_ENTRIES}`);
  }
  if (centralOffset + centralSize > buf.length) {
    throw new Error('中央目录越界，zip 被截断');
  }

  const entries = [];
  const seenNames = new Set();
  let totalUncompressed = 0;
  let p = centralOffset;

  for (let i = 0; i < totalEntries; i += 1) {
    if (p + 46 > buf.length) throw new Error('中央目录条目被截断');
    if (buf.readUInt32LE(p) !== SIG_CENTRAL) throw new Error(`第 ${i + 1} 个中央目录条目的签名无效`);

    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compressedSize = buf.readUInt32LE(p + 20);
    const uncompressedSize = buf.readUInt32LE(p + 24);
    const nameLength = buf.readUInt16LE(p + 28);
    const extraLength = buf.readUInt16LE(p + 30);
    const commentLength = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);

    if (p + 46 + nameLength + extraLength + commentLength > buf.length) {
      throw new Error('中央目录条目被截断');
    }

    const name = buf.subarray(p + 46, p + 46 + nameLength).toString('utf8');
    const extra = buf.subarray(p + 46 + nameLength, p + 46 + nameLength + extraLength);
    rejectZip64Extra(extra, name);

    if ((flags & 0x0001) !== 0 || (flags & 0x0040) !== 0) {
      throw new Error(`条目 ${name} 已加密，不支持`);
    }
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
      throw new Error(`条目 ${name} 使用了 zip64，不支持`);
    }
    if (method !== 0 && method !== 8) {
      throw new Error(`条目 ${name} 使用了不支持的压缩方式 ${method}（只允许 stored 0 / deflate 8）`);
    }

    checkEntryName(name);

    // 同名条目（Windows 下大小写不敏感）会让「校验的清单」和「实际解压出的清单」不是同一个文件。
    const nameKey = name.toLowerCase();
    if (seenNames.has(nameKey)) throw new Error(`zip 里有重复条目：${name}`);
    seenNames.add(nameKey);

    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_UNCOMPRESSED_BYTES) {
      throw new Error(`解压后总大小超过 60 MB（上限 ${MAX_UNCOMPRESSED_BYTES} 字节）`);
    }

    entries.push({
      name,
      flags,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset: localOffset,
    });

    p += 46 + nameLength + extraLength + commentLength;
  }

  // EOCD 里的条目数必须和中央目录实际大小吻合，防止用假条目数藏起额外文件。
  if (p !== centralOffset + centralSize) {
    throw new Error('中央目录条目数与中央目录大小不一致（可能有隐藏条目）');
  }

  return { entries, totalUncompressed };
}

/** 按中央目录记录读出一个条目的内容（deflate 用 inflateRawSync 解压）。 */
export function readZipEntry(buf, zip, name) {
  const entry = zip.entries.find((item) => item.name === name);
  if (!entry) return null;

  const localOffset = entry.localHeaderOffset;
  if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== SIG_LOCAL) {
    throw new Error(`条目 ${name} 的本地文件头无效`);
  }

  const nameLength = buf.readUInt16LE(localOffset + 26);
  const extraLength = buf.readUInt16LE(localOffset + 28);
  const localName = buf.subarray(localOffset + 30, localOffset + 30 + nameLength).toString('utf8');
  if (localName !== name) {
    throw new Error(`条目 ${name} 的中央目录与本地文件名不一致`);
  }

  const dataStart = localOffset + 30 + nameLength + extraLength;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buf.length) throw new Error(`条目 ${name} 的数据越界，zip 被截断`);

  const raw = buf.subarray(dataStart, dataEnd);
  let output;
  if (entry.method === 0) {
    output = Buffer.from(raw);
  } else {
    try {
      output = zlib.inflateRawSync(raw);
    } catch (error) {
      throw new Error(`条目 ${name} 解压失败：${error.message}`);
    }
  }
  if (output.length !== entry.uncompressedSize) {
    throw new Error(`条目 ${name} 解压后大小与中央目录不一致`);
  }
  return output;
}

/**
 * 检查一个 zip：结构、路径、大小，以及根部的 snowlora-plugin.json。
 * @param {Buffer} buf
 * @param {{ expectId?: string, expectVersion?: string }} options
 */
export function inspectZipBuffer(buf, options = {}) {
  if (buf.length > MAX_ZIP_BYTES) {
    throw new Error(`zip 大小 ${buf.length} 字节超过 20 MB（${MAX_ZIP_BYTES} 字节）`);
  }

  const zip = parseZip(buf);
  const manifestBytes = readZipEntry(buf, zip, 'snowlora-plugin.json');
  if (!manifestBytes) throw new Error('zip 根部缺少 snowlora-plugin.json');

  let manifest;
  try {
    manifest = JSON.parse(manifestBytes.toString('utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(`snowlora-plugin.json 不是合法 JSON：${error.message}`);
  }
  if (!isPlainObject(manifest)) throw new Error('snowlora-plugin.json 的根必须是 JSON 对象');

  const { id, version } = manifest;
  if (typeof id !== 'string' || !ID_RE.test(id)) {
    throw new Error(`snowlora-plugin.json 的 id 无效：${describe(id)}`);
  }
  if (id.toLowerCase() === RESERVED_ID) {
    throw new Error(`snowlora-plugin.json 的 id 不得是保留 id ${RESERVED_ID}`);
  }
  if (options.expectId && id !== options.expectId) {
    throw new Error(`安装包 id「${id}」与索引条目「${options.expectId}」不一致`);
  }
  if (typeof version !== 'string' || !VERSION_RE.test(version)) {
    throw new Error(`snowlora-plugin.json 的 version 无效：${describe(version)}`);
  }
  if (options.expectVersion && version !== options.expectVersion) {
    throw new Error(`安装包 version「${version}」与索引条目「${options.expectVersion}」不一致`);
  }

  if (typeof manifest.name !== 'string') throw new Error('snowlora-plugin.json 缺少 name');
  const nameLength = codePointLength(manifest.name);
  if (nameLength < 1 || nameLength > MAX_NAME) {
    throw new Error(`snowlora-plugin.json 的 name 长度 ${nameLength} 不在 1–${MAX_NAME}（按 Unicode 码点计）`);
  }

  if (manifest.description !== undefined && manifest.description !== null) {
    if (typeof manifest.description !== 'string') {
      throw new Error('snowlora-plugin.json 的 description 必须是字符串');
    }
    const descriptionLength = codePointLength(manifest.description);
    if (descriptionLength > MAX_DESCRIPTION) {
      throw new Error(`snowlora-plugin.json 的 description 长度 ${descriptionLength} 超过 ${MAX_DESCRIPTION}（按 Unicode 码点计）`);
    }
  }

  if (manifest.author !== undefined && manifest.author !== null) {
    if (typeof manifest.author !== 'string') {
      throw new Error('snowlora-plugin.json 的 author 必须是字符串');
    }
    const authorLength = codePointLength(manifest.author);
    if (authorLength < 1 || authorLength > MAX_AUTHOR) {
      throw new Error(`snowlora-plugin.json 的 author 长度 ${authorLength} 不在 1–${MAX_AUTHOR}（按 Unicode 码点计）`);
    }
  }

  return {
    id,
    version,
    manifest,
    entryCount: zip.entries.length,
    totalUncompressed: zip.totalUncompressed,
  };
}

// ---------------------------------------------------------------------------
// 下载校验
// ---------------------------------------------------------------------------

async function drain(response) {
  try {
    if (response.body) await response.body.cancel();
  } catch {
    /* 忽略：只是复用连接 */
  }
}

async function readBodyWithLimit(response, limit) {
  const lengthHeader = response.headers.get('content-length');
  if (lengthHeader && Number(lengthHeader) > limit) {
    throw new Error(`zip 超过 20 MB（Content-Length ${lengthHeader}）`);
  }

  if (!response.body || typeof response.body.getReader !== 'function') {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length > limit) throw new Error(`zip 超过 20 MB（${buf.length} 字节）`);
    return buf;
  }

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = Buffer.from(value);
    total += chunk.length;
    if (total > limit) {
      try {
        await reader.cancel();
      } catch {
        /* 忽略 */
      }
      throw new Error(`zip 超过 20 MB（已收到 ${total} 字节）`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * 下载 zip：redirect 手动跟随，每一跳重新检查主机。
 * 第一跳必须是 github.com；之后只允许 objects/release-assets.githubusercontent.com。
 */
export async function downloadBuffer(url, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('当前 Node 没有全局 fetch（需要 Node 18+）');

  let current = url;
  let hops = 0;

  for (;;) {
    let parsed;
    try {
      parsed = new URL(current);
    } catch {
      throw new Error(`下载地址无效：${current}`);
    }
    if (parsed.protocol !== 'https:') throw new Error('下载地址必须使用 https');

    const host = parsed.hostname.toLowerCase();
    if (hops === 0) {
      if (host !== DOWNLOAD_HOST) throw new Error(`第一跳必须是 github.com，实际是 ${host}`);
    } else if (!REDIRECT_HOSTS.has(host)) {
      throw new Error(
        `第 ${hops + 1} 跳的主机 ${host} 不在白名单（只允许 objects.githubusercontent.com、release-assets.githubusercontent.com）`,
      );
    }

    let response;
    try {
      response = await fetchImpl(current, { redirect: 'manual' });
    } catch (error) {
      throw new Error(`请求失败：${error && error.message ? error.message : error}`);
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) throw new Error(`HTTP ${response.status} 跳转缺少 Location`);
      if (hops >= MAX_REDIRECTS) throw new Error(`跳转超过 ${MAX_REDIRECTS} 次`);
      await drain(response);
      current = new URL(location, current).href;
      hops += 1;
      continue;
    }

    if (!response.ok) throw new Error(`下载失败：HTTP ${response.status}`);
    return await readBodyWithLimit(response, MAX_ZIP_BYTES);
  }
}

/** 下载索引条目的 zip，并按 sha256 / size / 结构 / 清单校验。 */
export async function verifyRemoteEntry(entry, options = {}) {
  const buf = await downloadBuffer(entry.url, options);

  if (buf.length !== entry.size) {
    throw new Error(`实际大小 ${buf.length} 字节，与索引 size ${entry.size} 不一致`);
  }
  const actual = crypto.createHash('sha256').update(buf).digest('hex');
  if (actual !== entry.sha256) {
    throw new Error(`sha256 不一致：索引 ${entry.sha256}，实际 ${actual}`);
  }

  return inspectZipBuffer(buf, {
    expectId: entry.id,
    expectVersion: entry.version,
  });
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function printUsage() {
  console.log(`用法：
  node tools/validate-index.mjs [plugins.json] [--download] [--only <id,...>]
  node tools/validate-index.mjs --local-zip <path>

默认只做静态检查，不访问网络。
  --download       下载并校验每个条目的 zip（sha256、size、跳转白名单、zip 结构、清单一致性）
  --only <id,...>  只检查指定 id（逗号分隔，不区分大小写）
  --local-zip      只检查一个本地 zip 的结构和清单（调试打包脚本用）
  -h, --help       显示本帮助`);
}

function parseArgs(argv) {
  const args = { file: 'plugins.json', fileSet: false, download: false, only: null, localZip: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      args.help = true;
    } else if (arg === '--download') {
      args.download = true;
    } else if (arg === '--only') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error('--only 需要一个 id 列表，例如 --only qq-enhance');
      args.only = value.split(',').map((id) => id.trim()).filter(Boolean);
      i += 1;
    } else if (arg === '--local-zip') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error('--local-zip 需要一个 zip 路径');
      args.localZip = value;
      i += 1;
    } else if (arg.startsWith('--')) {
      throw new Error(`未知参数：${arg}`);
    } else if (!args.fileSet) {
      args.file = arg;
      args.fileSet = true;
    } else {
      throw new Error(`多余的参数：${arg}`);
    }
  }
  return args;
}

function printResult(result) {
  if (result.errors.length === 0) return `✓ ${result.id} ${result.version}`;
  const id = typeof result.id === 'string' && result.id !== '' ? result.id : '(无 id)';
  return `✗ ${id}: ${unique(result.errors).join('；')}`;
}

function checkLocalZip(file) {
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch (error) {
    console.log(`✗ local-zip: 读取 ${file} 失败：${error.message}`);
    return 1;
  }
  try {
    const info = inspectZipBuffer(buf);
    console.log(`✓ local-zip ${info.id} ${info.version}`);
    console.log(
      `  条目 ${info.entryCount} 个，解压后 ${info.totalUncompressed} 字节，zip ${buf.length} 字节`,
    );
    return 0;
  } catch (error) {
    console.log(`✗ local-zip: ${error.message}`);
    return 1;
  }
}

async function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    console.log(`✗ 参数: ${error.message}`);
    printUsage();
    return 1;
  }

  if (args.help) {
    printUsage();
    return 0;
  }

  if (args.localZip) return checkLocalZip(args.localZip);

  let text;
  try {
    text = fs.readFileSync(args.file, 'utf8');
  } catch (error) {
    console.log(`✗ 索引: 读取 ${args.file} 失败：${error.message}`);
    return 1;
  }
  text = text.replace(/^\uFEFF/, '');

  if (Buffer.byteLength(text, 'utf8') > MAX_INDEX_BYTES) {
    console.log(`✗ 索引: 文件超过 1 MB（上限 ${MAX_INDEX_BYTES} 字节）`);
    return 1;
  }

  let index;
  try {
    index = JSON.parse(text);
  } catch (error) {
    console.log(`✗ 索引: ${args.file} 不是合法 JSON：${error.message}`);
    return 1;
  }

  const { globalErrors, entries } = validateIndex(index, { only: args.only });

  if (args.download) {
    const targets = entries.filter((result) => result.errors.length === 0);
    if (targets.length > 0) {
      process.stderr.write(`正在下载校验 ${targets.length} 个条目…\n`);
      for (const result of targets) {
        try {
          await verifyRemoteEntry(result.entry);
        } catch (error) {
          result.errors.push(error && error.message ? error.message : String(error));
        }
      }
    }
  }

  for (const message of globalErrors) console.log(`✗ 索引: ${message}`);
  for (const result of entries) console.log(printResult(result));

  if (entries.length === 0 && globalErrors.length === 0) {
    console.log('（索引里还没有插件条目）');
  }

  const passed = entries.filter((result) => result.errors.length === 0).length;
  const failed = entries.length - passed;
  console.log('');
  console.log(
    `共 ${entries.length} 条：通过 ${passed}，失败 ${failed}` +
      (globalErrors.length > 0 ? `；索引级错误 ${globalErrors.length} 条` : ''),
  );

  return globalErrors.length === 0 && failed === 0 ? 0 : 1;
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
  process.exitCode = await main(process.argv.slice(2));
}
