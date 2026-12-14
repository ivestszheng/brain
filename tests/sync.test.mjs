#!/usr/bin/env node
/**
 * 博客同步链路测试用例
 *
 * 覆盖：
 *  1. 白名单扫描（中文目录）+ 私密/无 frontmatter 文章过滤
 *  2. 脚本白名单与 docs/ 实际目录一致性（防止目录改名后忘改白名单）
 *  3. 目录改名兼容：旧清单英文 source + 新清单中文 source，target/hash 相同 → 判定未变化
 *  4. 同步端到端：文章复制到博客仓库 docs/post/，清单写入博客仓库
 *  5. 增量清理：旧清单有、新清单无的 target 从博客删除
 *  6. 改名后首次同步：不误删已发布文章，内容原地更新
 *  7. 模板检查：Templater 块/反引号配对、关键中文字段就位
 *
 * 运行：node --test "tests/*.test.mjs"
 * 无第三方依赖，Node 18+ 内置 test runner（CI 用 Node 22）
 */

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

/** 测试用临时 fixture 目录，结束后统一清理 */
const fixtures = [];
after(() => {
  for (const dir of fixtures) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const ARTICLE_A = `---
title: 测试文章A
date: 2026-01-01
description: 用于测试的文章
tags:
  - 测试
publish: true
---

# 测试文章A

正文内容。
`;

function md5(content) {
  return crypto.createHash('md5').update(content).digest('hex').slice(0, 12);
}

/** 创建临时 fixture 仓库（假 brain 仓库 + 假博客仓库），复制真实脚本进去 */
function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-sync-test-'));
  fixtures.push(root);

  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  for (const f of fs.readdirSync(path.join(repoRoot, 'scripts'))) {
    fs.copyFileSync(path.join(repoRoot, 'scripts', f), path.join(root, 'scripts', f));
  }

  // 白名单目录：一篇正常发布、一篇私密、一篇无 frontmatter
  fs.mkdirSync(path.join(root, 'docs/开发总结'), { recursive: true });
  fs.writeFileSync(path.join(root, 'docs/开发总结/测试文章A.md'), ARTICLE_A);
  fs.writeFileSync(
    path.join(root, 'docs/开发总结/私密草稿.md'),
    `---
title: 私密草稿
date: 2026-01-01
description: 私密
tags:
  - 测试
publish: true
private: true
---
`,
  );
  fs.writeFileSync(path.join(root, 'docs/开发总结/无frontmatter.md'), '# 没有 frontmatter\n');

  // 非白名单目录：即使 publish: true 也不应被扫描
  fs.mkdirSync(path.join(root, 'docs/日记'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'docs/日记/不应同步.md'),
    `---
title: 不应同步
date: 2026-01-01
description: 非白名单
tags:
  - 日记
publish: true
---
`,
  );

  // 假博客仓库（VitePress 结构：blog/docs/post/）
  fs.mkdirSync(path.join(root, 'blog/docs/post'), { recursive: true });

  return root;
}

/** 在 fixture 仓库内执行脚本，返回 { status, stdout, stderr } */
function runScript(root, script, args = []) {
  try {
    const stdout = execFileSync(process.execPath, [path.join(root, 'scripts', script), ...args], {
      cwd: root,
      encoding: 'utf8',
    });
    return { status: 0, stdout };
  } catch (e) {
    return { status: e.status ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

function readManifest(root) {
  return JSON.parse(fs.readFileSync(path.join(root, 'blog-sync-manifest.json'), 'utf8'));
}

// ============================================================
// 清单生成器
// ============================================================

describe('清单生成器', () => {
  test('只扫描中文白名单目录，过滤私密/无 frontmatter 文章', () => {
    const root = makeFixture();
    const { status, stdout } = runScript(root, 'generate-blog-manifest.mjs');
    assert.equal(status, 0, stdout);

    const manifest = readManifest(root);
    assert.equal(manifest.articleCount, 1, '只应有 1 篇合格文章');
    assert.equal(manifest.articles[0].source, 'docs/开发总结/测试文章A.md');
    assert.equal(manifest.articles[0].target, 'post/测试文章A.md');

    assert.match(stdout, /强制跳过.*私密草稿/, '私密文章应被强制跳过');
    assert.match(stdout, /无 frontmatter 跳过：1/, '无 frontmatter 文章应被跳过');
    assert.match(stdout, /私密文章跳过：1/, '私密文章计数应为 1');
    assert.doesNotMatch(stdout, /不应同步/, '非白名单目录（日记/）不应被扫描');
  });

  test('脚本白名单与 docs/ 实际目录一致（防止改名后白名单失配）', () => {
    const script = fs.readFileSync(
      path.join(repoRoot, 'scripts/generate-blog-manifest.mjs'),
      'utf8',
    );
    const m = script.match(/WHITELIST_DIRS\s*=\s*\[([^\]]+)\]/);
    assert.ok(m, '应能找到 WHITELIST_DIRS 定义');
    const whitelist = m[1]
      .split(',')
      .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
      .filter(Boolean);

    const docsDirs = fs
      .readdirSync(path.join(repoRoot, 'docs'), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);

    assert.ok(whitelist.length > 0, '白名单不应为空');
    for (const w of whitelist) {
      assert.ok(
        docsDirs.includes(w),
        `白名单目录 docs/${w}/ 不存在！当前 docs/ 实际目录：${docsDirs.join('、')}`,
      );
    }
  });

  test('目录改名兼容：旧清单英文 source + 新清单中文 source，target/hash 相同 → 判定未变化', () => {
    const root = makeFixture();
    const content = fs.readFileSync(path.join(root, 'docs/开发总结/测试文章A.md'), 'utf8');

    // 模拟改名前的旧清单（source 为英文目录）
    const oldManifest = {
      generatedAt: new Date().toISOString(),
      articleCount: 1,
      articles: [
        {
          source: 'docs/dev-essay/测试文章A.md',
          target: 'post/测试文章A.md',
          title: '测试文章A',
          date: '2026-01-01',
          description: '用于测试的文章',
          tags: ['测试'],
          hash: md5(content),
        },
      ],
      images: [],
    };
    const oldPath = path.join(root, 'blog/.blog-sync-manifest.json');
    fs.writeFileSync(oldPath, JSON.stringify(oldManifest, null, 2));

    const { status, stdout } = runScript(root, 'generate-blog-manifest.mjs', [oldPath]);
    assert.equal(status, 0, stdout);
    assert.match(stdout, /无变更，所有文章均为最新。/, '同 target 同 hash 应判定为未变化');
    assert.doesNotMatch(stdout, /已移除/, '不应误报移除');
    assert.doesNotMatch(stdout, /🆕 新增/, '不应误报新增');
  });
});

// ============================================================
// 同步执行器
// ============================================================

describe('同步执行器', () => {
  test('端到端：文章复制到博客仓库 docs/post/，清单写入博客仓库', () => {
    const root = makeFixture();
    const gen = runScript(root, 'generate-blog-manifest.mjs');
    assert.equal(gen.status, 0, gen.stdout);

    const sync = runScript(root, 'sync-to-blog.mjs', ['blog', 'docs']);
    assert.equal(sync.status, 0, sync.stdout);

    const dest = path.join(root, 'blog/docs/post/测试文章A.md');
    assert.ok(fs.existsSync(dest), '文章应被复制到 blog/docs/post/');
    assert.equal(fs.readFileSync(dest, 'utf8'), ARTICLE_A, '内容应与源文件一致');
    assert.ok(
      fs.existsSync(path.join(root, 'blog/.blog-sync-manifest.json')),
      '应向博客仓库写入新清单',
    );
  });

  test('增量清理：旧清单有、新清单无的文章从博客删除', () => {
    const root = makeFixture();
    // 预置：博客里已有一篇旧文章
    const gonePath = path.join(root, 'blog/docs/post/旧文章.md');
    fs.writeFileSync(gonePath, '# 旧文章\n');
    fs.writeFileSync(
      path.join(root, 'blog/.blog-sync-manifest.json'),
      JSON.stringify({
        articles: [{ source: 'docs/开发总结/旧文章.md', target: 'post/旧文章.md', hash: 'x' }],
      }),
    );

    runScript(root, 'generate-blog-manifest.mjs', [path.join(root, 'blog/.blog-sync-manifest.json')]);
    const sync = runScript(root, 'sync-to-blog.mjs', ['blog', 'docs']);
    assert.equal(sync.status, 0, sync.stdout);

    assert.ok(!fs.existsSync(gonePath), '已取消发布的旧文章应被删除');
    assert.ok(fs.existsSync(path.join(root, 'blog/docs/post/测试文章A.md')), '新文章应保留');
  });

  test('改名后首次同步：英文 source 旧清单不会误删已发布文章', () => {
    const root = makeFixture();
    const content = fs.readFileSync(path.join(root, 'docs/开发总结/测试文章A.md'), 'utf8');

    // 预置：博客里已有旧版本文章 + 改名前的英文 source 清单
    const dest = path.join(root, 'blog/docs/post/测试文章A.md');
    fs.writeFileSync(dest, '# 旧版本内容\n');
    fs.writeFileSync(
      path.join(root, 'blog/.blog-sync-manifest.json'),
      JSON.stringify({
        articles: [
          {
            source: 'docs/dev-essay/测试文章A.md', // 改名前的英文路径
            target: 'post/测试文章A.md',
            hash: md5(content),
          },
        ],
      }),
    );

    const gen = runScript(root, 'generate-blog-manifest.mjs', [
      path.join(root, 'blog/.blog-sync-manifest.json'),
    ]);
    assert.equal(gen.status, 0, gen.stdout);
    assert.match(gen.stdout, /无变更，所有文章均为最新。/);

    const sync = runScript(root, 'sync-to-blog.mjs', ['blog', 'docs']);
    assert.equal(sync.status, 0, sync.stdout);
    assert.ok(fs.existsSync(dest), '已发布文章不能被误删');
    assert.equal(fs.readFileSync(dest, 'utf8'), content, '内容应原地更新为最新');
  });
});

// ============================================================
// 模板检查（直接检查真实仓库）
// ============================================================

describe('templates 模板', () => {
  const templatesDir = path.join(repoRoot, 'templates');
  const files = fs.readdirSync(templatesDir).filter((f) => f.endsWith('.md'));

  test('模板文件齐全且文件名已中文化', () => {
    assert.ok(files.length >= 9, `模板数量应 ≥9，实际 ${files.length}`);
    for (const f of files) {
      assert.doesNotMatch(f, /^[a-z]/, `模板文件名不应以英文开头：${f}`);
    }
  });

  test('Templater 块与反引号配对（防手误破坏模板语法）', () => {
    for (const f of files) {
      const content = fs.readFileSync(path.join(templatesDir, f), 'utf8');
      const open = (content.match(/<%\*/g) || []).length;
      const close = (content.match(/%>/g) || []).length;
      assert.equal(open, close, `${f}: <%* 与 %> 数量不配对`);
      const ticks = (content.match(/`/g) || []).length;
      assert.equal(ticks % 2, 0, `${f}: 反引号数量为奇数，可能有未闭合的模板字符串`);
    }
  });

  test('关键中文字段就位（本次改造点）', () => {
    const diary = fs.readFileSync(path.join(templatesDir, '日记模板.md'), 'utf8');
    assert.match(diary, /日记-\$\{dateStr\}/, '日记模板应生成 日记- 前缀文件名');

    const health = fs.readFileSync(path.join(templatesDir, '健康记录模板.md'), 'utf8');
    assert.match(health, /健康记录-\$\{dateStr\}/, '健康模板应生成 健康记录- 前缀文件名');
    assert.match(health, /- 健康/, '健康模板 tag 应为中文');

    const review = fs.readFileSync(path.join(templatesDir, '开发实战复盘模板.md'), 'utf8');
    assert.match(review, /- 项目/, '复盘模板 tag 应为中文');
    assert.match(review, /- 复盘/, '复盘模板 tag 应为中文');
  });
});