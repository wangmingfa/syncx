import { describe, expect, it, afterEach } from 'vitest';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  existsSync,
  readdirSync,
  createWriteStream,
  renameSync,
  copyFileSync,
} from 'node:fs';
import { rmDir } from '../helpers.js';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { loadOrCreateIdentity } from '../../src/identity.js';
import { openIndexStore } from '../../src/indexstore.js';
import { hashBlock, splitIntoBlocks } from '../../src/blockstore.js';
import { folderIdFor, folderIndexPath, folderVersionsPath } from '../../src/config.js';
import { allocatePort, cleanDaemonEnv } from './ports.js';

const children: ChildProcess[] = [];

/** 停掉所有子进程并等待退出;避免进程仍持有文件导致清理竞态(ENOTEMPTY)。 */
async function stopChildren(): Promise<void> {
  await Promise.all(
    children.map(
      (child) =>
        new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) {
            resolve();
            return;
          }
          child.once('exit', () => resolve());
          child.kill('SIGTERM');
        }),
    ),
  );
  children.length = 0;
}

afterEach(async () => {
  // 等待子进程真正退出,避免旧 daemon 的优雅关闭与下一个测试的启动窗口
  // 重叠,导致扫描/同步被挤占而超时(间歇性 flaky 的根因)
  await stopChildren();
});

function waitFor(condition: () => boolean, timeoutMs = 30000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = (): void => {
      if (condition()) {
        resolve();
        return;
      }
      if (Date.now() - start > timeoutMs) {
        reject(new Error('timed out waiting for condition'));
        return;
      }
      setTimeout(check, 100);
    };
    check();
  });
}

interface DaemonSetup {
  dir: string;
  share: string;
  configPath: string;
  peerPort: number;
  controlPort: number;
  deviceId: string;
}

/** 创建 daemon 配置目录 + 预置索引条目,返回设置(不启动进程)。 */
async function setupDaemon(
  name: string,
  seedFiles: Array<{ path: string; content: Buffer }>,
): Promise<DaemonSetup> {
  const dir = mkdtempSync(join(tmpdir(), `syncx-daemon-${name}-`));
  const share = join(dir, 'share');
  mkdirSync(share, { recursive: true });

  const identity = loadOrCreateIdentity(dir);
  const index = openIndexStore(folderIndexPath(dir, 'main'));
  for (const file of seedFiles) {
    writeFileSync(join(share, file.path), file.content);
    index.saveEntry({
      path: file.path,
      version: new Map([[identity.deviceId, 1]]),
      size: file.content.length,
      deleted: false,
      // 必须按 BLOCK_SIZE 切块再算哈希:直接 hashBlock(整个文件)只在单块文件上凑巧相等,
      // 多块文件的索引会指向一个对端永远给不出的块哈希 → 传输静默卡死。
      blocks: splitIntoBlocks(file.content).map(hashBlock),
    });
  }
  index.close();

  // 并行测试文件的随机端口区间会互相碰撞,改用系统分配的临时端口
  const [peerPort, controlPort] = await Promise.all([allocatePort(), allocatePort()]);

  return {
    dir,
    share,
    configPath: join(dir, 'config.json'),
    peerPort,
    controlPort,
    deviceId: identity.deviceId,
  };
}

function startDaemon(
  setup: DaemonSetup,
  peers: string[],
  peerDeviceIds: string[],
  extraEnv: Record<string, string> = {},
  extraConfig: Record<string, unknown> = {},
): ChildProcess {
  writeFileSync(
    setup.configPath,
    JSON.stringify({
      sharedFolders: [{ id: 'main', path: setup.share, devices: peerDeviceIds }],
      peers,
      ...extraConfig,
    }),
  );

  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      'src/main.ts',
      'start',
      '--config',
      setup.configPath,
      '--port',
      String(setup.peerPort),
      '--control-port',
      String(setup.controlPort),
    ],
    { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'], env: cleanDaemonEnv(extraEnv) },
  );
  // 捕获 daemon 输出,失败时可读日志定位
  child.stdout?.pipe(createWriteStream(join(setup.dir, 'daemon.out.log')));
  child.stderr?.pipe(createWriteStream(join(setup.dir, 'daemon.err.log')));
  children.push(child);
  return child;
}

/**
 * 编辑器式的原子保存:先写临时文件再 rename 替换目标。许多编辑器(
 * vi/vim/nvim)都这样做,会替换 config.json 的 inode。配置热重载必须
 * 在 rename 后仍能触发,否则 daemon 的热重载会静默失效。
 */
function saveConfigAtomically(
  setup: DaemonSetup,
  newSharedFolders: Array<{ id: string; path: string; devices: string[] }>,
): void {
  const tmpPath = `${setup.configPath}.tmp`;
  writeFileSync(
    tmpPath,
    JSON.stringify({
      sharedFolders: newSharedFolders,
      peers: [],
    }),
  );
  renameSync(tmpPath, setup.configPath);
}

/** 读文件原文,失败返回占位串 —— 只为 dump 现场,不让二次异常盖掉原始失败。 */
function safeRead(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '(missing)';
  }
}

/** 失败时打印 daemon 日志与目录内容,辅助定位。 */
function dumpLogs(...setups: DaemonSetup[]): void {
  for (const s of setups) {
    console.log(`--- ${s.dir} share:`, readdirSync(s.share));
    for (const f of ['daemon.out.log', 'daemon.err.log']) {
      try {
        console.log(`--- ${s.dir}/${f} ---`);
        console.log(readFileSync(join(s.dir, f), 'utf8'));
      } catch {
        // no log yet
      }
    }
  }
}

/** 等待 daemon 就绪:日志出现 "syncx daemon started" 时 peer 服务已监听。 */
async function waitForDaemonReady(setup: DaemonSetup): Promise<void> {
  await waitFor(() => {
    try {
      return readFileSync(join(setup.dir, 'daemon.out.log'), 'utf8').includes(
        'syncx daemon started',
      );
    } catch {
      return false;
    }
  });
}

