import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { rmDir } from './helpers.js';
import {
  parseIgnoreRules,
  isIgnored,
  isHardIgnored,
  isIgnoredPath,
  readFolderIgnoreLines,
  composeIgnoreLines,
  readSyncxIgnoreLines,
  writeSyncxIgnoreLines,
  explainIgnore,
  BUILTIN_IGNORE_LINES,
  builtinIgnoreLines,
} from '../src/ignore.js';

describe('ignore rules', () => {
  it('parses patterns, comments and blank lines', () => {
    const rules = parseIgnoreRules([
      '# comment',
      '',
      'node_modules/',
      '*.log',
      '!keep.log',
      'build/**',
      'docs/*.tmp',
    ]);

    expect(rules.length).toBe(5);
    expect(rules[0]).toEqual({ pattern: 'node_modules/', negated: false });
    expect(rules[1]).toEqual({ pattern: '*.log', negated: false });
    expect(rules[2]).toEqual({ pattern: 'keep.log', negated: true });
    expect(rules[3]).toEqual({ pattern: 'build/**', negated: false });
    expect(rules[4]).toEqual({ pattern: 'docs/*.tmp', negated: false });
  });

  it('ignores a plain filename pattern', () => {
    const rules = parseIgnoreRules(['*.log']);
    expect(isIgnored(rules, 'app.log', false)).toBe(true);
    expect(isIgnored(rules, 'app.txt', false)).toBe(false);
  });

  it('matches patterns at any depth unless anchored', () => {
    const rules = parseIgnoreRules(['*.log']);
    expect(isIgnored(rules, 'a/b/c/deep.log', false)).toBe(true);
  });

  it('anchors a leading-slash pattern to the root', () => {
    const rules = parseIgnoreRules(['/root.txt']);
    expect(isIgnored(rules, 'root.txt', false)).toBe(true);
    expect(isIgnored(rules, 'sub/root.txt', false)).toBe(false);
  });

  it('ignores everything under a trailing-slash directory rule', () => {
    const rules = parseIgnoreRules(['node_modules/']);
    expect(isIgnored(rules, 'node_modules', true)).toBe(true);
    expect(isIgnored(rules, 'node_modules/pkg/index.js', false)).toBe(true);
    expect(isIgnored(rules, 'src/index.js', false)).toBe(false);
  });

  /**
   * 回归(2026-09-21 用户实测):.gitignore 里写了 `node_modules/`,子目录里的
   * node_modules 照旧被同步。根因:目录规则分支用的是字面量前缀比较
   * (`relPath === pattern || relPath.startsWith(pattern + '/')`),只认**根级**目录。
   * gitignore 里「无斜杠模式匹配任意层级」对目录规则同样成立 —— 期望值经
   * `git check-ignore` 逐条核对。
   */
  it('applies a trailing-slash directory rule at any depth', () => {
    const rules = parseIgnoreRules(['node_modules/']);

    // 嵌套目录自身与它下面的一切
    expect(isIgnored(rules, 'admin/node_modules', true)).toBe(true);
    expect(isIgnored(rules, 'admin/node_modules/estree-walker/package.json', false)).toBe(true);
    expect(isIgnored(rules, 'admin/node_modules/.vite/deps/vue.js', false)).toBe(true);
    expect(isIgnored(rules, 'a/b/c/node_modules/pkg/index.js', false)).toBe(true);

    // 目录规则不匹配同名**文件**(git:`node_modules/` 只匹配目录)
    expect(isIgnored(rules, 'admin/node_modules', false)).toBe(false);

    // 邻名不受牵连:段比较而非子串比较
    expect(isIgnored(rules, 'admin/node_modules_backup/x.js', false)).toBe(false);
    expect(isIgnored(rules, 'src/index.js', false)).toBe(false);
  });

  it('anchors a directory rule containing an internal slash to the shared root', () => {
    // 含斜杠 ⇒ 相对 .gitignore 所在目录(共享根)定位,更深的同名目录不受影响
    const rules = parseIgnoreRules(['admin/dist/']);
    expect(isIgnored(rules, 'admin/dist', true)).toBe(true);
    expect(isIgnored(rules, 'admin/dist/index.html', false)).toBe(true);
    expect(isIgnored(rules, 'a/b/admin/dist/x.js', false)).toBe(false);
  });

  it('supports wildcards inside a directory rule', () => {
    // 回归:目录分支此前做字面量比较,`**/tmp/` 这类模式永远匹配不上(死路径)
    const anyTmp = parseIgnoreRules(['**/tmp/']);
    expect(isIgnored(anyTmp, 'tmp', true)).toBe(true);
    expect(isIgnored(anyTmp, 'tmp/b.js', false)).toBe(true);
    expect(isIgnored(anyTmp, 'a/pkg/tmp/b.js', false)).toBe(true);
    expect(isIgnored(anyTmp, 'a/pkg/tmpfile/b.js', false)).toBe(false);

    const nodePrefix = parseIgnoreRules(['node_*/']);
    expect(isIgnored(nodePrefix, 'node_tools/x.js', false)).toBe(true);
    expect(isIgnored(nodePrefix, 'admin/node_tools/y.js', false)).toBe(true);
    expect(isIgnored(nodePrefix, 'admin/other/y.js', false)).toBe(false);
  });

  it('supports ** across directories', () => {
    const rules = parseIgnoreRules(['build/**']);
    expect(isIgnored(rules, 'build/out/app.js', false)).toBe(true);
    expect(isIgnored(rules, 'src/build/app.js', false)).toBe(false);
  });

  it('matches a/**/b against a/b (zero-level) and deeper paths', () => {
    const rules = parseIgnoreRules(['a/**/b']);
    // gitignore: **/ 可匹配零个或多个层级,a/**/b 应同时匹配 a/b 和 a/x/b
    expect(isIgnored(rules, 'a/b', false)).toBe(true);
    expect(isIgnored(rules, 'a/x/b', false)).toBe(true);
    expect(isIgnored(rules, 'a/x/y/b', false)).toBe(true);
    expect(isIgnored(rules, 'c/b', false)).toBe(false);
  });

  it('lets a negation rule un-ignore a path', () => {
    const rules = parseIgnoreRules(['*.log', '!keep.log']);
    expect(isIgnored(rules, 'keep.log', false)).toBe(false);
    expect(isIgnored(rules, 'other.log', false)).toBe(true);
  });

  it('ignores nothing for an empty rule set', () => {
    expect(isIgnored([], 'anything.txt', false)).toBe(false);
  });
});

