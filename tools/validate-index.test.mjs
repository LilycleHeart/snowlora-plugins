import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';

import {
  codePointLength,
  downloadBuffer,
  inspectZipBuffer,
  parseZip,
  readZipEntry,
  validateIndex,
} from './validate-index.mjs';

// ---------------------------------------------------------------------------
// 固定数据
// ---------------------------------------------------------------------------

function makeEntry(overrides = {}) {
  return {
    id: 'qq-enhance',
    name: 'QQ 增强',
    author: 'LilycleHeart',
    repo: 'LilycleHeart/qq-enhance-snowlora',
    description: '消息与界面的实用增强',
    version: '1.3.0+snowlora.2',
    minSnowLora: '0.3.0',
    url: 'https://github.com/LilycleHeart/qq-enhance-snowlora/releases/download/v1.3.0%2Bsnowlora.2/qq-enhance-1.3.0%2Bsnowlora.2.zip',
    sha256: 'a'.repeat(64),
    size: 123456,
    notes: '第一行\n第二行',
    ...overrides,
  };
}

function makeIndex(overrides = {}) {
  return {
    schema: 2,
    updatedAt: '2026-11-10T09:00:00Z',
    snowlora: {
      version: '0.3.0',
      url: 'https://github.com/SnowLuma/SnowLora/releases/latest',
    },
    plugins: [makeEntry()],
    ...overrides,
  };
}

/** 返回第 1 条（或 index 参数指定位置）的静态错误列表。 */
function entryErrors(index, position = 0, options = {}) {
  return validateIndex(index, options).entries[position].errors;
}

// ---------------------------------------------------------------------------
// 索引静态校验
// ---------------------------------------------------------------------------

test('合法索引通过', () => {
  const { globalErrors, entries } = validateIndex(makeIndex());
  assert.deepEqual(globalErrors, []);
  assert.equal(entries.length, 1);
  assert.deepEqual(entries[0].errors, []);
});

test('schema 不是 2 时失败', () => {
  const { globalErrors } = validateIndex(makeIndex({ schema: 1 }));
  assert.ok(globalErrors.some((message) => message.includes('schema 必须是 2')));
});

test('id 重复时每一条都失败', () => {
  const index = makeIndex({ plugins: [makeEntry(), makeEntry()] });
  const { entries } = validateIndex(index);
  assert.equal(entries.length, 2);
  for (const result of entries) {
    assert.ok(result.errors.some((message) => message.includes('重复')));
  }
});

test('url 里的仓库和 repo 字段不一致时失败', () => {
  const errors = entryErrors(makeIndex({ plugins: [makeEntry({ repo: 'SomeoneElse/qq-enhance-snowlora' })] }));
  assert.ok(errors.some((message) => message.includes('不一致')));
});

test('url 带 query 时失败', () => {
  const base = makeEntry();
  const errors = entryErrors(makeIndex({ plugins: [makeEntry({ url: `${base.url}?download=1` })] }));
  assert.ok(errors.some((message) => message.includes('query')));
});

test('name 25 个字符被拒，24 个 emoji 通过（按码点计）', () => {
  const tooLong = 'a'.repeat(25);
  const reject = entryErrors(makeIndex({ plugins: [makeEntry({ name: tooLong })] }));
  assert.ok(reject.some((message) => message.includes('name 长度 25')));

  const emoji = '😀'.repeat(24);
  assert.equal(emoji.length, 48); // UTF-16 长度是 48
  assert.equal(codePointLength(emoji), 24);
  assert.deepEqual(entryErrors(makeIndex({ plugins: [makeEntry({ name: emoji })] })), []);
});

test('保留 id snowlora-settings 被拒', () => {
  const errors = entryErrors(makeIndex({ plugins: [makeEntry({ id: 'snowlora-settings' })] }));
  assert.ok(errors.some((message) => message.includes('保留 id')));
});

test('--only 指定索引里不存在的 id 时报索引级错误', () => {
  const { globalErrors } = validateIndex(makeIndex(), { only: ['nope'] });
  assert.ok(globalErrors.some((message) => message.includes('--only')));
});

// ---------------------------------------------------------------------------
// 下载白名单（用假的 fetch，不访问网络）
// ---------------------------------------------------------------------------