describe('two real daemons sync over peers config', () => {
  it(
    'propagates files in both directions between two processes',
    async () => {
      const a = await setupDaemon('a', [
        { path: 'a.txt', content: Buffer.from('content from A') },
      ]);
      const b = await setupDaemon('b', [
        { path: 'b.txt', content: Buffer.from('content from B') },
      ]);

      // 两个 daemon 互相把对方配为手动对端,并互相加入 devices 白名单
      startDaemon(a, [`ws://127.0.0.1:${b.peerPort}`], [b.deviceId]);
      // 错开启动:先等 A 就绪再起 B,避免双方同时启动互相 ECONNREFUSED
      // 后走指数退避把连接建立推到 30s 边缘(daemon 侧另有首连立即重试兜底)
      await waitForDaemonReady(a);
      startDaemon(b, [`ws://127.0.0.1:${a.peerPort}`], [a.deviceId]);

      // 双向同步:B 应收到 a.txt,A 应收到 b.txt。
      // 两个 daemon 同时启动时互相 ECONNREFUSED 后走指数退避(1s→2s→4s→8s→16s),
      // 负载高时连接建立可能被推到 30s 边缘,预算放宽到 45s
      await waitFor(() => existsSync(join(b.share, 'a.txt')), 45000);
      await waitFor(() => existsSync(join(a.share, 'b.txt')), 45000);

      expect(readFileSync(join(b.share, 'a.txt'))).toEqual(Buffer.from('content from A'));
      expect(readFileSync(join(a.share, 'b.txt'))).toEqual(Buffer.from('content from B'));

      // 先停掉 daemon 再清理临时目录,避免进程写文件导致 ENOTEMPTY
      await stopChildren();
      rmDir(a.dir);
      rmDir(b.dir);
    },
    90000,
  );

  /**
   * 同步耗时的端到端验证:真实两个 daemon、真实一次传输。
   *
   * 只验「有没有」不验「是多少」—— 数值取决于机器与调度,断言数值只会让用例变成
   * 随机失败源。这条真正钉住的是那个**区分**:
   *  - 本机扫描出的改动:记录那一刻字节还没开始动,不该有 durationMs;
   *  - 从对端接收落地:有真实的起止,必须有 durationMs。
   * 把两者混为一谈(让没有耗时的记录也显示「小于1秒」)是这个功能最容易撒的谎,
   * 而这个区分在有真实传输的场景里才验得出来 —— 纯单测只能验格式化函数。
   */
  it(
    'records a duration only for received files, never for locally detected changes',
    async () => {
      const a = await setupDaemon('a', []);
      const b = await setupDaemon('b', []);

      startDaemon(a, [`ws://127.0.0.1:${b.peerPort}`], [b.deviceId]);
      await waitForDaemonReady(a);
      startDaemon(b, [`ws://127.0.0.1:${a.peerPort}`], [a.deviceId]);

      // 第一个文件会撞上 A 的**首轮基线扫描**(空索引的第一轮只建基线、不写同步记录),
      // 所以 A 侧的本地事件要靠第二个文件拿 —— 这点踩过一次:指望第一个文件产生
      // local 事件,结果是 history 目录根本不出现。
      // 等待放宽到 45s,与同文件其它真进程用例一致:CI 上 131 个测试文件并行,
      // 双进程握手 + 索引交换 + 扫描传播被拖慢,20s 窗口实测不够
      // (2026-12-01 publish run 126166010159,本用例 20905ms 撞线)。
      // 整段包 try/catch 补失败现场 —— 本用例原先是唯一没有 dumpLogs 的,
      // 上次超时连「文件到底有没有落地、daemon 报了什么」都看不出来。
      try {
        writeFileSync(join(a.share, 'timed.txt'), 'duration me');
        await waitFor(() => existsSync(join(b.share, 'timed.txt')), 45000);
        writeFileSync(join(a.share, 'local2.txt'), 'after baseline');
        await waitFor(() => existsSync(join(b.share, 'local2.txt')), 45000);

        /**
         * 直接读 daemon 写在盘上的 JSONL,而不是调 listSyncHistory()。
         *
         * 原因不是省事,是**必须绕过缓存**:history.ts 有一张模块级 Map 按文件路径缓存
         * 已加载的事件,测试进程第一次调用时文件还不存在 → 空结果被缓存 → 之后每次轮询
         * 读到的都是那份空缓存,waitFor 必然超时(第一版就是这么挂的,加 sleep 只是碰巧
         * 让首次读落在写入之后,仍然是个随机失败的用例)。记录由另一个进程写盘,
         * 这里读盘才是诚实的断言对象。
         */
        const readHistory = (configPath: string): Array<Record<string, unknown>> => {
          const file = join(dirname(configPath), 'history', 'main.jsonl'); // 镜像 historyFileFor()
          if (!existsSync(file)) return [];
          return readFileSync(file, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((l) => JSON.parse(l) as Record<string, unknown>);
        };

        // 记录是 200ms 防抖批量落盘的,轮询等它出现在盘上
        await waitFor(() => readHistory(a.configPath).some((e) => e.path === 'local2.txt'), 10000);
        await waitFor(() => readHistory(b.configPath).some((e) => e.path === 'timed.txt'), 10000);

        // A 侧:基线之后自己盘上新增的文件 → 本机改动,记录时刻字节还没开始传,不该有耗时
        const onA = readHistory(a.configPath).find((e) => e.path === 'local2.txt');
        expect(onA?.direction).toBe('local');
        expect(onA?.durationMs).toBeUndefined();

        // B 侧:从对端接收落地 → 有真实起止,必须带耗时
        const onB = readHistory(b.configPath).find((e) => e.path === 'timed.txt');
        expect(onB?.direction).toBe('remote');
        expect(typeof onB?.durationMs).toBe('number');
        expect((onB?.durationMs as number)).toBeGreaterThanOrEqual(0);

        await stopChildren();
        rmDir(a.dir);
        rmDir(b.dir);
      } catch (error) {
        dumpLogs(a, b);
        throw error;
      }
    },
    // 内部最长 45s × 2 + 10s × 2 = 110s,用例预算须高于它,否则先被 vitest 掐断
    150000,
  );

  it(
    'propagates files created while the daemons are running',
    async () => {
      const a = await setupDaemon('a', []);
      const b = await setupDaemon('b', []);

      startDaemon(a, [`ws://127.0.0.1:${b.peerPort}`], [b.deviceId]);
      // 错开启动:先等 A 就绪再起 B,避免双方同时启动互相 ECONNREFUSED
      // 后走指数退避把连接建立推到 30s 边缘(daemon 侧另有首连立即重试兜底)
      await waitForDaemonReady(a);
      startDaemon(b, [`ws://127.0.0.1:${a.peerPort}`], [a.deviceId]);

      // 无需预留「连接建立」窗口:waitFor 文件落地本身就覆盖了握手 + 索引交换 +
      // 扫描传播的全过程(测试下扫描节奏 250ms,无须固定 sleep)
      writeFileSync(join(a.share, 'live.txt'), 'created while running');

      try {
        await waitFor(() => existsSync(join(b.share, 'live.txt')), 20000);
        console.log('[test] live.txt synced');
      } catch (error) {
        console.log('[test] waitFor failed, dumping logs');
        dumpLogs(a, b);
        throw error;
      }
      expect(readFileSync(join(b.share, 'live.txt'))).toEqual(
        Buffer.from('created while running'),
      );

      await stopChildren();
      rmDir(a.dir);
      rmDir(b.dir);
    },
    45000,
  );

  it(
    'syncs a repository whose build output lives under a nested .gitignore',
    async () => {
      // 2026-11 故障的最小复现:monorepo 把构建产物规则写在子目录 `.gitignore` 里。
      // 改前 syncx 只读共享根的 `.gitignore`,于是 `rust/target/**` 全量进索引 ——
      // 真实仓库里那是十万级条目、50MB 单帧索引,连探活都被拖死(见 ADR-0027)。
      const a = await setupDaemon('a', []);
      const b = await setupDaemon('b', []);
      mkdirSync(join(a.share, 'rust/target/debug'), { recursive: true });
      mkdirSync(join(a.share, 'rust/src'), { recursive: true });
      writeFileSync(join(a.share, 'rust/.gitignore'), '/target\n');
      writeFileSync(join(a.share, 'rust/src/main.rs'), 'fn main() {}');
      // 构建产物:内容随机,避免与源文件内容相同掩盖问题
      writeFileSync(join(a.share, 'rust/target/debug/app'), 'artifacts-'.repeat(200));

      // 分片上限调到 256B:这条用例的索引只有几百字节,默认 8MiB 时永远是单帧。
      // 压到 256B 后它必然被切成多片,于是分片发送、接收侧拼装与真实 ws 链路一起跑
      // 一遍(分片本身的正确性由 test/index-chunking.test.ts 钉住,这里要的是
      // 「这两条路径在真 daemon 上确实被走到且不互相干扰」)。
      // 注意不要用「关掉分片仍然通过」反证本用例 —— 单帧路径本来也能同步这份小索引,
      // 本用例的判据是嵌套 .gitignore(关掉它立刻红,已验证)。
      const chunked = { SYNCX_INDEX_CHUNK_BYTES: '256' };
      startDaemon(a, [`ws://127.0.0.1:${b.peerPort}`], [b.deviceId], chunked);
      await waitForDaemonReady(a);
      startDaemon(b, [`ws://127.0.0.1:${a.peerPort}`], [a.deviceId], chunked);

      try {
        await waitFor(() => existsSync(join(b.share, 'rust/src/main.rs')), 45000);
        // 再等一轮扫描,给「错误地也同步 target」留出发生的时间
        await new Promise((r) => setTimeout(r, 1500));
        expect(existsSync(join(b.share, 'rust/target'))).toBe(false);
      } catch (error) {
        dumpLogs(a, b);
        throw error;
      }

      await stopChildren();
      rmDir(a.dir);
      rmDir(b.dir);
    },
    90000,
  );

  it(
    'pauses folder sync via control api and resumes',
    async () => {
      const a = await setupDaemon('a', [
        { path: 'a.txt', content: Buffer.from('content from A') },
      ]);
      const b = await setupDaemon('b', []);

      startDaemon(a, [`ws://127.0.0.1:${b.peerPort}`], [b.deviceId]);
      await waitForDaemonReady(a);
      startDaemon(b, [`ws://127.0.0.1:${a.peerPort}`], [a.deviceId]);
      await waitFor(() => existsSync(join(b.share, 'a.txt')), 45000);

      // 通过控制 API 暂停 A 的目录:数据面停摆,连接保持在线
      await postControl(a, '/api/folders/pause', { folderId: 'main', paused: true });
      // 暂停立即落盘(config.json 的目录 paused 字段)
      const pausedConfig = JSON.parse(readFileSync(a.configPath, 'utf8')) as {
        sharedFolders: Array<{ paused?: boolean }>;
      };
      expect(pausedConfig.sharedFolders[0]?.paused).toBe(true);

      // 暂停期间 A 的新改动不应传播(约四轮扫描节奏 250ms/轮)
      writeFileSync(join(a.share, 'paused.txt'), 'written while paused');
      await new Promise((r) => setTimeout(r, 1200));
      expect(existsSync(join(b.share, 'paused.txt'))).toBe(false);
      // 控制面照常:对端连接仍在线
      const pausedStatus = await getStatus(a);
      expect(pausedStatus.devices.some((d) => d.deviceId === b.deviceId && d.online)).toBe(true);

      // 恢复后传播(含暂停期间积压的改动)
      await postControl(a, '/api/folders/pause', { folderId: 'main', paused: false });
      await waitFor(() => existsSync(join(b.share, 'paused.txt')), 45000);
      expect(readFileSync(join(b.share, 'paused.txt'))).toEqual(Buffer.from('written while paused'));

      await stopChildren();
      rmDir(a.dir);
      rmDir(b.dir);
    },
    90000,
  );

  it(
    'pauses sync globally via control api and resumes',
    async () => {
      const a = await setupDaemon('a', [
        { path: 'a.txt', content: Buffer.from('content from A') },
      ]);
      const b = await setupDaemon('b', []);

      startDaemon(a, [`ws://127.0.0.1:${b.peerPort}`], [b.deviceId]);
      await waitForDaemonReady(a);
      startDaemon(b, [`ws://127.0.0.1:${a.peerPort}`], [a.deviceId]);
      await waitFor(() => existsSync(join(b.share, 'a.txt')), 45000);

      // 全局暂停:状态接口的顶层 paused 置位,配置落盘
      await postControl(a, '/api/pause', { paused: true });
      expect((await getStatus(a)).paused).toBe(true);
      const pausedConfig = JSON.parse(readFileSync(a.configPath, 'utf8')) as { paused?: boolean };
      expect(pausedConfig.paused).toBe(true);

      // 全局暂停期间改动不传播
      writeFileSync(join(a.share, 'global-paused.txt'), 'written while globally paused');
      await new Promise((r) => setTimeout(r, 1200));
      expect(existsSync(join(b.share, 'global-paused.txt'))).toBe(false);

      // 恢复全局后传播
      await postControl(a, '/api/pause', { paused: false });
      expect((await getStatus(a)).paused).toBe(false);
      await waitFor(() => existsSync(join(b.share, 'global-paused.txt')), 45000);
      expect(readFileSync(join(b.share, 'global-paused.txt'))).toEqual(
        Buffer.from('written while globally paused'),
      );

      await stopChildren();
      rmDir(a.dir);
      rmDir(b.dir);
    },
    90000,
  );

  it(
    'keeps a file version on remote overwrite and restores it via control api',
    async () => {
      const a = await setupDaemon('a', [{ path: 'a.txt', content: Buffer.from('v1') }]);
      const b = await setupDaemon('b', []);

      startDaemon(a, [`ws://127.0.0.1:${b.peerPort}`], [b.deviceId]);
      await waitForDaemonReady(a);
      startDaemon(b, [`ws://127.0.0.1:${a.peerPort}`], [a.deviceId]);
      await waitFor(() => existsSync(join(b.share, 'a.txt')), 45000);

      // A 修改 → B 接收覆盖:B 的旧内容(v1)应自动留档为文件版本。
      // 条件函数必须容错 ENOENT:覆盖走「rename 进版本目录 → 写回」的原子窗口,
      // 轮询可能恰好撞上文件短暂不存在的一刻
      writeFileSync(join(a.share, 'a.txt'), 'v2 from A');
      await waitFor(() => {
        try {
          return readFileSync(join(b.share, 'a.txt')).toString() === 'v2 from A';
        } catch {
          return false;
        }
      }, 45000);

      // 先暂停 B 的目录同步再验版本:250ms 扫描节奏下 A↔B 会因版本向量不同而
      // 互相覆盖多轮,每轮都产生留档并修剪,版本列表不稳定、旧留档可能被裁
      await postControl(b, '/api/folders/pause', { folderId: 'main', paused: true });

      const list = await getVersions(b, 'main');
      // pause 前的窗口里 A↔B 可能互相重发几轮(版本向量不同即触发覆盖),留档份数
      // 不定;pause 后不再有新覆盖,列表稳定 —— 按内容找「v1 的 a.txt 留档」
      const bVersionsDir = folderVersionsPath(b.dir, 'main');
      const v1Backup = list.versions.find((v) => {
        try {
          return v.path === 'a.txt' && readFileSync(join(bVersionsDir, v.file)).toString() === 'v1';
        } catch {
          return false;
        }
      });
      expect(v1Backup).toBeDefined();

      // 恢复旧版本:原路径回到 v1,恢复前的 v2 也会留档一份(操作可逆,份数恰好 +1)
      await postControl(b, '/api/folders/versions/restore', { folderId: 'main', file: v1Backup!.file });
      await waitFor(() => readFileSync(join(b.share, 'a.txt')).toString() === 'v1', 20000);
      const afterRestore = await getVersions(b, 'main');
      expect(afterRestore.versions).toHaveLength(list.versions.length + 1);

      // 恢复同步:恢复产生的「本地修改」沿正常同步路径回传 A
      await postControl(b, '/api/folders/pause', { folderId: 'main', paused: false });

      // 恢复产生的「本地修改」沿正常同步路径回传 A(同样容错覆盖窗口的 ENOENT)
      await waitFor(() => {
        try {
          return readFileSync(join(a.share, 'a.txt')).toString() === 'v1';
        } catch {
          return false;
        }
      }, 45000);

      await stopChildren();
      rmDir(a.dir);
      rmDir(b.dir);
    },
    90000,
  );

  it(
    'returns to「已同步」after a local change instead of echoing indexes forever',
    async () => {
      // 2026-09-16 事故的真进程回归。双方各有对方没有的存量文件 —— 这正是回声环的
      // 燃料:任何一条增量广播里的「本机独有」都会被对端按并集语义判成「它没有」而回推。
      const a = await setupDaemon('a', [{ path: 'a-only.txt', content: Buffer.from('A v1') }]);
      const b = await setupDaemon('b', [{ path: 'b-only.txt', content: Buffer.from('B v1') }]);

      startDaemon(a, [`ws://127.0.0.1:${b.peerPort}`], [b.deviceId]);
      await waitForDaemonReady(a);
      startDaemon(b, [`ws://127.0.0.1:${a.peerPort}`], [a.deviceId]);

      // 首次全量交换:双方都拿到对方的存量文件(全量走并集语义,这一步本就该收敛)
      await waitFor(() => existsSync(join(b.share, 'a-only.txt')), 45000);
      await waitFor(() => existsSync(join(a.share, 'b-only.txt')), 45000);

      // A 侧产生一次真实改动 → 扫描器广播**增量**(生产路径:scanner → broadcastFolderUpdates)
      const changed = Buffer.from('A v2 changed');
      writeFileSync(join(a.share, 'a-only.txt'), changed);
      await waitFor(
        () =>
          existsSync(join(b.share, 'a-only.txt')) &&
          readFileSync(join(b.share, 'a-only.txt')).equals(changed),
        45000,
      );

      // 修复前:两端永久互推「对方没提到的条目」,status 里始终挂着「传输中 · 发送 N」。
      // 修复后:对端停止拉块 → 15s 租约到期 → 该目录的进度行消失,卡片回到「已同步」。
      const deadline = Date.now() + 40000;
      let aStatus: StatusResponse = { devices: [] };
      let bStatus: StatusResponse = { devices: [] };
      for (;;) {
        aStatus = await getStatus(a);
        bStatus = await getStatus(b);
        const idle =
          (aStatus.syncProgress ?? []).length === 0 && (bStatus.syncProgress ?? []).length === 0;
        if (idle || Date.now() > deadline) break;
        await new Promise((r) => setTimeout(r, 500));
      }
      expect(aStatus.syncProgress ?? []).toEqual([]);
      expect(bStatus.syncProgress ?? []).toEqual([]);

      await stopChildren();
      rmDir(a.dir);
      rmDir(b.dir);
    },
    90000,
  );

  it(
    'pushes status over /api/events without any polling',
    async () => {
      const a = await setupDaemon('a', [{ path: 'a.txt', content: Buffer.from('hello') }]);
      startDaemon(a, [], []);
      await waitForDaemonReady(a);

      // 浏览器无法给 WebSocket 设请求头,真实 Web UI 走同源 cookie;非浏览器客户端
      // 走 Bearer —— 这里用后者(前者已由 test/api-events.test.ts 覆盖)。
      const token = readFileSync(join(a.dir, 'control.token'), 'utf8').trim();
      const socket = new WebSocket(`ws://127.0.0.1:${a.controlPort}/api/events`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      type Frame = { type: string; status?: { deviceId: string; entries: number } };
      const frames: Frame[] = [];
      socket.on('message', (raw) => frames.push(JSON.parse(raw.toString('utf8')) as Frame));
      const statuses = (): Array<{ deviceId: string; entries: number }> =>
        frames.filter((f) => f.type === 'status' && f.status !== undefined).map((f) => f.status as { deviceId: string; entries: number });

      await once(socket, 'open');
      // 握手后立即收到一帧全量:界面不必等任何一次轮询就能画出来
      await waitFor(() => statuses().length > 0, 10000);
      expect(statuses()[0]?.deviceId).toBe(a.deviceId);
      expect(statuses()[0]?.entries).toBe(1);

      // 运行中新增文件 → 下一轮扫描触发通知 → 推送。
      // 全程没有任何 HTTP 请求:这就是「不再轮询」的端到端证据。
      writeFileSync(join(a.share, 'b.txt'), 'written while running');
      await waitFor(() => statuses().some((s) => s.entries === 2), 25000);

      socket.close();
      await stopChildren();
      rmDir(a.dir);
    },
    60000,
  );

  it(
    'does not sync files with a peer that is not in the devices whitelist',
    async () => {
      const a = await setupDaemon('a', [{ path: 'secret.txt', content: Buffer.from('top secret') }]);
      const b = await setupDaemon('b', []);

      // B 的白名单(devices)不含 A,且 A 不在 B 的 knownDevices → 信任模型下 A 连上 B 后
      // 不断连(否则 B 收不到 A 的配对请求、弹不出「待确认」),但文件同步被 allowed 闸门
      // 挡住,secret.txt 不应到达 B。日志应标明「已连上但未授权任何共享目录」。
      startDaemon(a, [`ws://127.0.0.1:${b.peerPort}`], [b.deviceId]);
      startDaemon(b, [`ws://127.0.0.1:${a.peerPort}`], []);

      // 条件等待代替固定 sleep,只看 B 侧日志:连接方向不定(A 先启动仍可能
      // ECONNREFUSED 后由 B 反向发现补连,此时 A 不打 outbound 日志)。B 日志出现
      // 「已连上但未授权」闸门行 + 收到 A 的目录清单(1 个文件夹),说明 A 确实
      // 有数据要传但被拒 ——「不同步」的判定才非空洞。
      const bLog = (): string => {
        try {
          return readFileSync(join(b.dir, 'daemon.out.log'), 'utf8');
        } catch {
          return '';
        }
      };
      await waitFor(() => bLog().includes('not authorized for any shared folder'), 20000);
      await waitFor(() => /folder sync list from .+: 1 folder/.test(bLog()), 20000);
      // 再给 A 约三轮扫描(测试节奏 250ms):确认「连上后扫描过、但一个字节都过不去」
      await new Promise((r) => setTimeout(r, 750));

      // 核心不变量:未授权对端拿不到任何文件内容
      expect(existsSync(join(b.share, 'secret.txt'))).toBe(false);

      const bLogText = readFileSync(join(b.dir, 'daemon.out.log'), 'utf8');
      expect(bLogText).toContain('not authorized for any shared folder');

      await stopChildren();
      rmDir(a.dir);
      rmDir(b.dir);
    },
    30000,
  );

  it(
    'propagates a deletion to the peer and persists the local tombstone',
    async () => {
      const a = await setupDaemon('a', [
        { path: 'temp.txt', content: Buffer.from('delete me') },
      ]);
      const b = await setupDaemon('b', []);

      startDaemon(a, [`ws://127.0.0.1:${b.peerPort}`], [b.deviceId]);
      // 错开启动:先等 A 就绪再起 B,避免双方同时启动互相 ECONNREFUSED
      // 后走指数退避把连接建立推到 30s 边缘(daemon 侧另有首连立即重试兜底)
      await waitForDaemonReady(a);
      startDaemon(b, [`ws://127.0.0.1:${a.peerPort}`], [a.deviceId]);

      // B 先收到 temp.txt
      await waitFor(() => existsSync(join(b.share, 'temp.txt')));
      expect(readFileSync(join(b.share, 'temp.txt'))).toEqual(Buffer.from('delete me'));

      // A 侧删除文件,等待墓碑传播到 B
      rmDir(join(a.share, 'temp.txt'));
      try {
        await waitFor(() => !existsSync(join(b.share, 'temp.txt')), 30000);
      } catch (error) {
        console.log('[test] deletion waitFor failed, dumping logs');
        dumpLogs(a, b);
        throw error;
      }

      // 停掉 daemon 后读取 A 的本地索引库,确认删除已持久化为墓碑
      // (修复前:删除只广播不落库,本地库仍记录存活条目)
      await stopChildren();
      const aIndex = openIndexStore(folderIndexPath(a.dir, 'main'));
      expect(aIndex.getEntry('temp.txt')?.deleted).toBe(true);
      aIndex.close();

      rmDir(a.dir);
      rmDir(b.dir);
    },
    45000,
  );

  it(
    'picks up a new shared folder when config.json is replaced atomically (rename-save)',
    async () => {
      const a = await setupDaemon('a', []);
      const shareB = join(a.dir, 'share-b');
      mkdirSync(shareB, { recursive: true });

      // 启动时只配 main 一个共享目录
      startDaemon(a, [], []);

      // 用编辑器式的原子保存(vi/vim/nvim 行为):先写临时文件再 rename 替换
      // 等待 daemon 就绪(日志出现 "syncx daemon started" 后 watcher 已同步注册),
      // 避免 watcher 尚未建立时 rename 事件被错过导致热重载静默失效;
      // 日志文件可能尚未创建,读取失败按未就绪处理
      await waitFor(() => {
        try {
          return readFileSync(join(a.dir, 'daemon.out.log'), 'utf8').includes(
            'syncx daemon started',
          );
        } catch {
          return false;
        }
      });
      saveConfigAtomically(a, [
        { id: 'main', path: a.share, devices: [] },
        { id: 'secondary', path: shareB, devices: [] },
      ]);

      // 热重载应触发,日志出现 "config updated: adding shared folder",并打开新索引库
      await waitFor(
        () =>
          readFileSync(join(a.dir, 'daemon.out.log'), 'utf8')
            .includes('config updated: adding shared folder'),
        25000,
      );

      // 新增目录的索引库文件被创建,说明目录已被 daemon 接管
      const configContent = JSON.parse(readFileSync(a.configPath, 'utf8')) as {
        sharedFolders: Array<{ id: string; path: string }>;
      };
      const secondaryId = configContent.sharedFolders.find((f) => f.id === 'secondary')!.path;
      const idx = openIndexStore(folderIndexPath(a.dir, folderIdFor({ id: 'secondary', path: secondaryId, devices: [] })));
      expect(idx.listEntries()).toEqual([]);
      idx.close();
      // 手改 config.json 热重载新增的目录也会被采集身份指纹:否则新目录会因「无法校验身份」
      // 退化为结构守卫(新实例索引为空,采集指纹不可能产生墓碑,是安全的)。
      // 注意指纹落在配置里,**不往共享目录写任何文件**。
      await waitFor(
        () =>
          (
            JSON.parse(readFileSync(a.configPath, 'utf8')) as {
              sharedFolders: Array<{ id: string; folderIdentity?: unknown }>;
            }
          ).sharedFolders.some((f) => f.id === 'secondary' && f.folderIdentity !== undefined),
        5000,
      );
      expect(existsSync(join(secondaryId, '.syncx-folder'))).toBe(false);

      await stopChildren();
      rmDir(a.dir);
    },
    45000,
  );
});

/* ==================== 对端版本可见性回归(peerInfo 解耦书签会话) ==================== */

interface StatusDevice {
  deviceId: string;
  online: boolean;
  version?: string;
  hostname?: string;
  /** 对端 hello 宣告的 process.platform;旧版本对端不发则缺省。 */
  platform?: string;
}
interface StatusResponse {
  devices: StatusDevice[];
  /** 仅含非零进度的目录(卡片据此显示「传输中」);全部静置时为空数组。 */
  syncProgress?: Array<{ folder: string; pending: number; sending: number; receiving: number }>;
  /** 全局暂停同步开关(未暂停时为 false)。 */
  paused?: boolean;
  /** 目录列表(需要其中的 id / paused 字段验证「手动暂停优先于放行」)。 */
  folders?: Array<{ id?: string; path: string; paused?: boolean }>;
  /** 每目录的时段结论(key = folderId)。 */
  scheduleStates?: Record<string, { inside: boolean; overridden?: boolean; blockedBy?: string }>;
  /** 顶部横幅状态。 */
  scheduleBanner?: { visible: boolean; blockedBySchedule: number; total: number; overrideUntil?: number };
}

/** 携带落盘令牌调用 daemon 控制 API 的 POST 端点(JSON body)。 */
async function postControl(setup: DaemonSetup, path: string, body: unknown): Promise<void> {
  const token = readFileSync(join(setup.dir, 'control.token'), 'utf8').trim();
  const res = await fetch(`http://127.0.0.1:${setup.controlPort}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`POST ${path} returned ${res.status}: ${await res.text()}`);
}

/** 携带落盘令牌读取 daemon 控制 API 的某目录文件版本列表。 */
async function getVersions(
  setup: DaemonSetup,
  folderId: string,
): Promise<{ versions: Array<{ file: string; path: string; size: number; mtime: number }> }> {
  const token = readFileSync(join(setup.dir, 'control.token'), 'utf8').trim();
  const res = await fetch(
    `http://127.0.0.1:${setup.controlPort}/api/folders/versions?folderId=${encodeURIComponent(folderId)}`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  if (!res.ok) throw new Error(`GET /api/folders/versions returned ${res.status}: ${await res.text()}`);
  return (await res.json()) as { versions: Array<{ file: string; path: string; size: number; mtime: number }> };
}

/** 携带落盘令牌读取 daemon 控制 API 的 /api/status(dev 运行态 version 为 'dev')。 */
async function getStatus(setup: DaemonSetup): Promise<StatusResponse> {
  const token = readFileSync(join(setup.dir, 'control.token'), 'utf8').trim();
  const res = await fetch(`http://127.0.0.1:${setup.controlPort}/api/status`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`GET /api/status returned ${res.status}: ${await res.text()}`);
  return (await res.json()) as StatusResponse;
}

function findDevice(status: StatusResponse, deviceId: string): StatusDevice | undefined {
  return status.devices.find((d) => d.deviceId === deviceId);
}

/** 等待某 daemon 的 status 中,目标对端既在线又带上了版本(握手 hello 已抵达)。 */
async function waitForPeerVersionReady(
  observer: DaemonSetup,
  peerDeviceId: string,
  timeoutMs = 45000,
): Promise<StatusDevice> {
  const start = Date.now();
  let last: StatusDevice | undefined;
  for (;;) {
    try {
      const status = await getStatus(observer);
      last = findDevice(status, peerDeviceId);
      if (last && last.online && typeof last.version === 'string' && last.version.length > 0) {
        return last;
      }
    } catch {
      // daemon 尚未就绪 / 临时错误:继续等
    }
    if (Date.now() - start > timeoutMs) {
      throw new Error(
        `timed out waiting for ${peerDeviceId} version on ${observer.dir}; last=${JSON.stringify(last)}`,
      );
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}

describe('peer version visibility under dual connections (peerInfo regression)', () => {
  it(
    'shows the peer version on BOTH sides after a mutual (dual) connection',
    async () => {
      // A 与 C 互为手动对端(devices 互列):双方各主动拨号对方 → 双连接(每条方向 2 个会话)。
      // 回归点:对端版本按 deviceId 存于 peerInfo,而非按「书签会话」;双连接 / 重连 /
      // 书签迁移等拓扑抖动下,设备卡的对端版本不应偶发「未知」。
      const a = await setupDaemon('a', []);
      const c = await setupDaemon('c', []);

      startDaemon(a, [`ws://127.0.0.1:${c.peerPort}`], [c.deviceId]);
      await waitForDaemonReady(a);
      startDaemon(c, [`ws://127.0.0.1:${a.peerPort}`], [a.deviceId]);

      const aSeesC = await waitForPeerVersionReady(a, c.deviceId);
      const cSeesA = await waitForPeerVersionReady(c, a.deviceId);

      // 核心不变量:双连接下,两侧都能看到对方的运行版本(不再「版本未知」)
      expect(typeof aSeesC.version).toBe('string');
      expect(aSeesC.version!.length).toBeGreaterThan(0);
      expect(typeof cSeesA.version).toBe('string');
      expect(cSeesA.version!.length).toBeGreaterThan(0);
      // 主机名也应随 hello 一起可靠下发
      expect(typeof aSeesC.hostname).toBe('string');
      // 运行平台走同一条路:设备卡的操作系统图标读 device.platform,
      // 这条字段若在双连接下偶发丢失,图标会永久退化成字母头像且没有别的征兆。
      expect(typeof aSeesC.platform).toBe('string');
      expect(typeof cSeesA.platform).toBe('string');

      await stopChildren();
      rmDir(a.dir);
      rmDir(c.dir);
    },
    90000,
  );

  it(
    'keeps showing the peer version after the peer is restarted (reconnect + bookmark migration)',
    async () => {
      // 更贴近用户报告的三设备拓扑:A 同时与 B、C 配对(A 是观察者,老版本里只有它偶发
      // 「版本未知」)。本用例断言:即便 C 重启导致 A 与 C 之间的书签会话迁移 / 重连,
      // A 仍能稳定看到 B 与 C 的版本,不再退化成「未知」。
      const a = await setupDaemon('a', []);
      const b = await setupDaemon('b', []);
      const c = await setupDaemon('c', []);

      startDaemon(a, [`ws://127.0.0.1:${b.peerPort}`, `ws://127.0.0.1:${c.peerPort}`], [b.deviceId, c.deviceId]);
      await waitForDaemonReady(a);
      startDaemon(b, [`ws://127.0.0.1:${a.peerPort}`], [a.deviceId]);
      startDaemon(c, [`ws://127.0.0.1:${a.peerPort}`], [a.deviceId]);

      const aSeesB = await waitForPeerVersionReady(a, b.deviceId);
      const aSeesC = await waitForPeerVersionReady(a, c.deviceId);
      expect(aSeesB.version!.length).toBeGreaterThan(0);
      expect(aSeesC.version!.length).toBeGreaterThan(0);

      // 让 C 重启:A 与 C 的会话断开 → 书签迁移 / 出站重连,C 重新上线后 hello 重发。
      // 重启后 A 仍应稳定看到 C 的版本(peerInfo 按 deviceId 缓存,与书签会话解耦)。
      const cChild = children[children.length - 1];
      if (!cChild) throw new Error('expected a running C daemon');
      cChild.kill('SIGTERM');
      await new Promise((r) => cChild.once('exit', () => r(null)));

      // 重新配置并启动 C(沿用同一身份目录,deviceId 不变)
      startDaemon(c, [`ws://127.0.0.1:${a.peerPort}`], [a.deviceId]);
      const aSeesCAgain = await waitForPeerVersionReady(a, c.deviceId);
      expect(aSeesCAgain.online).toBe(true);
      expect(aSeesCAgain.version!.length).toBeGreaterThan(0);
      // B 全程未动,A 看到 B 的版本应始终稳定
      const aSeesBStill = await getStatus(a);
      expect(findDevice(aSeesBStill, b.deviceId)?.version?.length).toBeGreaterThan(0);

      await stopChildren();
      rmDir(a.dir);
      rmDir(b.dir);
      rmDir(c.dir);
    },
    120000,
  );
});

/* ==================== 对比弹窗:图片预览 ==================== */

/** 真实可解码的 1×1 纯色 PNG(测试只关心字节能原样往返,不关心画面)。 */
const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mO4o6HxHwAFPAIs0Zo91QAAAABJRU5ErkJggg==',
  'base64',
);

interface CompareSide {
  exists: boolean;
  text?: string;
  size?: number;
  binary?: boolean;
  tooLarge?: boolean;
  image?: { mime: string; data: string };
  error?: string;
}

interface ComparePair {
  local: CompareSide;
  remote: CompareSide;
}

/** 携带落盘令牌索取「同一个文件的两侧状态」(对比弹窗的数据源)。 */
async function getFilePair(
  setup: DaemonSetup,
  folderId: string,
  deviceId: string,
  filePath: string,
): Promise<ComparePair> {
  const token = readFileSync(join(setup.dir, 'control.token'), 'utf8').trim();
  const res = await fetch(
    `http://127.0.0.1:${setup.controlPort}/api/folders/file?folderId=${folderId}` +
      `&device=${encodeURIComponent(deviceId)}&path=${encodeURIComponent(filePath)}`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  if (!res.ok) {
    throw new Error(`GET /api/folders/file returned ${res.status}: ${await res.text()}`);
  }
  return (await res.json()) as ComparePair;
}

describe('initial index exchange: fingerprint skip + reconnect log separation', () => {
  function daemonLog(setup: DaemonSetup): string {
    try {
      return readFileSync(join(setup.dir, 'daemon.out.log'), 'utf8');
    } catch {
      return '';
    }
  }

  it(
    'skips the full index swap on fingerprint match after content converged, and logs dial failures / session closes separately',
    async () => {
      // 场景:两侧内容收敛后(第一次全量同步完成),断开重连。第二次会话建立时
      // 两侧索引相等,应各自回指纹 ack、把数百 KB 的全量互换省掉(日志留痕);
      // 同时「会话断开」与「拨号失败」必须是两种日志行 —— 以前都记成
      // disconnected,关 WiFi 的常态拨号失败看起来像事故。
      const content = Buffer.from('fingerprint skip fixture');
      const a = await setupDaemon('a', [{ path: 'doc.txt', content }]);
      const b = await setupDaemon('b', []);

      // 失败时打印双方 daemon 日志:慢机超时无法本地复现,CI 日志是唯一定位手段
      try {
        // 先起 B 再起 A:A 的首轮拨号就能连上,避免「启动期拨号失败」混进断言
        const bChild = startDaemon(b, [`ws://127.0.0.1:${a.peerPort}`], [a.deviceId]);
        await waitForDaemonReady(b);
        startDaemon(a, [`ws://127.0.0.1:${b.peerPort}`], [b.deviceId]);
        await waitForDaemonReady(a);

      // 等 B 把文件真正拉下来(首轮:指纹不一致 → request → 全量 → 供块)
      await waitFor(() => existsSync(join(b.share, 'doc.txt')), 60_000);
      await waitFor(() => {
        const log = daemonLog(a);
        return log.includes('folder sync list') && daemonLog(b).includes('folder sync list');
      }, 60_000);

      // 杀掉 B:A 应记「session closed」;随后的重连拨不通,应记「dial to ... failed」
      bChild.kill('SIGTERM');
      await new Promise((r) => bChild.once('exit', () => r(null)));
      await waitFor(() => daemonLog(a).includes('session closed; reconnecting'), 60_000);
      await waitFor(() => /dial to .* failed: .*(ECONNREFUSED|ECONNRESET)/.test(daemonLog(a)), 60_000);

      // 重启 B(同目录同端口,索引从盘上恢复):两侧索引相等 → 双方都应记「指纹一致跳过」。
      // 等待放宽到 60s:杀 B 后 A 会按退避节奏重连拨不通的地址,B 重启主动拨 A 才建起
      // 第二条会话 —— 真实双进程 + 断连退避在 CI 慢机上 30s 窗口不够(2026-11-10 实测)。
      startDaemon(b, [`ws://127.0.0.1:${a.peerPort}`], [a.deviceId]);
      await waitFor(
        () =>
          daemonLog(a).includes('initial index exchange skipped (fingerprint match)') &&
          daemonLog(b).includes('initial index exchange skipped (fingerprint match)'),
        60_000,
      );

        await stopChildren();
        rmDir(a.dir);
        rmDir(b.dir);
      } catch (error) {
        dumpLogs(a, b);
        throw error;
      }
    },
    120_000,
  );
});

describe('learned peer address bookkeeping (stale replacement + self identity)', () => {
  function logOf(setup: DaemonSetup): string {
    try {
      return readFileSync(join(setup.dir, 'daemon.out.log'), 'utf8');
    } catch {
      return '';
    }
  }

  function peersOf(setup: DaemonSetup): string[] {
    return (JSON.parse(readFileSync(setup.configPath, 'utf8')) as { peers: string[] }).peers;
  }

  it(
    'drops the previously learned address when the same device re-appears on a new port',
    async () => {
      // 场景:手机开关 WiFi / DHCP 换 IP。反向发现学到新地址时,必须把本机**先前为同一
      // deviceId 写过**的那条摘掉 —— 否则 config.peers 里逐月堆积拨不通的僵尸条目,
      // 每条都白占一轮重连退避(排查移动端耗电时实测某台机留着三个历史地址)。
      const a = await setupDaemon('a', []);
      const b1 = await setupDaemon('b1', []);
      // 同一身份换端口 = 同一台设备换了可达地址(deviceId 派生自 device.key)
      const b2 = await setupDaemon('b2', []);
      copyFileSync(join(b1.dir, 'device.key'), join(b2.dir, 'device.key'));

      try {
        startDaemon(a, [`ws://127.0.0.1:${b1.peerPort}`], [b1.deviceId]);
        await waitForDaemonReady(a);
        const c1 = startDaemon(b1, [`ws://127.0.0.1:${a.peerPort}`], [a.deviceId]);
        await waitFor(() => logOf(a).includes(`learned peer ${b1.deviceId}`));
        // 先等配置里可见再断言:代码里落盘在前、日志在后(6da24c5),但 CI 慢机上仍
        // 实测到「日志已出现、读配置却没有」的一帧(run 125609114237,2026-11-30)。
        // 与下方 b2 段同一手法:可见性交给 waitFor,断言只负责「最终必须成立」。
        await waitFor(() => peersOf(a).some((p) => p.endsWith(`:${b1.peerPort}`)));

        c1.kill('SIGTERM');
        await new Promise((r) => c1.once('exit', () => r(null)));

        const c2 = startDaemon(b2, [`ws://127.0.0.1:${a.peerPort}`], [a.deviceId]);
        await waitFor(() => logOf(a).includes(`dropped stale ws://127.0.0.1:${b1.peerPort}`));
        await waitFor(() => peersOf(a).some((p) => p.endsWith(`:${b2.peerPort}`)));
        expect(peersOf(a).some((p) => p.endsWith(`:${b1.peerPort}`))).toBe(false);

        c2.kill('SIGTERM');
        await stopChildren();
        rmDir(a.dir);
        rmDir(b1.dir);
        rmDir(b2.dir);
      } catch (error) {
        // 现场三件套:两侧 daemon 日志 + a 的 config.json 原文 —— 没有最后这条,
        // 「日志说学到了、配置里却没有」的争议只能靠猜(2026-11-30 CI 即缺此证据)
        console.log(`--- a config ---\n${safeRead(a.configPath)}`);
        dumpLogs(a, b1, b2);
        throw error;
      }
    },
    60000,
  );

  it(
    'keeps the user-configured address when an inbound peer announces a different port (NAT/port-forward)',
    async () => {
      // 场景:对端在 NAT 后面,局域网只能经宿主端口转发到达,对端在 kx 里宣告的却是它
      // 自己的监听端口(内部端口)。宣告值不能覆盖用户在 knownDevices 里配的地址,也不能
      // 写进 peers —— 否则重启/重连会去拨一个外面不通的端口(2026-11-27 fedora 虚拟机实测:
      // 主拨 12222,入站学到 22000)。
      const b1 = await setupDaemon('b1', []);
      const b2 = await setupDaemon('b2', []);
      const a = await setupDaemon('a', []);
      // 同一身份换端口 = 同一台设备从「另一个源端口」入站(模拟对端宣告内部端口)
      copyFileSync(join(b1.dir, 'device.key'), join(b2.dir, 'device.key'));
      const configured = `ws://127.0.0.1:${b1.peerPort}`;

      // 先起 b1,让 a 启动时的主拨一定能成功(配置地址在用)
      const c1 = startDaemon(b1, [`ws://127.0.0.1:${a.peerPort}`], [a.deviceId]);
      await waitForDaemonReady(b1);
      startDaemon(a, [configured], [b1.deviceId], {}, {
        knownDevices: [{ id: b1.deviceId, address: configured }],
      });
      await waitForDaemonReady(a);
      await waitFor(() => logOf(a).includes(`connected to configured peer ${b1.deviceId}`));

      c1.kill('SIGTERM');
      await new Promise((r) => c1.once('exit', () => r(null)));

      // 同身份对端换端口入站:宣告地址与配置地址不同 → 配置优先,宣告值既不采纳也不落盘
      const c2 = startDaemon(b2, [`ws://127.0.0.1:${a.peerPort}`], [a.deviceId]);
      await waitFor(() => logOf(a).includes('keep configured address'));
      expect(peersOf(a)).toEqual([configured]);
      expect(peersOf(a).some((p) => p.endsWith(`:${b2.peerPort}`))).toBe(false);
      const known = (
        JSON.parse(readFileSync(a.configPath, 'utf8')) as {
          knownDevices: Array<{ id: string; address?: string }>;
        }
      ).knownDevices;
      expect(known.find((d) => d.id === b1.deviceId)?.address).toBe(configured);

      c2.kill('SIGTERM');
      await stopChildren();
      rmDir(a.dir);
      rmDir(b1.dir);
      rmDir(b2.dir);
    },
    60000,
  );

  it(
    'refuses a connection presenting our own device id and does not persist its address',
    async () => {
      // 两份安装共用了同一把 device.key(整目录拷贝配置所致):它们会互相拨号,旧版留成
      // 「在线却不同步」的控制面自指会话(实测某台机为此刷了 2354 条自己的目录清单)。
      // 现在:明确拒掉、记一行 warn,且不再把对方的地址写进本机 peers。
      const a = await setupDaemon('a', []);
      const twin = await setupDaemon('twin', []);
      copyFileSync(join(a.dir, 'device.key'), join(twin.dir, 'device.key'));

      startDaemon(a, [], []);
      await waitForDaemonReady(a);
      startDaemon(twin, [`ws://127.0.0.1:${a.peerPort}`], [a.deviceId]);

      await waitFor(() => logOf(a).includes('same device id as this install'));
      expect(peersOf(a)).toEqual([]);

      await stopChildren();
      rmDir(a.dir);
      rmDir(twin.dir);
    },
    60000,
  );
});

describe('global schedule gate, banner and temporary override', () => {
  /** 一个「不含当前时刻」的全局窗口:此刻 2 小时后才开的 30 分钟窗口。 */
  function windowExcludingNow(): { from: number; to: number } {
    const now = new Date();
    const mins = now.getHours() * 60 + now.getMinutes();
    const start = (mins + 120) % 1440;
    return { from: start, to: (start + 30) % 1440 };
  }

  /** 异步轮询状态直到满足条件(waitFor 是同步谓词,这里要发请求)。 */
  async function waitStatus(
    setup: DaemonSetup,
    predicate: (s: StatusResponse) => boolean,
    timeoutMs = 20000,
  ): Promise<StatusResponse> {
    const start = Date.now();
    for (;;) {
      const s = await getStatus(setup);
      if (predicate(s)) return s;
      if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for status condition');
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  it(
    'global window gates every folder, the banner explains it, and an override reopens the data plane',
    async () => {
      const a = await setupDaemon('a', [{ path: 'doc.txt', content: Buffer.from('schedule gate') }]);
      const b = await setupDaemon('b', []);
      startDaemon(b, [`ws://127.0.0.1:${a.peerPort}`], [a.deviceId]);
      await waitForDaemonReady(b);
      startDaemon(a, [`ws://127.0.0.1:${b.peerPort}`], [b.deviceId]);
      await waitForDaemonReady(a);
      await waitFor(() => existsSync(join(b.share, 'doc.txt')));

      const folderKeyOf = (s: StatusResponse): string => Object.keys(s.scheduleStates ?? {})[0] ?? '';

      // 装上不含此刻的全局窗口 → 目录被判「窗口外」,横幅出现且点名是全局挡的
      const w = windowExcludingNow();
      await postControl(a, '/api/settings', { syncSchedule: [{ days: { kind: 'any' }, windows: [w] }] });
      const blocked = await waitStatus(a, (s) => Object.values(s.scheduleStates ?? {}).every((v) => v.inside === false));
      expect(blocked.scheduleBanner?.visible).toBe(true);
      expect(blocked.scheduleBanner?.blockedBySchedule).toBe(1);
      expect(blocked.scheduleStates?.[folderKeyOf(blocked)]?.blockedBy).toBe('global');

      // 临时放行:同时解开全局与目录两层;横幅保留(带倒计时与取消入口)
      await postControl(a, '/api/schedule/override', { minutes: 30 });
      const released = await waitStatus(a, (s) => Object.values(s.scheduleStates ?? {}).every((v) => v.inside === true));
      expect(released.scheduleStates?.[folderKeyOf(released)]?.overridden).toBe(true);
      expect((released.scheduleBanner?.overrideUntil ?? 0)).toBeGreaterThan(Date.now());
      expect(released.scheduleBanner?.visible).toBe(true);

      // 取消放行 → 立刻回到窗口外
      await postControl(a, '/api/schedule/override', { minutes: 0 });
      const reblocked = await waitStatus(a, (s) => Object.values(s.scheduleStates ?? {}).every((v) => v.inside === false));
      expect(reblocked.scheduleBanner?.overrideUntil).toBeUndefined();

      // 手动暂停与时段互不覆盖。先只手动暂停(不放行):目录确实不活动,但横幅不该把
      // 这件事说成「因时段而停」—— blockedBySchedule 为 0,visible 也就该是 false
      await postControl(a, '/api/folders/pause', { folderId: reblocked.folders?.[0]?.id ?? '', paused: true });
      const manual = await waitStatus(a, (s) => s.folders?.[0]?.paused === true);
      expect(manual.scheduleBanner?.visible).toBe(false);
      expect(manual.scheduleBanner?.blockedBySchedule).toBe(0);

      // 再放行:时段这一层解开,但目录的手动暂停仍压着 —— 放行不越过用户明确的「不要同步」
      await postControl(a, '/api/schedule/override', { minutes: 30 });
      const both = await waitStatus(a, (s) => Object.values(s.scheduleStates ?? {}).some((v) => v.overridden === true));
      expect(both.folders?.[0]?.paused).toBe(true);
      // 横幅此刻留着只是因为「放行中」要显示倒计时与取消,而不是因为时段挡住了什么
      expect(both.scheduleBanner?.visible).toBe(true);
      expect(both.scheduleBanner?.blockedBySchedule).toBe(0);
      await postControl(a, '/api/schedule/override', { minutes: 0 });

      await stopChildren();
      rmDir(a.dir);
      rmDir(b.dir);
    },
    90000,
  );
});

describe('file compare:图片预览', () => {
  it(
    '图片两侧都带回 MIME 与 base64;体积上限按类型分档(3 MiB 的图可预览,同样大的非图片降级)',
    async () => {
      // 两个同名不同后缀、同为 3 MiB 的文件,用来把「按类型分档」这条规则钉住:
      // 文本上限 2 MiB 会让它们都读不了,图片上限 8 MiB 只放行 .png 那个。
      const bigPng = Buffer.concat([PNG_1PX, Buffer.alloc(3 * 1024 * 1024, 0x41)]);
      const bigBin = Buffer.alloc(3 * 1024 * 1024, 0x42);

      const a = await setupDaemon('a', [
        { path: 'pic.png', content: PNG_1PX },
        { path: 'big.png', content: bigPng },
        { path: 'big.bin', content: bigBin },
      ]);
      const b = await setupDaemon('b', []);

      startDaemon(a, [`ws://127.0.0.1:${b.peerPort}`], [b.deviceId]);
      await waitForDaemonReady(a);
      startDaemon(b, [`ws://127.0.0.1:${a.peerPort}`], [a.deviceId]);

      // 先让 B 真拿到这三个文件:对端必须「索引里有、盘上也有」才给得出内容
      try {
        await waitFor(
          () =>
            ['pic.png', 'big.png', 'big.bin'].every((f) => existsSync(join(b.share, f))),
          60000,
        );
      } catch (error) {
        dumpLogs(a, b);
        throw error;
      }

      // ---- 小图:两侧都给 MIME + base64,且 base64 解回来就是原字节 ----
      const pic = await getFilePair(a, 'main', b.deviceId, 'pic.png');
      expect(pic.local.image?.mime).toBe('image/png');
      expect(pic.remote.image?.mime).toBe('image/png');
      expect(Buffer.from(pic.local.image!.data, 'base64').equals(PNG_1PX)).toBe(true);
      expect(Buffer.from(pic.remote.image!.data, 'base64').equals(PNG_1PX)).toBe(true);
      // 图片就是二进制:text 不给(前端据此走「看图」而不是「逐行」)
      expect(pic.local.binary).toBe(true);
      expect(pic.local.text).toBeUndefined();
      expect(pic.local.tooLarge).toBeUndefined();
      expect(pic.local.size).toBe(PNG_1PX.length);

      // 反方向也成立:B 读 A 的图片
      const picFromB = await getFilePair(b, 'main', a.deviceId, 'pic.png');
      expect(picFromB.local.image?.mime).toBe('image/png');
      expect(picFromB.remote.image?.mime).toBe('image/png');

      // ---- 3 MiB 的 png:超过文本上限、仍在图片上限内 → 照样预览(本 ADR 的行为变更点) ----
      const big = await getFilePair(a, 'main', b.deviceId, 'big.png');
      expect(big.local.size).toBe(bigPng.length);
      expect(big.local.size!).toBeGreaterThan(2 * 1024 * 1024);
      expect(big.local.tooLarge).toBeUndefined();
      expect(big.local.image?.mime).toBe('image/png');
      expect(big.remote.image?.mime).toBe('image/png');
      expect(big.remote.size).toBe(bigPng.length);
      // 对端回传的字节与来源侧一致(3 MiB 的 base64 也一路带回来了,没被上限截断)
      expect(big.remote.image?.data).toBe(big.local.image?.data);

      // ---- 同样大的非图片:仍按文本上限降级为「整文件覆盖」,一个字节都不回传 ----
      const bin = await getFilePair(a, 'main', b.deviceId, 'big.bin');
      expect(bin.local.size).toBe(bigBin.length);
      expect(bin.local.tooLarge).toBe(true);
      expect(bin.local.image).toBeUndefined();
      expect(bin.local.text).toBeUndefined();

      await stopChildren();
      rmDir(a.dir);
      rmDir(b.dir);
    },
    120000,
  );
});