/**
 * 硬忽略(VCS 与 syncx 自身元数据,见 docs/adr/0008)。这组用例是「不可解除」这一定性的
 * 守门人:任何一条挂掉都意味着某条路径能重新参与同步,而 2026-09-15 的 .git 损毁正是
 * 「按段匹配写漏」或「负向规则能翻转」这类小疏忽的后果。
 */
describe('hard ignore', () => {
  it('matches the reserved names as path segments, not as substrings', () => {
    // 命中:名字本身就是一段
    expect(isHardIgnored('.git')).toBe(true);
    expect(isHardIgnored('.git/config')).toBe(true);
    expect(isHardIgnored('.git/objects/ab/cdef')).toBe(true);
    expect(isHardIgnored('src/.git/index')).toBe(true); // 任意层级
    expect(isHardIgnored('.syncx-trash/a.txt.1abc')).toBe(true);
    expect(isHardIgnored('.syncx-folder')).toBe(true);
    expect(isHardIgnored('docs/.svn/entries')).toBe(true);

    // 不命中:前缀相同但**段**不同
    expect(isHardIgnored('.github/workflows/ci.yml')).toBe(false);
    expect(isHardIgnored('.syncxignore')).toBe(false);
    expect(isHardIgnored('docs/.svnignore')).toBe(false);
    expect(isHardIgnored('src/git/config')).toBe(false);
    expect(isHardIgnored('git')).toBe(false);
    expect(isHardIgnored('')).toBe(false);
  });

  it('hard-ignores syncx conflict copies (local residue never syncs/indexes)', () => {
    // 标准命名:<base>.sync-conflict-<ts36>-<10位base32设备ID><ext>
    expect(isHardIgnored('a.sync-conflict-lxq8-ABCDEFGH23.txt')).toBe(true);
    expect(isHardIgnored('docs/plan.sync-conflict-lxq9-2f-ABCDEFGH23.md')).toBe(true); // 带碰撞序号
    expect(isHardIgnored('LICENSE.sync-conflict-lxq8-ABCDEFGH23')).toBe(true); // 无扩展名
    // 不命中:设备 ID 段不合法(长度/字符集)、或缺 .sync-conflict- 标记
    expect(isHardIgnored('a.sync-conflict-lxq8-short.txt')).toBe(false);
    expect(isHardIgnored('a.sync-conflict-lxq8-lowercase1.txt')).toBe(false); // 小写非 base32
    expect(isHardIgnored('sync-conflict-notes.txt')).toBe(false);
    expect(isHardIgnored('normal.sync.txt')).toBe(false);
  });

  it('hard-ignores in-flight scratch names, in either direction', () => {
    // 断点续传的中间态(<目标>.syncx-tmp / <目标>.syncx-partial)必须走硬忽略而不是
    // 普通内置忽略行:半写的文件推给对端没有意义,两台机器互相收对方的 tmp 还会成对繁殖。
    expect(isHardIgnored('a.txt.syncx-tmp')).toBe(true);
    expect(isHardIgnored('a.txt.syncx-partial')).toBe(true);
    expect(isHardIgnored('docs/plan.md.syncx-tmp')).toBe(true);
    expect(isHardIgnored('A.TXT.SYNCX-TMP')).toBe(true); // 大小写不敏感,理由同 .GIT
    expect(isHardIgnored('a.txt.syncx-tmp'.toUpperCase())).toBe(true);
    // 不命中:普通 .tmp / 只是前缀相同
    expect(isHardIgnored('notes.tmp')).toBe(false);
    expect(isHardIgnored('a.syncx-tmpx')).toBe(false);
    expect(isHardIgnored('syncx-tmp')).toBe(false);
    // 负向规则翻不动它(这是它与 BUILTIN_IGNORE_LINES 的区别所在)
    expect(isIgnoredPath(parseIgnoreRules(['!a.txt.syncx-tmp']), 'a.txt.syncx-tmp', false)).toBe(true);
  });

  it('is case-insensitive, so a .GIT directory cannot sneak through', () => {
    // Windows 与 macOS 默认文件系统大小写不敏感:'.GIT' 与 '.git' 是同一个目录,
    // 只按小写匹配等于给对端留了一条「改个大小写就绕过」的路
    expect(isHardIgnored('.GIT/config')).toBe(true);
    expect(isHardIgnored('src/.Git/HEAD')).toBe(true);
    expect(isHardIgnored('.Syncx-Trash/x')).toBe(true);
  });

  it('tolerates backslash separators from Windows callers', () => {
    expect(isHardIgnored('.git\\config')).toBe(true);
    expect(isHardIgnored('src\\.git\\objects\\a')).toBe(true);
  });

  it('cannot be un-ignored by a negation rule', () => {
    // isIgnored 保持纯 gitignore 语义:负向规则确实能把它翻转……
    expect(isIgnored(parseIgnoreRules(['!.git']), '.git/config', false)).toBe(false);
    expect(isIgnored(parseIgnoreRules(['.git', '!.git']), '.git/config', false)).toBe(false);
    // ……但同步闸门必须仍然拦住:这就是硬忽略与普通内置行的区别
    expect(isIgnoredPath(parseIgnoreRules(['!.git']), '.git/config', false)).toBe(true);
    expect(isIgnoredPath(parseIgnoreRules(['.git', '!.git']), '.git/config', false)).toBe(true);
    expect(isIgnoredPath(parseIgnoreRules(['!*']), '.git', true)).toBe(true);
  });

  it('still applies ordinary gitignore semantics to everything else', () => {
    const rules = parseIgnoreRules(['*.log', '!keep.log', '.git']);
    expect(isIgnoredPath(rules, 'app.log', false)).toBe(true);
    expect(isIgnoredPath(rules, 'keep.log', false)).toBe(false);
    expect(isIgnoredPath(rules, 'src/main.ts', false)).toBe(false);
    // 内置行 + 负向覆盖:普通路径的「后读覆盖先读」不受硬忽略改动影响
    expect(isIgnoredPath(parseIgnoreRules(['built/**', '!built/keep.ts']), 'built/keep.ts', false)).toBe(false);
  });
});

