/**
 * tools/pack-plugin.mjs 的自测（node:test，无第三方依赖）。
 *
 * 用法（仓库根目录）：
 *   node --test tools/validate-index.test.mjs tools/pack-plugin.test.mjs
 *
 * 每个用例在系统临时目录里造一个插件目录，跑完删掉。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import { packPlugin } from './pack-plugin.mjs';
import { inspectZipBuffer, parseZip, readZipEntry } from './validate-index.mjs';

// ---------------------------------------------------------------------------
// 测试夹具
// ---------------------------------------------------------------------------

const BASE_MANIFEST = {
  schema: 1,
  id: 'qq-enhance',
  name: 'QQ 增强',
  author: 'LilycleHeart',
  description: '消息与界面的实用增强',
  version: '1.3.0+snowlora.2',
  minSnowLora: '0.3.0',
  rules: [
    { name: 'qq-enhance', title_contains: 'QQ', script: 'main.js', enabled: true },
  ],
};

/** 造一个临时插件目录；返回的 root 用于清理。 */
function makePluginDir(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'snowlora-pack-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const dir = path.join(root, 'qq-enhance');
  fs.mkdirSync(dir, { recursive: true });

  const manifest = options.manifest ?? BASE_MANIFEST;
  fs.writeFileSync(path.join(dir, 'snowlora-plugin.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'main.js'), '// main\n');

  if (options.files !== false) {
    // 正常要进包的文件。
    fs.writeFileSync(path.join(dir, 'renderer.js'), '// renderer\n');
    fs.mkdirSync(path.join(dir, 'assets'));
    fs.writeFileSync(path.join(dir, 'assets', 'theme.css'), '.x{color:red}\n');

    // 排除项：和维护者 PowerShell 脚本一致的那批。
    fs.writeFileSync(path.join(dir, 'debug.log'), 'log\n');
    fs.writeFileSync(path.join(dir, 'old.bak'), 'bak\n');
    fs.writeFileSync(path.join(dir, 'main.original.js'), 'old\n');
    fs.writeFileSync(path.join(dir, 'snowlora-status.json'), '{}\n');
    fs.mkdirSync(path.join(dir, 'out'));
    fs.writeFileSync(path.join(dir, 'out', 'tmp.js'), 'tmp\n');

    // 额外排除项：版本库、依赖、系统垃圾。
    fs.mkdirSync(path.join(dir, '.git'));
    fs.writeFileSync(path.join(dir, '.git', 'config'), '[core]\n');
    fs.mkdirSync(path.join(dir, '.github'));
    fs.writeFileSync(path.join(dir, '.github', 'workflow.yml'), 'on: push\n');
    fs.mkdirSync(path.join(dir, 'node_modules'));
    fs.writeFileSync(path.join(dir, 'node_modules', 'dep.js'), 'dep\n');
    fs.writeFileSync(path.join(dir, '.DS_Store'), 'ds\n');
    fs.writeFileSync(path.join(dir, 'Thumbs.db'), 'thumb\n');
  }

  return { root, dir, outDir: path.join(root, 'dist') };
}

function pack(dir, outDir, extra = {}) {
  return packPlugin({
    pluginDir: dir,
    repo: 'LilycleHeart/qq-enhance-snowlora',
    outDir,
    ...extra,
  });
}

// ---------------------------------------------------------------------------
// 用例
// ---------------------------------------------------------------------------

test('正常打包：条目齐全、排除项被排除、索引条目自检通过', (t) => {
  const { dir, outDir } = makePluginDir(t);
  const result = pack(dir, outDir);

  assert.equal(result.id, 'qq-enhance');
  assert.equal(result.version, '1.3.0+snowlora.2');
  assert.equal(result.fileCount, 4);
  assert.ok(fs.existsSync(result.zipPath));
  assert.ok(fs.existsSync(result.entryPath));

  const buf = fs.readFileSync(result.zipPath);
  const info = inspectZipBuffer(buf, { expectId: 'qq-enhance', expectVersion: '1.3.0+snowlora.2' });
  assert.equal(info.entryCount, 4);

  const zip = parseZip(buf);
  assert.deepEqual(
    zip.entries.map((entry) => entry.name),
    ['assets/theme.css', 'main.js', 'renderer.js', 'snowlora-plugin.json'],
  );

  // 读回内容，确认写入的不是空壳。
  assert.equal(readZipEntry(buf, zip, 'main.js').toString('utf8'), '// main\n');
  assert.equal(readZipEntry(buf, zip, 'assets/theme.css').toString('utf8'), '.x{color:red}\n');

  // 索引条目字段与顺序和约定第 3 节一致。
  assert.deepEqual(Object.keys(result.entry), [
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
  assert.equal(result.entry.notes, '');
  assert.equal(result.entry.size, buf.length);
  assert.equal(
    result.entry.sha256,
    crypto.createHash('sha256').update(buf).digest('hex'),
  );

  const written = JSON.parse(fs.readFileSync(result.entryPath, 'utf8'));
  assert.deepEqual(written, result.entry);
});

test('同样的输入打两次，sha256 完全一致', (t) => {
  const { dir, outDir } = makePluginDir(t);
  const first = pack(dir, outDir);
  const firstBytes = fs.readFileSync(first.zipPath);

  const second = pack(dir, outDir);
  const secondBytes = fs.readFileSync(second.zipPath);

  assert.equal(first.sha256, second.sha256);
  assert.ok(firstBytes.equals(secondBytes));
});

test('清单和 --author 都没有 author 时报错', (t) => {
  const manifest = { ...BASE_MANIFEST };
  delete manifest.author;
  const { dir, outDir } = makePluginDir(t, { manifest });

  assert.throws(() => pack(dir, outDir), /没有 author/);
});

test('name 超过 24 个字符时报错', (t) => {
  const { dir, outDir } = makePluginDir(t, { manifest: { ...BASE_MANIFEST, name: 'a'.repeat(25) } });
  assert.throws(() => pack(dir, outDir), /name 长度 25 超过上限 24/);
});

test('保留 id snowlora-settings 被拒绝', (t) => {
  const { dir, outDir } = makePluginDir(t, { manifest: { ...BASE_MANIFEST, id: 'snowlora-settings' } });
  assert.throws(() => pack(dir, outDir), /保留 id snowlora-settings/);
});

test('rules[].script 指向的文件不存在时报错', (t) => {
  const manifest = {
    ...BASE_MANIFEST,
    rules: [{ name: 'qq-enhance', title_contains: 'QQ', script: 'missing.js', enabled: true }],
  };
  const { dir, outDir } = makePluginDir(t, { manifest });
  assert.throws(() => pack(dir, outDir), /missing\.js.*不存在/);
});

test('url 里的 + 被编码成 %2B', (t) => {
  const { dir, outDir } = makePluginDir(t);
  const result = pack(dir, outDir);

  assert.equal(
    result.entry.url,
    'https://github.com/LilycleHeart/qq-enhance-snowlora/releases/download/' +
      'v1.3.0%2Bsnowlora.2/qq-enhance-1.3.0%2Bsnowlora.2.zip',
  );
  assert.ok(!result.entry.url.includes('+'));
  assert.equal(path.basename(result.zipPath), 'qq-enhance-1.3.0+snowlora.2.zip');
});

test('--notes-file 为空串时按“没给”处理，notes 是空串', (t) => {
  const { dir, outDir } = makePluginDir(t);
  const result = pack(dir, outDir, { notesFile: '' });
  assert.equal(result.entry.notes, '');
});