test('下载：第一跳不是 github.com 时直接拒绝', async () => {
  let calls = 0;
  const fakeFetch = async () => {
    calls += 1;
    return new Response('x', { status: 200 });
  };
  await assert.rejects(
    downloadBuffer('https://example.com/a.zip', { fetchImpl: fakeFetch }),
    /第一跳必须是 github\.com/,
  );
  assert.equal(calls, 0);
});

test('下载：跳转到白名单外的主机时拒绝', async () => {
  const fakeFetch = async (url) => {
    if (url === 'https://github.com/a/b/releases/download/v1/b.zip') {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://evil.example/b.zip' },
      });
    }
    throw new Error(`unexpected url: ${url}`);
  };
  await assert.rejects(
    downloadBuffer('https://github.com/a/b/releases/download/v1/b.zip', { fetchImpl: fakeFetch }),
    /白名单/,
  );
});

// ---------------------------------------------------------------------------
// zip 解析器
// ---------------------------------------------------------------------------

/**
 * 在内存里拼一个最小 zip。file.method：0 = stored，8 = deflate（默认）。
 * 故意不写 CRC（解析器不校验 CRC），只保证中央目录结构完整。
 */
function makeZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const file of files) {
    const name = Buffer.from(file.name, 'utf8');
    const method = file.method === 0 ? 0 : 8;
    const data = file.data;
    const payload = method === 8 ? zlib.deflateRawSync(data) : data;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 文件名
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10); // mod time
    local.writeUInt16LE(0, 12); // mod date
    local.writeUInt32LE(0, 14); // crc32
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    const localRecord = Buffer.concat([local, name, payload]);
    locals.push(localRecord);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(0, 16); // crc32
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30); // extra
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE(0, 38); // external attrs
    central.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([central, name]));

    offset += localRecord.length;
  }

  const centralDirectory = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDirectory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, centralDirectory, eocd]);
}

function makeManifest(overrides = {}) {
  return {
    schema: 1,
    id: 'demo-plugin',
    name: '演示插件',
    description: '测试用插件',
    version: '1.0.0+snowlora.1',
    minSnowLora: '0.3.0',
    rules: [{ name: 'demo', title_contains: 'QQ', script: 'main.js', enabled: true }],
    ...overrides,
  };
}

function makePluginZip(manifest = makeManifest()) {
  return makeZip([
    { name: 'snowlora-plugin.json', data: Buffer.from(JSON.stringify(manifest), 'utf8') },
    { name: 'main.js', data: Buffer.from('"use strict";\n', 'utf8'), method: 0 },
  ]);
}

test('zip：正常包通过，清单 id/version 与索引一致', () => {
  const zip = makePluginZip();
  const info = inspectZipBuffer(zip, { expectId: 'demo-plugin', expectVersion: '1.0.0+snowlora.1' });
  assert.equal(info.id, 'demo-plugin');
  assert.equal(info.version, '1.0.0+snowlora.1');
  assert.equal(info.entryCount, 2);
});

test('zip：stored(0) 条目能正确读出', () => {
  const zip = makePluginZip();
  const parsed = parseZip(zip);
  const main = readZipEntry(zip, parsed, 'main.js');
  assert.equal(main.toString('utf8'), '"use strict";\n');
});

test('zip：含 ../x 的包被拒绝', () => {
  const zip = makeZip([
    { name: 'snowlora-plugin.json', data: Buffer.from(JSON.stringify(makeManifest()), 'utf8') },
    { name: '../x', data: Buffer.from('x', 'utf8') },
  ]);
  assert.throws(() => parseZip(zip), /\.\./);
});

test('zip：清单 id 与索引条目不一致时被拒绝', () => {
  const zip = makePluginZip(makeManifest({ id: 'other-plugin' }));
  assert.throws(() => inspectZipBuffer(zip, { expectId: 'demo-plugin' }), /不一致/);
});

test('zip：根部的 snowlora-plugin.json 是 deflate，能被 inflateRawSync 解开', () => {
  const manifest = makeManifest();
  const zip = makePluginZip(manifest);
  const parsed = parseZip(zip);
  const entry = parsed.entries.find((item) => item.name === 'snowlora-plugin.json');
  assert.equal(entry.method, 8);
  const text = readZipEntry(zip, parsed, 'snowlora-plugin.json').toString('utf8');
  assert.deepEqual(JSON.parse(text), manifest);
});