describe('ignore editor helpers (read/write .syncxignore, compose, explain)', () => {
  function tempFolder(): string {
    const dir = mkdtempSync(join(tmpdir(), 'syncx-ignore-editor-'));
    return dir;
  }

  it('round-trips .syncxignore lines; missing file reads as empty', () => {
    const dir = tempFolder();
    expect(readSyncxIgnoreLines(dir)).toEqual([]);

    writeSyncxIgnoreLines(dir, ['build/', '*.tmp', '!keep.tmp']);
    expect(readSyncxIgnoreLines(dir)).toEqual(['build/', '*.tmp', '!keep.tmp']);

    // CRLF 草稿(Windows 编辑器粘贴)落盘统一成 LF,回读不带 \r
    writeSyncxIgnoreLines(dir, ['a/\r', 'b\r']);
    expect(readSyncxIgnoreLines(dir)).toEqual(['a/', 'b']);

    // 清空 = 写空文件,回读为空数组
    writeSyncxIgnoreLines(dir, []);
    expect(readSyncxIgnoreLines(dir)).toEqual([]);
    rmDir(dir);
  });

  it('composeIgnoreLines keeps the readFolderIgnoreLines priority order', () => {
    const dir = tempFolder();
    writeFileSync(join(dir, '.gitignore'), 'dist/\n', 'utf8');
    const lines = composeIgnoreLines(dir, true, ['*.tmp']);
    // 内置在最前、.gitignore 居中、.syncxignore 草稿在最后(后读覆盖先读)
    expect(lines.slice(0, BUILTIN_IGNORE_LINES.length)).toEqual(BUILTIN_IGNORE_LINES);
    expect(lines.indexOf('dist/')).toBeGreaterThan(BUILTIN_IGNORE_LINES.length - 1);
    expect(lines[lines.length - 1]).toBe('*.tmp');
    // 缺省多一行 node_modules(默认忽略,见 builtinIgnoreLines)
    expect(lines.slice(0, builtinIgnoreLines().length)).toEqual(builtinIgnoreLines());
    // 关掉 gitignore 开关后不再并入 .gitignore
    const noGit = composeIgnoreLines(dir, false, ['*.tmp']);
    expect(noGit).toEqual([...builtinIgnoreLines(), '*.tmp']);
    rmDir(dir);
  });

  it('builtinIgnoreLines: node_modules 默认忽略,syncNodeModules=true 时摘掉这一条', () => {
    // 缺省(不传) = 多一行 node_modules;与六条硬命名同在内置默认层,可被 `!` 覆盖
    expect(builtinIgnoreLines()).toEqual([...BUILTIN_IGNORE_LINES, 'node_modules']);
    expect(builtinIgnoreLines(false)).toEqual([...BUILTIN_IGNORE_LINES, 'node_modules']);
    expect(builtinIgnoreLines(true)).toEqual([...BUILTIN_IGNORE_LINES]);

    const dir = tempFolder();
    // 默认:内置规则直接命中 node_modules 目录与它下面的文件
    const def = parseIgnoreRules(readFolderIgnoreLines(dir, false));
    expect(isIgnoredPath(def, 'node_modules', true)).toBe(true);
    expect(isIgnoredPath(def, 'node_modules/pkg/index.js', false)).toBe(true);
    expect(isIgnoredPath(def, 'admin/node_modules/pkg/index.js', false)).toBe(true);
    expect(isIgnoredPath(def, 'src/app.ts', false)).toBe(false);
    // 开关打开:这一条没了,node_modules 照常参与同步
    const on = parseIgnoreRules(readFolderIgnoreLines(dir, false, true));
    expect(isIgnoredPath(on, 'node_modules', true)).toBe(false);
    expect(isIgnoredPath(on, 'node_modules/pkg/index.js', false)).toBe(false);
    // 旧版口径的 `!node_modules` 负向规则同样能放开(与配置开关两条退路)
    const neg = parseIgnoreRules(composeIgnoreLines(dir, false, ['!node_modules'], false));
    expect(isIgnoredPath(neg, 'node_modules/pkg/index.js', false)).toBe(false);
    rmDir(dir);
  });

  it('readFolderIgnoreLines picks up the written .syncxignore', () => {
    const dir = tempFolder();
    writeSyncxIgnoreLines(dir, ['secret/']);
    const lines = readFolderIgnoreLines(dir, false);
    expect(lines).toContain('secret/');
    rmDir(dir);
  });

  it('explainIgnore tells which rule decided: hard / rule / negation / none', () => {
    const rules = parseIgnoreRules(['build/', '*.tmp', '!keep.tmp']);

    const byRule = explainIgnore(rules, 'build/app.js', false);
    expect(byRule).toEqual({ ignored: true, hard: false, rule: 'build/' });

    const byNegation = explainIgnore(rules, 'keep.tmp', false);
    expect(byNegation).toEqual({ ignored: false, hard: false, negatedRule: 'keep.tmp' });

    const free = explainIgnore(rules, 'src/main.ts', false);
    expect(free).toEqual({ ignored: false, hard: false });

    // 硬忽略独立于规则文本:`!.git` 也放不开,且 hard 标记可见
    const hard = explainIgnore(parseIgnoreRules(['!.git']), '.git/config', false);
    expect(hard.ignored).toBe(true);
    expect(hard.hard).toBe(true);
  });

  it('explainIgnore stays semantically equal to isIgnoredPath for rule hits', () => {
    const cases: Array<[string[], string, boolean]> = [
      [['*.log'], 'a.log', false],
      [['*.log'], 'a.log', true],
      [['logs/'], 'logs/x.txt', false],
      [['logs/'], 'logs', true],
      [['node_modules/'], 'pkg/node_modules/y.js', false],
      [['*.o'], 'build.o', false],
    ];
    for (const [lines, path, isDir] of cases) {
      const rules = parseIgnoreRules(lines);
      expect(explainIgnore(rules, path, isDir).ignored).toBe(isIgnoredPath(rules, path, isDir));
    }
  });
});

/**
 * 嵌套 `.gitignore`(2026-11-02 故障):共享根是 monorepo 时,构建产物由**子目录**
 * 的 `.gitignore` 声明(`rust/.gitignore` 的 `/target`、`moonbit/.gitignore` 的
 * `_build/`)。只读根 `.gitignore` 会让这些目录整棵进索引 —— 实测 `shared/syncx`
 * 因此攒到 10.6 万条活条目(其中 10.5 万是构建产物)、单帧全量索引 50.9MB。
 *
 * 语义以 git 为准:子目录规则相对**它自己所在目录**;不含斜杠的模式在该目录下
 * 任意层级生效;更深的目录优先级更高;被忽略的目录里的 `.gitignore` 不读。
 */
describe('nested .gitignore', () => {
  function folder(files: Record<string, string>): string {
    const dir = mkdtempSync(join(tmpdir(), 'syncx-nested-ignore-'));
    for (const [rel, content] of Object.entries(files)) {
      const abs = join(dir, rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content, 'utf8');
    }
    return dir;
  }

  it('honours a subdirectory .gitignore (the rust/target + moonbit/_build case)', () => {
    const dir = folder({
      '.gitignore': 'node_modules/\n',
      'rust/.gitignore': '/target\n',
      'moonbit/.gitignore': '_build/\n.mooncakes/\n',
      'rust/src/main.rs': 'fn main() {}',
      'moonbit/main/main.mbt': 'fn main {}',
    });
    const rules = parseIgnoreRules(readFolderIgnoreLines(dir, true));

    expect(isIgnoredPath(rules, 'rust/target/debug/syncx', false)).toBe(true);
    expect(isIgnoredPath(rules, 'rust/target', true)).toBe(true);
    // `/target` 锚定在 rust/ 下,同名的别处目录不受影响
    expect(isIgnoredPath(rules, 'target/debug/x', false)).toBe(false);
    expect(isIgnoredPath(rules, 'other/rust/target/x', false)).toBe(false);

    expect(isIgnoredPath(rules, 'moonbit/_build/release/x.js', false)).toBe(true);
    expect(isIgnoredPath(rules, 'moonbit/.mooncakes/foo/src/lib.mbt', false)).toBe(true);
    // 不含斜杠的模式在**该目录下任意层级**生效,但不会外溢到别的目录
    expect(isIgnoredPath(rules, 'moonbit/sub/_build/x', false)).toBe(true);
    expect(isIgnoredPath(rules, 'elsewhere/_build/x', false)).toBe(false);

    // 真正的源码照常参与同步
    expect(isIgnoredPath(rules, 'rust/src/main.rs', false)).toBe(false);
    expect(isIgnoredPath(rules, 'moonbit/main/main.mbt', false)).toBe(false);
    rmDir(dir);
  });

  it('lets a deeper .gitignore override a shallower one (git precedence)', () => {
    const dir = folder({
      '.gitignore': '*.log\n',
      'pkg/.gitignore': '!keep.log\n',
      'pkg/keep.log': 'x',
      'pkg/other.log': 'x',
    });
    const rules = parseIgnoreRules(readFolderIgnoreLines(dir, true));
    expect(isIgnoredPath(rules, 'pkg/keep.log', false)).toBe(false);
    expect(isIgnoredPath(rules, 'pkg/other.log', false)).toBe(true);
    expect(isIgnoredPath(rules, 'root.log', false)).toBe(true);
    rmDir(dir);
  });

  it('does not read .gitignore inside an ignored directory', () => {
    const dir = folder({
      '.gitignore': 'build/\n',
      'build/.gitignore': '!keep.txt\n',
      'build/keep.txt': 'x',
    });
    const rules = parseIgnoreRules(readFolderIgnoreLines(dir, true));
    expect(isIgnoredPath(rules, 'build/keep.txt', false)).toBe(true);
    rmDir(dir);
  });

  it('stays inert when the gitignore switch is off', () => {
    const dir = folder({
      'rust/.gitignore': '/target\n',
      'rust/target/x': 'x',
    });
    const rules = parseIgnoreRules(readFolderIgnoreLines(dir, false));
    expect(isIgnoredPath(rules, 'rust/target/x', false)).toBe(false);
    rmDir(dir);
  });

  it('keeps the priority order: nested gitignore below .syncxignore', () => {
    const dir = folder({
      'rust/.gitignore': '/target\n',
      'rust/target/x': 'x',
      '.syncxignore': '!rust/target/\n',
    });
    const rules = parseIgnoreRules(readFolderIgnoreLines(dir, true));
    // `.syncxignore` 最后读 => 能覆盖嵌套 .gitignore(硬忽略不在此列,另测)
    expect(isIgnoredPath(rules, 'rust/target/x', false)).toBe(false);
    rmDir(dir);
  });

  it('composeIgnoreLines includes nested rules for the editor preview', () => {
    const dir = folder({ 'crate/.gitignore': 'target/\n' });
    const lines = composeIgnoreLines(dir, true, []);
    expect(lines.some((l) => l.includes('crate'))).toBe(true);
    const rules = parseIgnoreRules(lines);
    expect(isIgnoredPath(rules, 'crate/target/x', false)).toBe(true);
    // 关掉开关:编辑器预览也应当同步关掉嵌套规则
    expect(parseIgnoreRules(composeIgnoreLines(dir, false, [])).length).toBe(
      parseIgnoreRules(builtinIgnoreLines()).length,
    );
    rmDir(dir);
  });
});
