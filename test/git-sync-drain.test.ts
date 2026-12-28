import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import { loadOrCreateIdentity } from '../src/identity.js';
import { readFolderIdentity } from '../src/folder-identity.js';
import type { SharedFolderConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { hashBlock, splitIntoBlocks } from '../src/blockstore.js';
import type { IndexEntry } from '../src/index.js';
import { createVersionVector } from '../src/version.js';
import type { ControlMessage } from '../src/net/wire.js';
import type { SyncPeer } from '../src/peer.js';
import { SyncSessionManager } from '../src/session-manager.js';
import { rmDir } from './helpers.js';

/**
 * Git 提交同步的「台账排空后结算」与「向其余对端中继」。
 *
 * 提交通知从控制面来,文件内容却要经数据面拉块才落盘 —— 收到通知就立刻
 * git add -A 定格的是半套文件,而且基线已推进、永远不会再有通知来纠正。
 * 所以通知只入队,由 flushPendingGitNotify 在每轮扫描末尾等 receiveLedger
 * 排空后再提交;超时兜底照旧提交(保留活性)。工作树干净则跳过提交,但
 * 基线必须推进到当前 HEAD,否则下一轮「新提交检测」会把它当成待广播的提交。
 *
 * 真正落了提交之后,这条通知会原样中继给本机该目录的其余对端(排除来源),
 * 链式拓扑 A—B—C 的末端才不至于一直接不到提交;skip 分支与 receive 模式都不转发。
 *
 * 两份台账(中继 `gitRelayPending`、本机出站广播 `gitBroadcastPending`)都按**投递回执**
 * 销账:接收方处理到通知即回 git-commit-ack(回给这一跳,不是最初提交者),发送端收到
 * 回执才算这一笔完成。写成功却没回执的设备重发到上限自动放弃(旧版本对端不认识该 kind),
 * 离线的设备不计数、账一直记着 —— 它回来时补投,这正是「内容同步了、提交却少一笔」的解药。
 * 台账同时落盘:中间设备在投出去之前重启,这一跳照样补得回。
 */

function gitAvailable(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore', timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

const HAS_GIT = gitAvailable();

function git(repoPath: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd: repoPath,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initRepo(repoPath: string): string {
  git(repoPath, ['init', '-q']);
  git(repoPath, ['config', 'user.name', 'syncx-test']);
  git(repoPath, ['config', 'user.email', 'syncx-test@example.com']);
  git(repoPath, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(repoPath, 'README.md'), '# git-sync drain fixture\n');
  git(repoPath, ['add', '-A']);
  git(repoPath, ['commit', '-qm', 'chore: 初始提交']);
  return git(repoPath, ['rev-parse', 'HEAD']);
}

function commitCount(repoPath: string): number {
  return Number(git(repoPath, ['rev-list', '--count', 'HEAD']));
}

type NotifyMsg = Extract<ControlMessage, { kind: 'git-commit-notify' }>;

/** 测试视角的内部接口:TS 的 private 只在编译期生效,测试按结构类型触达。 */
interface Internals {
  onGitCommitNotify(msg: NotifyMsg, hopDeviceId?: string): void;
  onControl(msg: ControlMessage, hopDeviceId: string): void;
  flushPendingGitNotify(): Promise<void>;
  checkGitCommits(): Promise<void>;
  refreshGitBadges(): Promise<void>;
  sendControlTo(deviceId: string, msg: ControlMessage): boolean;
}

const cleanupDirs: string[] = [];

function boot(
  mode: 'off' | 'send' | 'receive' | 'full',
  devices = ['PEER000001'],
  extraPlainFolders: string[] = [],
): { dir: string; share: string; manager: SyncSessionManager; folder: NonNullable<SyncSessionManager['folderStates'][number]>; base: string } {
  const dir = mkdtempSync(join(tmpdir(), 'syncx-gitsync-drain-'));
  const share = join(dir, 'share');
  mkdirSync(share, { recursive: true });
  const base = initRepo(share);
  const identity = loadOrCreateIdentity(dir);
  const configPath = join(dir, 'config.json');
  // extraPlainFolders:再挂若干「非 git 仓库」共享目录(传入的名字即 dir 下的子目录名)。
  const sharedFolders = [
    { id: 'main', path: share, devices, gitSync: mode },
    ...extraPlainFolders.map((name) => {
      const plainPath = join(dir, name);
      mkdirSync(plainPath, { recursive: true });
      return { id: name, path: plainPath, devices, gitSync: 'off' as const };
    }),
  ];
  writeFileSync(configPath, JSON.stringify({ sharedFolders, knownDevices: [], peers: [] }));
  const manager = new SyncSessionManager(
    { identity, configPath, configDir: dir, peerPort: 0, logger: createLogger(undefined) },
    sharedFolders,
  );
  const folder = manager.folderStates[0];
  if (!folder) throw new Error('folder state missing');
  cleanupDirs.push(dir);
  return { dir, share, manager, folder, base };
}

afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) {
    rmDir(dir);
  }
});

/**
 * 关一个 manager 的正确顺序:先把在途扫描排空,再 close()。
 *
 * close() 是同步的,也不会等 runScan —— 扫描进行中关掉,索引库(sqlite)句柄就还攥着
 * 临时目录,Windows 上 afterEach 的 rmDir 直接 EPERM(macOS/Linux 不锁,所以这条只在
 * 那边红)。而 `await runScan()` 单独用也不够:它在已有扫描在跑时只置一个 scanQueued
 * 就立刻返回(见其重入注释),所以要先让出一格真实时间、再 await 一轮。同款处理见
 * test/folder-identity.test.ts 的收尾。
 */
async function shutdown(manager: SyncSessionManager): Promise<void> {
  await new Promise((r) => setTimeout(r, 250));
  await manager.runScan();
  manager.close();
}

function notify(hash: string, message = 'feat: 远端提交', changedFiles: string[] = ['a.txt']): NotifyMsg {
  return {
    kind: 'git-commit-notify',
    fromDeviceId: 'PEER000001',
    folderId: 'main',
    commitHash: hash,
    commitMessage: message,
    changedFiles,
    parentHash: '0'.repeat(40),
  };
}

/** 按内容构造活条目(块哈希与 content 逐块一致),供「索引声明的内容」与盘上字节比对。 */
function entryFor(rel: string, content: string): IndexEntry {
  const data = Buffer.from(content, 'utf8');
  return {
    path: rel,
    version: createVersionVector(),
    size: data.length,
    deleted: false,
    blocks: splitIntoBlocks(data).map(hashBlock),
  };
}

/** 墓碑条目:索引已标记删除、块列表为空(与接收侧落墓碑同形)。 */
function tombstoneEntry(rel: string): IndexEntry {
  return { path: rel, version: createVersionVector(), size: 0, deleted: true, blocks: [] };
}

type FolderStateOfTest = NonNullable<SyncSessionManager['folderStates'][number]>;

/**
 * 模拟「内容已经数据面落地」:写盘 + 写本机索引条目。真实链路里接收侧落地即
 * localIndex.set(见 peer.ts),两者必然同时在;只写盘不写索引对应的是「用户本机
 * 的新文件」,结算的内容对齐判据(workTreeContentAligned)会把它当未对齐挡在
 * 镜像提交之外 —— 测试里想表达「对端内容已到」,必须用这个助手。
 */
function land(folder: FolderStateOfTest, share: string, rel: string, content: string): void {
  writeFileSync(join(share, rel), content);
  folder.localIndex.set(rel, entryFor(rel, content));
}

/** 从磁盘配置里读某目录的待投递台账(验证「内存与配置同值」这条不变量)。 */
function pendingOnDisk(dir: string, field: 'gitRelayPending' | 'gitBroadcastPending'): Record<string, unknown> | undefined {
  const config = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')) as {
    sharedFolders?: Array<{ id?: string } & Partial<Record<typeof field, Record<string, unknown>>>>;
  };
  return config.sharedFolders?.find((f) => f.id === 'main')?.[field];
}

const relayOnDisk = (dir: string) => pendingOnDisk(dir, 'gitRelayPending');
const broadcastOnDisk = (dir: string) => pendingOnDisk(dir, 'gitBroadcastPending');

/** 接收方处理到通知后回给发送方的投递回执(它署自己的 id,发送方按它匹配台账目标)。 */
function ackOf(hash: string, device: string): ControlMessage {
  return { kind: 'git-commit-ack', fromDeviceId: device, folderId: 'main', commitHash: hash };
}

/** 改写磁盘上该目录的配置字段(模拟手改配置 / 热重载读回的新状态)。 */
function patchDiskFolder(dir: string, patch: Record<string, unknown>): void {
  const configPath = join(dir, 'config.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as {
    sharedFolders: Array<Record<string, unknown>>;
  };
  const folder = config.sharedFolders.find((f) => f.id === 'main');
  if (!folder) throw new Error('folder missing on disk');
  Object.assign(folder, patch);
  writeFileSync(configPath, JSON.stringify(config));
}

/**
 * 用同一份配置再启一个 manager —— 模拟 daemon 重启:内存台账全丢,一切都得从
 * config.json 还原。调用前必须先经 shutdown() 关掉前一个(索引库同一文件,别双开;
 * 直接 close() 不算关 —— 在途扫描会让句柄还攥着目录,见 shutdown 的注释)。
 */
function reboot(dir: string): { manager: SyncSessionManager; folder: SyncSessionManager['folderStates'][number] } {
  const config = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')) as {
    sharedFolders: SharedFolderConfig[];
  };
  const manager = new SyncSessionManager(
    {
      identity: loadOrCreateIdentity(dir),
      configPath: join(dir, 'config.json'),
      configDir: dir,
      peerPort: 0,
      logger: createLogger(undefined),
    },
    config.sharedFolders,
  );
  const folder = manager.folderStates[0];
  if (!folder) throw new Error('folder state missing');
  return { manager, folder };
}

/**
 * 拦住出站控制消息:中继是本机唯一会在结算路径上主动外发的动作,记录下来的
 * 每条都必然是中继。`deliver` 决定某个设备此刻算不算够得着(离线/握手中 = 够不着)。
 */
function spyControls(
  manager: SyncSessionManager,
  deliver: (deviceId: string) => boolean = () => true,
): Array<{ deviceId: string; msg: ControlMessage }> {
  const sent: Array<{ deviceId: string; msg: ControlMessage }> = [];
  const internals = manager as unknown as Internals;
  internals.sendControlTo = (deviceId, msg) => {
    sent.push({ deviceId, msg });
    return deliver(deviceId);
  };
  return sent;
}

describe('git auto-commit deferred until receive ledger drains', async () => {
  beforeAll(() => {
    // 结算/广播的重试节奏与扫描循环同频;调快让测试不真等 5 秒
    process.env.SYNCX_SCAN_INTERVAL_MS = '250';
  });

  it.skipIf(!HAS_GIT)('queues the notify while receives are fresh and commits once they go stale', async () => {
    const { share, manager, folder } = boot('full');
    const internals = manager as unknown as Internals;
    const remoteHash = 'b'.repeat(40);

    land(folder, share, 'a.txt', 'from peer');
    folder.receiveLedger.set('a.txt', { claimId: 999, key: 'fake', ts: Date.now() });
    internals.onGitCommitNotify(notify(remoteHash));

    // 在途接收还活着(认领新鲜):什么都不发生 —— 无提交、通知仍挂着
    await internals.flushPendingGitNotify();
    expect(commitCount(share)).toBe(1);
    expect(folder.pendingGitNotify).not.toBeNull();

    // 认领过期(60s 没来一块 = 死认领滞留):不再挡住结算 → 提交执行、基线推进
    folder.receiveLedger.set('a.txt', { claimId: 999, key: 'fake', ts: Date.now() - 61_000 });
    await internals.flushPendingGitNotify();
    expect(commitCount(share)).toBe(2);
    expect(git(share, ['log', '-1', '--format=%s'])).toBe('feat: 远端提交');
    expect(git(share, ['status', '--porcelain'])).toBe('');
    expect(folder.pendingGitNotify).toBeNull();
    const mirror = git(share, ['rev-parse', 'HEAD']);
    expect(folder.lastCommitHash).toBe(mirror);

    // 死循环防护:基线已对齐 HEAD,再结算/再检测都不产生第三笔提交
    folder.receiveLedger.clear();
    await internals.flushPendingGitNotify();
    expect(commitCount(share)).toBe(2);

    (manager as unknown as { close(): void }).close();
  });

  it.skipIf(!HAS_GIT)('commits once the ledger drains, without waiting for the stale cap', async () => {
    const { share, manager, folder } = boot('full');
    const internals = manager as unknown as Internals;

    land(folder, share, 'a.txt', 'from peer');
    folder.receiveLedger.set('a.txt', { claimId: 999, key: 'fake', ts: Date.now() });
    internals.onGitCommitNotify(notify('c'.repeat(40)));

    // 内容落地 = 认领随文件终局被释放:结算立刻执行,不需要等满 60s
    folder.receiveLedger.clear();
    await internals.flushPendingGitNotify();
    expect(commitCount(share)).toBe(2);
    expect(git(share, ['status', '--porcelain'])).toBe('');
    expect(folder.pendingGitNotify).toBeNull();

    (manager as unknown as { close(): void }).close();
  });

  it.skipIf(!HAS_GIT)('skips the commit on a clean worktree but still advances the baseline', async () => {
    const { share, manager, folder } = boot('full');
    const internals = manager as unknown as Internals;
    const head = git(share, ['rev-parse', 'HEAD']);

    // 对端提交的内容早已落地并随上一笔结算提交过:工作树干净
    internals.onGitCommitNotify(notify(head, 'docs: 已落地的提交'));
    await internals.flushPendingGitNotify();
    // 干净工作树先观察一个短窗口:通知可能早于数据面内容,不立即结算
    expect(commitCount(share)).toBe(1);
    expect(folder.pendingGitNotify).not.toBeNull();
    expect(folder.lastCommitHash).toBeNull(); // 观察期内基线不动(初始未推,不能被结算提前顶到 head)
    // 观察期满仍干净 → 真·nothing to commit:结算并推进基线
    folder.gitCleanSince = Date.now() - 20_000;
    await internals.flushPendingGitNotify();
    expect(folder.pendingGitNotify).toBeNull();
    // 基线推进到当前 HEAD:不推的话下一轮会把它误判成待广播的新提交
    expect(folder.lastCommitHash).toBe(head);
    // 基线已落盘(与内存同值)
    const config = JSON.parse(readFileSync(join(share, '..', 'config.json'), 'utf8')) as {
      sharedFolders?: Array<{ id?: string; gitLastCommitHash?: string }>;
    };
    expect(config.sharedFolders?.find((f) => f.id === 'main')?.gitLastCommitHash).toBe(head);

    (manager as unknown as { close(): void }).close();
  });

  it.skipIf(!HAS_GIT)('appends the batch subjects to the mirror commit message, oldest first', async () => {
    const { share, manager, folder } = boot('full');
    const internals = manager as unknown as Internals;

    // 离线积压多笔的通知:镜像提交正文用最后一笔,body 附上其余提交的 subject(旧→新)
    land(folder, share, 'a.txt', 'from peer');
    const batch = notify('9'.repeat(40), 'feat: 最后一笔\n\n最后一笔的正文');
    batch.commitSubjects = ['feat: 第一笔', 'feat: 第二笔', 'feat: 最后一笔'];
    internals.onGitCommitNotify(batch);
    await internals.flushPendingGitNotify();
    expect(commitCount(share)).toBe(2);
    expect(git(share, ['log', '-1', '--format=%B']).trim())
      .toBe('feat: 最后一笔\n\n最后一笔的正文\n\nfeat: 第一笔\nfeat: 第二笔');

    // 缺 commitSubjects(旧版本对端):消息原样落库,不多一段
    land(folder, share, 'b.txt', 'again');
    internals.onGitCommitNotify(notify('8'.repeat(40), 'feat: 单独一笔'));
    await internals.flushPendingGitNotify();
    expect(commitCount(share)).toBe(3);
    expect(git(share, ['log', '-1', '--format=%B']).trim()).toBe('feat: 单独一笔');

    (manager as unknown as { close(): void }).close();
  });

  it.skipIf(!HAS_GIT)('merges the superseded notify files when a newer notify overwrites the pending slot', async () => {
    // 接收侧单槽被覆盖时同样要合并清单:旧通知未结算就来了新通知,只在新清单里的
    // 文件随新镜像提交收齐,只出现在旧清单里的文件也不能丢(2026-11-10 实测)
    const { share, manager, folder } = boot('receive');
    const internals = manager as unknown as Internals;
    try {
      internals.onGitCommitNotify(notify('1'.repeat(40), 'feat: 第一笔', ['a.txt']));
      land(folder, share, 'a.txt', 'A');
      // 第二笔到达:旧槽未结算就被覆盖 —— 旧清单若丢弃,a.txt 永远不进镜像提交
      internals.onGitCommitNotify(notify('2'.repeat(40), 'feat: 第二笔', ['b.txt']));
      land(folder, share, 'b.txt', 'B');
      await internals.flushPendingGitNotify();
      expect(git(share, ['log', '-1', '--format=%s'])).toBe('feat: 第二笔');
      expect(git(share, ['status', '--porcelain'])).toBe('');
      const files = git(share, ['show', '--name-only', '--format=', 'HEAD']).split('\n').filter(Boolean);
      expect(files.sort()).toEqual(['a.txt', 'b.txt']);
    } finally {
      await shutdown(manager);
    }
  });

  it.skipIf(!HAS_GIT)('dedupes a redelivered notify before it is ever queued', async () => {
    const { share, manager, folder } = boot('receive');
    const internals = manager as unknown as Internals;
    const hash = 'd'.repeat(40);

    internals.onGitCommitNotify(notify(hash));
    expect(folder.pendingGitNotify).not.toBeNull();
    // 重连补发同一通知:入队阶段就被去重挡掉,不排两次
    folder.pendingGitNotify = null;
    internals.onGitCommitNotify(notify(hash));
    expect(folder.pendingGitNotify).toBeNull();

    (manager as unknown as { close(): void }).close();
  });
});

/**
 * 本地提交失败(残留 index.lock、预提交钩子拒绝等)不丢通知:工作树里的内容
 * 还在,按退避间隔重试就能补上镜像提交。旧做法失败即丢,只能等下一条通知来
 * 顺带扫走 —— 对端不再提交时工作树会一直脏着,而且发送端只看到投递回执、
 * 根本不知道这笔没落成(2026-10-26 实测:锁自 10-16 残留,四笔提交全静默失败)。
 */
describe('git auto-commit retries local failures instead of dropping the notify', async () => {
  it.skipIf(!HAS_GIT)('keeps the notify through an index.lock conflict and commits once the lock is gone', async () => {
    const { share, manager, folder } = boot('full');
    const internals = manager as unknown as Internals;
    const lock = join(share, '.git', 'index.lock');

    land(folder, share, 'a.txt', 'from peer');
    writeFileSync(lock, '');
    internals.onGitCommitNotify(notify('e'.repeat(40)));
    await internals.flushPendingGitNotify();

    // 锁在:提交失败,但通知还挂着,横幅是可操作的提示而不是 git 原文
    expect(commitCount(share)).toBe(1);
    expect(folder.pendingGitNotify).not.toBeNull();
    expect(folder.gitAutoCommitAttempts).toBe(1);
    const banner = manager.getFolderErrors().find((e) => e.folder === 'main')?.message ?? '';
    expect(banner).toContain('index.lock');
    expect(banner).toContain('删除它');

    // 退避期内不吃扫描节拍:再结算不会重复跑 git
    await internals.flushPendingGitNotify();
    expect(folder.gitAutoCommitAttempts).toBe(1);

    // 锁清掉 + 退避到点:同一笔通知落地,横幅自清
    rmSync(lock);
    folder.gitAutoCommitRetryAt = undefined;
    await internals.flushPendingGitNotify();
    expect(commitCount(share)).toBe(2);
    expect(git(share, ['log', '-1', '--format=%s'])).toBe('feat: 远端提交');
    expect(git(share, ['status', '--porcelain'])).toBe('');
    expect(folder.pendingGitNotify).toBeNull();
    expect(folder.gitAutoCommitAttempts).toBe(0);
    expect(manager.getFolderErrors().some((e) => e.folder === 'main')).toBe(false);

    (manager as unknown as { close(): void }).close();
  });

  it.skipIf(!HAS_GIT)('stops auto-retrying at the cap but keeps the notify for manual retry', async () => {
    const { share, manager, folder } = boot('full');
    const internals = manager as unknown as Internals;
    const lock = join(share, '.git', 'index.lock');

    land(folder, share, 'a.txt', 'from peer');
    writeFileSync(lock, '');
    internals.onGitCommitNotify(notify('f'.repeat(40)));
    for (let i = 0; i < 5; i++) {
      folder.gitAutoCommitRetryAt = undefined; // 模拟退避到点
      await internals.flushPendingGitNotify();
    }

    // 自动重试停止,但通知与横幅都留着:手动重试 / 下一条通知还要用它
    expect(commitCount(share)).toBe(1);
    expect(folder.pendingGitNotify).not.toBeNull();
    expect(folder.gitAutoCommitAttempts).toBe(5);
    expect(folder.gitAutoCommitRetryAt).toBeUndefined();
    expect(manager.getFolderErrors().some((e) => e.folder === 'main')).toBe(true);

    // 放弃后扫描不再碰 git:多刷几轮也不增加尝试次数
    await internals.flushPendingGitNotify();
    await internals.flushPendingGitNotify();
    expect(folder.gitAutoCommitAttempts).toBe(5);

    // 用户从弹窗删锁 + 立即提交:同一笔通知补上,横幅自清
    rmSync(lock);
    const retry = await manager.retryGitAutoCommit('main');
    expect(retry.ok).toBe(true);
    expect(retry.hash).toBe(git(share, ['rev-parse', 'HEAD']));
    expect(commitCount(share)).toBe(2);
    expect(git(share, ['log', '-1', '--format=%s'])).toBe('feat: 远端提交');
    expect(git(share, ['status', '--porcelain'])).toBe('');
    expect(folder.pendingGitNotify).toBeNull();
    expect(folder.gitAutoCommitAttempts).toBe(0);
    expect(manager.getFolderErrors().some((e) => e.folder === 'main')).toBe(false);

    // 已结清后再点「立即提交」:没有通知可用,如实拒绝
    expect(await manager.retryGitAutoCommit('main')).toMatchObject({ ok: false, error: '没有待提交的通知' });

    (manager as unknown as { close(): void }).close();
  });

  it.skipIf(!HAS_GIT)('settles the banner when the user commits manually after auto-retry gave up', async () => {
    const { share, manager, folder } = boot('full');
    const internals = manager as unknown as Internals;
    const lock = join(share, '.git', 'index.lock');

    land(folder, share, 'a.txt', 'from peer');
    writeFileSync(lock, '');
    internals.onGitCommitNotify(notify('g'.repeat(40)));
    for (let i = 0; i < 5; i++) {
      folder.gitAutoCommitRetryAt = undefined; // 模拟退避到点
      await internals.flushPendingGitNotify();
    }
    expect(folder.gitAutoCommitAttempts).toBe(5);
    expect(manager.getFolderErrors().some((e) => e.folder === 'main')).toBe(true);

    // 用户绕过 syncx 直接在终端手动提交:删锁 + git add -A && git commit(工作树干净)
    rmSync(lock);
    git(share, ['add', '-A']);
    git(share, ['commit', '-q', '-m', 'manual commit']);
    expect(git(share, ['status', '--porcelain'])).toBe('');

    // 下一轮扫描结算:工作树已被外部清干净 → 横幅自清、基线推进,不再误报
    await internals.flushPendingGitNotify();
    expect(folder.pendingGitNotify).toBeNull();
    expect(folder.gitAutoCommitAttempts).toBe(0);
    expect(folder.gitAutoCommitRetryAt).toBeUndefined();
    expect(manager.getFolderErrors().some((e) => e.folder === 'main')).toBe(false);
    expect(folder.lastCommitHash).toBe(git(share, ['rev-parse', 'HEAD']));

    (manager as unknown as { close(): void }).close();
  });

  it.skipIf(!HAS_GIT)('reports the pending notify, retry state and index.lock, and deletes only the lock', async () => {
    const { share, manager, folder } = boot('full');
    const internals = manager as unknown as Internals;
    const lock = join(share, '.git', 'index.lock');

    land(folder, share, 'a.txt', 'from peer');
    writeFileSync(lock, '');
    internals.onGitCommitNotify(notify('b'.repeat(40), 'feat: 远端的第二笔\n\n正文'));
    await internals.flushPendingGitNotify();

    const st = await manager.getGitAutoCommitStatus('main');
    expect(st).toMatchObject({
      pending: true,
      commitMessage: 'feat: 远端的第二笔',
      changedFiles: ['a.txt'],
      attempts: 1,
      maxAttempts: 5,
      givenUp: false,
    });
    expect(st.retryAt).toBeGreaterThan(Date.now());
    expect(st.error?.message).toContain('index.lock');
    expect(st.lock).toMatchObject({ path: lock, size: 0 });

    // 删锁只删 git 指认的 index.lock;内容文件不动,错误横幅也还在(还没提交)
    expect(await manager.deleteGitIndexLock('main')).toMatchObject({ ok: true, path: lock, removed: true });
    expect(existsSync(lock)).toBe(false);
    expect((await manager.getGitAutoCommitStatus('main')).lock).toBeNull();
    expect(manager.getFolderErrors().some((e) => e.folder === 'main')).toBe(true);

    // 锁已不在:重复删除是幂等的
    expect(await manager.deleteGitIndexLock('main')).toMatchObject({ ok: true, path: lock, removed: false });

    // 手动重试:不受上一轮退避影响,立刻提交
    const retry = await manager.retryGitAutoCommit('main');
    expect(retry.ok).toBe(true);
    expect(commitCount(share)).toBe(2);
    expect(await manager.getGitAutoCommitStatus('main')).toMatchObject({ pending: false, attempts: 0, givenUp: false });
    expect(manager.getFolderErrors().some((e) => e.folder === 'main')).toBe(false);
    expect(folder.lastCommitHash).toBe(git(share, ['rev-parse', 'HEAD']));

    (manager as unknown as { close(): void }).close();
  });
});

/**
 * 结算闸门补的第二道挡法:重连/解停后的头几秒,对端索引还没到、接收规划尚未
 * 产出,台账必然为空 —— 旧判据把这当成排空,半套文件会被定格成一笔提交
 * (2026-10-14 实测:提交 09:00:02,内容 09:00:05 才落盘)。现在要求:任一已挂
 * peer 的入向交换未落定(peer.initialCatchUpBlockedSince)、或通知来源那一跳的
 * 会话不在,都要等;两条都从首次挡道起 60s 封顶,超时强提交 + 告警。
 */

/** 只答得了结算闸门那一问的假 peer;别拿它碰真同步路径(其余方法缺席)。 */
function stubPeer(blockedSince: number | undefined): SyncPeer {
  return { initialCatchUpBlockedSince: () => blockedSince } as unknown as SyncPeer;
}

describe('git auto-commit waits for the initial index exchange to settle', async () => {
  it.skipIf(!HAS_GIT)('defers on an empty ledger while the source peer catches up, settles on the applied index', async () => {
    const { share, manager, folder } = boot('full');
    const internals = manager as unknown as Internals;

    land(folder, share, 'a.txt', 'from peer');
    folder.peers.set('PEER000001', stubPeer(Date.now()));
    internals.onGitCommitNotify(notify('7'.repeat(40)), 'PEER000001');
    await internals.flushPendingGitNotify();
    // 台账为空 ≠ 排空:入向交换未落定,内容可能还在路上 → 等
    expect(commitCount(share)).toBe(1);
    expect(folder.pendingGitNotify).not.toBeNull();
    expect(folder.gitDrainSince).toBeDefined();

    // 对端索引到达并应用(入向落定):正常结算;此后台账为空才是真排空
    folder.peers.set('PEER000001', stubPeer(undefined));
    await internals.flushPendingGitNotify();
    expect(commitCount(share)).toBe(2);
    expect(folder.pendingGitNotify).toBeNull();
    expect(folder.gitDrainSince).toBeUndefined();

    (manager as unknown as { close(): void }).close();
  });

  it.skipIf(!HAS_GIT)('defers while the notify\'s deliverer has no session, settles after it reconnects', async () => {
    const { share, manager, folder } = boot('full');
    const internals = manager as unknown as Internals;

    land(folder, share, 'a.txt', 'from peer');
    internals.onGitCommitNotify(notify('4'.repeat(40)), 'PEER000001');
    await internals.flushPendingGitNotify();
    // 送达通知的会话已不在:内容可能停在半途(拆除时认领已被释放)→ 等重连
    expect(commitCount(share)).toBe(1);
    expect(folder.pendingGitNotify).not.toBeNull();

    folder.peers.set('PEER000001', stubPeer(undefined));
    await internals.flushPendingGitNotify();
    expect(commitCount(share)).toBe(2);
    expect(folder.pendingGitNotify).toBeNull();

    (manager as unknown as { close(): void }).close();
  });

  it.skipIf(!HAS_GIT)('force-commits once the catch-up has blocked for the cap', async () => {
    const { share, manager, folder } = boot('full');
    const internals = manager as unknown as Internals;

    land(folder, share, 'a.txt', 'from peer');
    folder.peers.set('PEER000001', stubPeer(Date.now()));
    internals.onGitCommitNotify(notify('3'.repeat(40)), 'PEER000001');
    await internals.flushPendingGitNotify();
    expect(commitCount(share)).toBe(1);

    // 首次被挡已满 60s(测试直接拨钟,不真等):封顶放行,partial 由告警留痕
    folder.gitDrainSince = Date.now() - 61_000;
    await internals.flushPendingGitNotify();
    expect(commitCount(share)).toBe(2);
    expect(folder.pendingGitNotify).toBeNull();

    (manager as unknown as { close(): void }).close();
  });

  it.skipIf(!HAS_GIT)('a fresh receive claim still defers even when the catch-up clock reads old', async () => {
    const { share, manager, folder } = boot('full');
    const internals = manager as unknown as Internals;

    land(folder, share, 'a.txt', 'from peer');
    folder.receiveLedger.set('a.txt', { claimId: 999, key: 'fake', ts: Date.now() });
    folder.gitDrainSince = Date.now() - 61_000;
    internals.onGitCommitNotify(notify('2'.repeat(40)));
    await internals.flushPendingGitNotify();
    // 封顶只针对「交换/来源」:认领的挡法有保鲜期自愈,不参与该时钟
    expect(commitCount(share)).toBe(1);
    expect(folder.pendingGitNotify).not.toBeNull();

    (manager as unknown as { close(): void }).close();
  });
});

/**
 * 2026-12-15 事故:通知走控制面先到、文件内容走数据面后落(实测通知 09:01:06、
 * 内容 09:01:11)。连接刚建立时指纹匹配又让「初始索引交换未落定」挡法失效,
 * 三道挡法全空,旧逻辑在干净工作树上立即判 nothing-to-commit、清通知 + 推基线 ——
 * 内容随后落盘就再无人提交,工作树永久脏。干净工作树观察期为此兜底。
 */
describe('git auto-commit gives the data plane a grace window when the notify beats the content', async () => {
  it.skipIf(!HAS_GIT)('defers on a clean worktree, then commits once the content lands within the window', async () => {
    const { share, manager, folder } = boot('full');
    const internals = manager as unknown as Internals;

    // 通知先到,内容还没经数据面落盘 —— 工作树此刻干净
    internals.onGitCommitNotify(notify('9'.repeat(40), 'feat: 远端先到的提交', ['late.txt']));
    await internals.flushPendingGitNotify();
    expect(commitCount(share)).toBe(1);
    expect(folder.pendingGitNotify).not.toBeNull();
    // 基线不能提前推(初始为 null),否则内容落盘后这笔就没人对账了
    expect(folder.lastCommitHash).toBeNull();

    // 5 秒后内容才落地(land = 写盘 + 写本机索引,见 helper)
    land(folder, share, 'late.txt', 'arrived after the notify');
    await internals.flushPendingGitNotify();
    expect(commitCount(share)).toBe(2);
    expect(git(share, ['log', '-1', '--format=%s'])).toBe('feat: 远端先到的提交');
    expect(folder.pendingGitNotify).toBeNull();
    expect(git(share, ['status', '--porcelain'])).toBe('');

    (manager as unknown as { close(): void }).close();
  });

  it.skipIf(!HAS_GIT)('still settles as nothing-to-commit once the grace window expires', async () => {
    const { share, manager, folder } = boot('full');
    const internals = manager as unknown as Internals;

    // 通知到了但内容始终不来:观察期不能无限挂住通知
    internals.onGitCommitNotify(notify('8'.repeat(40), 'feat: 内容始终没到', ['never.txt']));
    folder.gitCleanSince = Date.now() - 20_000; // 拨钟:观察期已满且工作树仍干净
    await internals.flushPendingGitNotify();
    expect(commitCount(share)).toBe(1);
    expect(folder.pendingGitNotify).toBeNull();

    (manager as unknown as { close(): void }).close();
  });

  it.skipIf(!HAS_GIT)('hands late content to the drift ledger after the grace window and heals it once it lands', async () => {
    const { dir, share, manager, folder } = boot('full');
    const internals = manager as unknown as Internals;

    // 通知先到、观察期满时内容仍未落盘(2026-12-28 实测:发送端 fs-watch 漏事件,
    // 内容晚了约 110s 才广播):跳过提交但不能丢掉 changedFiles
    internals.onGitCommitNotify(notify('7'.repeat(40), 'feat: 晚到的内容', ['late.txt']));
    folder.gitCleanSince = Date.now() - 20_000;
    await internals.flushPendingGitNotify();
    expect(commitCount(share)).toBe(1);
    expect(folder.pendingGitNotify).toBeNull();
    expect(folder.gitDeferredMirror).toMatchObject({ hash: '7'.repeat(40), files: ['late.txt'] });
    expect(deferredOnDisk(dir)).toMatchObject({ files: ['late.txt'] });

    // 内容在观察期之后才经数据面落地:自愈补一笔收敛提交,工作树恢复干净
    land(folder, share, 'late.txt', 'arrived after the grace window');
    await internals.checkGitCommits();
    expect(commitCount(share)).toBe(2);
    expect(git(share, ['log', '-1', '--format=%s'])).toBe(
      `chore: 收敛镜像提交后到达的内容 (${'7'.repeat(8)} feat: 晚到的内容)`,
    );
    expect(git(share, ['show', '--name-only', '--format=', 'HEAD']).trim()).toBe('late.txt');
    expect(folder.gitDeferredMirror).toBeNull();
    expect(deferredOnDisk(dir)).toBeUndefined();
    expect(git(share, ['status', '--porcelain'])).toBe('');

    (manager as unknown as { close(): void }).close();
  });

  it.skipIf(!HAS_GIT)('clears the deferred ledger without an empty commit when notified files already match HEAD', async () => {
    const { share, manager, folder } = boot('full');
    const internals = manager as unknown as Internals;

    // 对端提交无净变更:README.md 已在 HEAD,工作树与索引一致
    const readme = readFileSync(join(share, 'README.md'), 'utf8');
    folder.localIndex.set('README.md', entryFor('README.md', readme));
    internals.onGitCommitNotify(notify('6'.repeat(40), 'feat: 无净变更', ['README.md']));
    folder.gitCleanSince = Date.now() - 20_000;
    await internals.flushPendingGitNotify();
    expect(folder.gitDeferredMirror?.files).toEqual(['README.md']);
    expect(commitCount(share)).toBe(1);

    // 自愈复查发现「对齐但工作树相对 HEAD 无变更」:摘除台账,不落空提交
    await internals.checkGitCommits();
    expect(commitCount(share)).toBe(1);
    expect(folder.gitDeferredMirror).toBeNull();

    (manager as unknown as { close(): void }).close();
  });
});

describe('git commit notify relayed to the folder\'s other devices', async () => {
  it.skipIf(!HAS_GIT)('sends nothing when the source device is the only peer (plain pair)', async () => {
    const { share, manager, folder } = boot('full'); // devices 只有通知来源
    const internals = manager as unknown as Internals;
    const sent = spyControls(manager);

    land(folder, share, 'a.txt', 'from peer');
    internals.onGitCommitNotify(notify('1'.repeat(40)));
    await internals.flushPendingGitNotify();

    expect(commitCount(share)).toBe(2);
    // 两台设备的常规拓扑:一个字都不多发,也不留中继台账
    expect(sent).toEqual([]);
    expect(folder.gitRelay).toBeNull();

    (manager as unknown as { close(): void }).close();
  });

  it.skipIf(!HAS_GIT)('relays the original notify once the mirror commit lands, never back to the source', async () => {
    const { dir, share, manager, folder } = boot('full', ['PEER000001', 'PEER000002']);
    const internals = manager as unknown as Internals;
    const remoteHash = 'e'.repeat(40);
    const sent = spyControls(manager);

    land(folder, share, 'a.txt', 'from peer');
    internals.onGitCommitNotify(notify(remoteHash));
    await internals.flushPendingGitNotify();

    expect(commitCount(share)).toBe(2);
    // 转发的是**原始**通知:提交者仍是 PEER000001,哈希仍是它那一笔
    // (本机镜像哈希绝不出门),来源设备被排除
    expect(sent.map((s) => s.deviceId)).toEqual(['PEER000002']);
    expect(sent[0]?.msg).toMatchObject({
      kind: 'git-commit-notify',
      fromDeviceId: 'PEER000001',
      commitHash: remoteHash,
      commitMessage: 'feat: 远端提交',
    });
    // 写成功不等于送达:回执没到之前这一跳仍挂在台账上(内存与磁盘同值)
    expect(folder.gitRelay?.targets).toEqual(['PEER000002']);
    expect(relayOnDisk(dir)).toMatchObject({ commitHash: remoteHash, targets: ['PEER000002'] });
    // 对端回执到达 → 销账(内存与磁盘一起清)
    internals.onControl(ackOf(remoteHash, 'PEER000002'), 'PEER000002');
    expect(folder.gitRelay).toBeNull();
    expect(relayOnDisk(dir)).toBeUndefined();

    (manager as unknown as { close(): void }).close();
  });

  it.skipIf(!HAS_GIT)('does not relay when the mirror commit is skipped (clean worktree)', async () => {
    const { share, manager, folder } = boot('full', ['PEER000001', 'PEER000002']);
    const internals = manager as unknown as Internals;
    const head = git(share, ['rev-parse', 'HEAD']);
    const sent = spyControls(manager);

    internals.onGitCommitNotify(notify(head, 'docs: 已落地的提交'));
    await internals.flushPendingGitNotify();

    // skip 分支不提交也不转发:链路因此不会成环(每台真正落提交的设备才多走一跳)
    expect(commitCount(share)).toBe(1);
    expect(sent).toEqual([]);
    expect(folder.gitRelay).toBeNull();

    (manager as unknown as { close(): void }).close();
  });

  it.skipIf(!HAS_GIT)('does not relay in receive-only mode', async () => {
    const { share, manager, folder } = boot('receive', ['PEER000001', 'PEER000002']);
    const internals = manager as unknown as Internals;
    const sent = spyControls(manager);

    land(folder, share, 'a.txt', 'from peer');
    internals.onGitCommitNotify(notify('f'.repeat(40)));
    await internals.flushPendingGitNotify();

    // 自己照样提交(收),但一个字都不外发
    expect(commitCount(share)).toBe(2);
    expect(sent).toEqual([]);

    (manager as unknown as { close(): void }).close();
  });

  it.skipIf(!HAS_GIT)('holds the relay while the target is out of reach and resends next flush', async () => {
    const { dir, share, manager, folder } = boot('full', ['PEER000001', 'PEER000002']);
    const internals = manager as unknown as Internals;
    let online = false;
    const sent = spyControls(manager, () => online);

    land(folder, share, 'a.txt', 'from peer');
    internals.onGitCommitNotify(notify('a'.repeat(40)));
    await internals.flushPendingGitNotify();
    expect(commitCount(share)).toBe(2);
    // 目标够不着:这一跳挂进台账等补投,而不是丢掉
    expect(folder.gitRelay?.targets).toEqual(['PEER000002']);

    online = true;
    await internals.flushPendingGitNotify(); // 通知槽已空,纯补投
    expect(sent).toHaveLength(2);
    // 先钉住 kind 再按收窄取哈希:补投出去的那一笔必须原样是 git 提交通知
    expect(sent[1]?.msg.kind).toBe('git-commit-notify');
    const resent = sent[1]?.msg;
    if (resent?.kind !== 'git-commit-notify') throw new Error('resent message is not a git commit notify');
    expect(resent.commitHash).toBe('a'.repeat(40));
    // 补投只是「再送一次」,销账要等回执
    expect(folder.gitRelay?.targets).toEqual(['PEER000002']);
    // 再补投一轮:台账未清,会原样重发(接收侧按哈希去重,重复通知无害)
    await internals.flushPendingGitNotify();
    expect(sent).toHaveLength(3);
    // 回执到达 → 两处一起清空,不再多发一个字
    internals.onControl(ackOf('a'.repeat(40), 'PEER000002'), 'PEER000002');
    expect(folder.gitRelay).toBeNull();
    expect(relayOnDisk(dir)).toBeUndefined();
    await internals.flushPendingGitNotify();
    expect(sent).toHaveLength(3);

    (manager as unknown as { close(): void }).close();
  });
});

describe('git commit relay ledger persisted to config', async () => {
  it.skipIf(!HAS_GIT)('resumes an undelivered relay after the daemon restarts', async () => {
    const { dir, share, manager, folder } = boot('full', ['PEER000001', 'PEER000002']);
    const internals = manager as unknown as Internals;
    let online = false;
    spyControls(manager, () => online);

    land(folder, share, 'a.txt', 'from peer');
    internals.onGitCommitNotify(notify('b'.repeat(40)));
    await internals.flushPendingGitNotify();

    // 够不着 → 台账既在内存也落盘,两处同值
    expect(folder.gitRelay?.targets).toEqual(['PEER000002']);
    expect(relayOnDisk(dir)).toMatchObject({
      fromDeviceId: 'PEER000001',
      commitHash: 'b'.repeat(40),
      commitMessage: 'feat: 远端提交',
      changedFiles: ['a.txt'],
      targets: ['PEER000002'],
    });

    // 重启:内存全清,状态只能来自 config.json
    (manager as unknown as { close(): void }).close();
    const restarted = reboot(dir);
    expect(restarted.folder.gitRelay?.targets).toEqual(['PEER000002']);
    expect(restarted.folder.gitRelay?.msg.commitHash).toBe('b'.repeat(40));

    const sent = spyControls(restarted.manager, () => true);
    await (restarted.manager as unknown as Internals).flushPendingGitNotify();
    expect(sent.map((s) => s.deviceId)).toEqual(['PEER000002']);
    expect(sent[0]?.msg).toMatchObject({ kind: 'git-commit-notify', commitHash: 'b'.repeat(40) });
    // 补投成功后仍等回执;回执到达才两处一起清空:配置里不留陈旧的待中继记录
    expect(restarted.folder.gitRelay?.targets).toEqual(['PEER000002']);
    (restarted.manager as unknown as Internals).onControl(ackOf('b'.repeat(40), 'PEER000002'), 'PEER000002');
    expect(restarted.folder.gitRelay).toBeNull();
    expect(relayOnDisk(dir)).toBeUndefined();

    (restarted.manager as unknown as { close(): void }).close();
  });

  it.skipIf(!HAS_GIT)('changing the gitSync mode drops the pending relay (memory and disk)', async () => {
    const { dir, share, manager, folder } = boot('full', ['PEER000001', 'PEER000002']);
    const internals = manager as unknown as Internals;
    spyControls(manager, () => false);

    land(folder, share, 'a.txt', 'from peer');
    internals.onGitCommitNotify(notify('c'.repeat(40)));
    await internals.flushPendingGitNotify();
    expect(folder.gitRelay).not.toBeNull();

    // 改成 receive:用户已明确不再往外发,积压的那一笔也必须作废
    manager.setFolderGitSync('main', 'receive');
    expect(folder.gitRelay).toBeNull();
    expect(relayOnDisk(dir)).toBeUndefined();

    const sent = spyControls(manager, () => true);
    await internals.flushPendingGitNotify();
    expect(sent).toEqual([]);

    (manager as unknown as { close(): void }).close();
  });

  it.skipIf(!HAS_GIT)('hot reload treats the disk record as authoritative', async () => {
    const { dir, share, manager, folder } = boot('full', ['PEER000001', 'PEER000002']);
    const internals = manager as unknown as Internals;
    spyControls(manager, () => false);

    land(folder, share, 'a.txt', 'from peer');
    internals.onGitCommitNotify(notify('d'.repeat(40)));
    await internals.flushPendingGitNotify();
    expect(folder.gitRelay).not.toBeNull();

    // 手改配置把待中继记录删了:内存跟随磁盘,而不是把旧台账再写回去
    patchDiskFolder(dir, { gitRelayPending: undefined });
    manager.reloadConfig();
    expect(folder.gitRelay).toBeNull();

    const sent = spyControls(manager, () => true);
    await internals.flushPendingGitNotify();
    expect(sent).toEqual([]);
    expect(relayOnDisk(dir)).toBeUndefined();

    (manager as unknown as { close(): void }).close();
  });

  it.skipIf(!HAS_GIT)('drops the relay when the target no longer shares the folder', async () => {
    const { dir, share, manager, folder } = boot('full', ['PEER000001', 'PEER000002']);
    const internals = manager as unknown as Internals;
    spyControls(manager, () => false);

    land(folder, share, 'a.txt', 'from peer');
    internals.onGitCommitNotify(notify('e'.repeat(40)));
    await internals.flushPendingGitNotify();
    expect(folder.gitRelay?.targets).toEqual(['PEER000002']);

    // PEER000002 被移出该目录:无权再收,台账作废并清盘,绝不越权外发
    patchDiskFolder(dir, { devices: ['PEER000001'] });
    manager.reloadConfig();
    const sent = spyControls(manager, () => true);
    await internals.flushPendingGitNotify();
    expect(sent).toEqual([]);
    expect(folder.gitRelay).toBeNull();
    expect(relayOnDisk(dir)).toBeUndefined();

    (manager as unknown as { close(): void }).close();
  });
});

describe('git commit broadcast reaches every device of the folder', async () => {
  /**
   * 真实事故:本机 mo 目录配了两台设备,15:58:13 探活失败拆掉了其中一台的连接,
   * 15:58:14 本机提交广播只送达另一台 —— `broadcastGitCommit` 只看「至少送达一个」,
   * 于是基线照样推进,掉线那台永远收不到这一笔通知(文件照常同步,工作树留一堆未提交
   * 改动)。这条测试钉住这个缺口:没送达的设备必须被记住并在下一轮补投。
   */
  it.skipIf(!HAS_GIT)('carries the subjects of every commit in the batch on the broadcast', async () => {
    const { share, manager } = boot('full', ['PEER000001']);
    const internals = manager as unknown as Internals;
    const sent = spyControls(manager);

    await internals.checkGitCommits(); // 首轮建基线

    // 两轮扫描之间攒下两笔:通知必须带全整批 subject,正文取最后一笔
    writeFileSync(join(share, 'a.txt'), 'one');
    git(share, ['add', '-A']);
    git(share, ['commit', '-qm', 'feat: 第一笔']);
    writeFileSync(join(share, 'b.txt'), 'two');
    git(share, ['add', '-A']);
    git(share, ['commit', '-qm', 'feat: 第二笔']);
    await internals.checkGitCommits();

    expect(sent).toHaveLength(1);
    expect(sent[0]?.msg).toMatchObject({
      kind: 'git-commit-notify',
      commitMessage: 'feat: 第二笔',
      commitSubjects: ['feat: 第一笔', 'feat: 第二笔'],
    });

    (manager as unknown as { close(): void }).close();
  });

  it.skipIf(!HAS_GIT)('resends the commit notification to a device that was out of reach', async () => {
    const { share, manager } = boot('full', ['PEER000001', 'PEER000002']);
    const internals = manager as unknown as Internals;
    let online = new Set(['PEER000001', 'PEER000002']);
    const accepted: string[] = [];
    const sent = spyControls(manager, (deviceId) => {
      const ok = online.has(deviceId);
      if (ok) accepted.push(deviceId);
      return ok;
    });

    // 首轮只建基线,不广播
    await internals.checkGitCommits();
    expect(sent).toEqual([]);

    // 本机提交一笔,此刻 PEER000001 够不着
    writeFileSync(join(share, 'a.txt'), 'local change');
    git(share, ['add', '-A']);
    git(share, ['commit', '-qm', 'feat: 本机提交']);
    const head = git(share, ['rev-parse', 'HEAD']);
    online = new Set(['PEER000002']);
    await internals.checkGitCommits();
    expect(accepted).toEqual(['PEER000002']);

    // 它重连之后:这一笔要补投给它(接收侧按原始哈希去重,重复通知无害)
    online = new Set(['PEER000001', 'PEER000002']);
    accepted.length = 0;
    sent.length = 0;
    await internals.checkGitCommits();
    expect(accepted).toContain('PEER000001');
    const resent = sent.find((s) => s.deviceId === 'PEER000001')?.msg;
    if (resent?.kind !== 'git-commit-notify') throw new Error('PEER000001 没有收到 git 提交通知');
    expect(resent.commitHash).toBe(head);

    (manager as unknown as { close(): void }).close();
  });

  /**
   * 台账覆盖必须**合并**清单:镜像提交改范围收敛后,接收方只 stage 通知声明的路径。
   * 第一笔未回执就被第二笔覆盖的话,只出现在第一笔 changedFiles 里的文件从此不在
   * 任何通知里,接收方 worktree 永久挂成「已改未提交」(2026-11-10 ws 超时修复一笔
   * 被 fs-watch 一笔顶掉漏 moonbit/api/ws_test.mbt 实测)。
   */
  it.skipIf(!HAS_GIT)('merges the unacked ledger files when a newer commit overwrites the broadcast', async () => {
    const { dir, share, manager, folder } = boot('full', ['PEER000001']);
    const internals = manager as unknown as Internals;
    let online = new Set<string>();
    const sent = spyControls(manager, (deviceId) => online.has(deviceId));

    await internals.checkGitCommits(); // 首轮建基线

    // 第一笔:对端不在线,广播进待回执台账(spy 拦下投递)
    writeFileSync(join(share, 'a.txt'), 'one');
    git(share, ['add', '-A']);
    git(share, ['commit', '-qm', 'feat: 第一笔']);
    await internals.checkGitCommits();
    const head1 = git(share, ['rev-parse', 'HEAD']);
    expect(folder.gitBroadcast?.msg.commitHash).toBe(head1);
    expect(folder.gitBroadcast?.msg.changedFiles).toContain('a.txt');

    // 第二笔覆盖台账:旧欠账文件必须并入 —— 只带新清单,接收方漏提交旧文件
    writeFileSync(join(share, 'b.txt'), 'two');
    git(share, ['add', '-A']);
    git(share, ['commit', '-qm', 'feat: 第二笔']);
    await internals.checkGitCommits();
    const head2 = git(share, ['rev-parse', 'HEAD']);
    expect(folder.gitBroadcast?.msg.commitHash).toBe(head2);
    expect(folder.gitBroadcast?.msg.changedFiles).toEqual(expect.arrayContaining(['a.txt', 'b.txt']));
    expect(folder.gitBroadcast?.msg.commitSubjects).toEqual(['feat: 第一笔', 'feat: 第二笔']);
    // 合并后的台账落盘(重启后 readGitPending 读回的也是这份)
    expect(broadcastOnDisk(dir)).toMatchObject({ commitHash: head2 });

    // 对端上线补投:送达的通知同样带合并清单
    online = new Set(['PEER000001']);
    sent.length = 0;
    await internals.checkGitCommits();
    const resent = sent[0]?.msg;
    if (resent?.kind !== 'git-commit-notify') throw new Error('没有补投 git 提交通知');
    expect(resent.changedFiles).toEqual(expect.arrayContaining(['a.txt', 'b.txt']));

    (manager as unknown as { close(): void }).close();
  });

  /**
   * 发送端的「完成」判据是**回执**,不是本地写成功:两台都写成功时台账仍挂着两台,
   * 各自回执各自销账,回执齐了才清空(内存与磁盘一起)。
   */
  it.skipIf(!HAS_GIT)('keeps one entry per device until every device has acked', async () => {
    const { dir, share, manager, folder } = boot('full', ['PEER000001', 'PEER000002']);
    const internals = manager as unknown as Internals;
    const sent = spyControls(manager, () => true);

    await internals.checkGitCommits(); // 首轮建基线
    writeFileSync(join(share, 'a.txt'), 'local change');
    git(share, ['add', '-A']);
    git(share, ['commit', '-qm', 'feat: 本机提交']);
    const head = git(share, ['rev-parse', 'HEAD']);
    await internals.checkGitCommits();

    expect(sent.map((s) => s.deviceId).sort()).toEqual(['PEER000001', 'PEER000002']);
    expect(folder.gitBroadcast?.targets.sort()).toEqual(['PEER000001', 'PEER000002']);
    expect(broadcastOnDisk(dir)).toMatchObject({ commitHash: head, targets: ['PEER000001', 'PEER000002'] });

    internals.onControl(ackOf(head, 'PEER000001'), 'PEER000001');
    expect(folder.gitBroadcast?.targets).toEqual(['PEER000002']);
    expect(broadcastOnDisk(dir)).toMatchObject({ targets: ['PEER000002'] });

    // 回执齐 → 台账两处一起清空,后续扫描不再多发一个字
    internals.onControl(ackOf(head, 'PEER000002'), 'PEER000002');
    expect(folder.gitBroadcast).toBeNull();
    expect(broadcastOnDisk(dir)).toBeUndefined();
    sent.length = 0;
    await internals.checkGitCommits();
    expect(sent).toEqual([]);

    (manager as unknown as { close(): void }).close();
  });

  it.skipIf(!HAS_GIT)('ignores an ack for a hash the ledger no longer holds', async () => {
    const { dir, share, manager, folder } = boot('full', ['PEER000001']);
    const internals = manager as unknown as Internals;
    spyControls(manager, () => true);

    await internals.checkGitCommits();
    writeFileSync(join(share, 'a.txt'), 'first');
    git(share, ['add', '-A']);
    git(share, ['commit', '-qm', 'feat: 第一笔']);
    await internals.checkGitCommits();
    expect(folder.gitBroadcast?.targets).toEqual(['PEER000001']);
    const pendingHash = folder.gitBroadcast?.msg.commitHash;

    // 陈旧回执(前一笔的)不清账:它证明不了这一笔送达
    internals.onControl(ackOf('9'.repeat(40), 'PEER000001'), 'PEER000001');
    expect(folder.gitBroadcast?.msg.commitHash).toBe(pendingHash);

    (manager as unknown as { close(): void }).close();
  });

  /**
   * 补投有上限:本地一直写成功却始终等不到回执 = 对端是不回 git-commit-ack 的旧版本,
   * 重发到上限自动放弃(每目标各记各的账,一台耗尽不连累另一台),绝不无限重发刷屏。
   */
  it.skipIf(!HAS_GIT)('abandons a peer that never acks after the resend cap, but keeps the other one', async () => {
    const { dir, share, manager, folder } = boot('full', ['PEER000001', 'PEER000002']);
    const internals = manager as unknown as Internals;
    // PEER000001 是旧版本:写得进去却永不定回执;PEER000002 正常回执
    const accepted: string[] = [];
    const sent = spyControls(manager, (deviceId) => {
      accepted.push(deviceId);
      return true;
    });

    await internals.checkGitCommits();
    writeFileSync(join(share, 'a.txt'), 'local change');
    git(share, ['add', '-A']);
    git(share, ['commit', '-qm', 'feat: 本机提交']);
    const head = git(share, ['rev-parse', 'HEAD']);
    await internals.checkGitCommits(); // 首发:两台各 1 次

    for (let i = 0; i < 10; i++) {
      internals.onControl(ackOf(head, 'PEER000002'), 'PEER000002');
      await internals.checkGitCommits();
    }

    // 首 1 次 + 补投 4 次 = 5 次写成功后放弃(GIT_NOTIFY_MAX_RESENDS)
    expect(sent.filter((s) => s.deviceId === 'PEER000001')).toHaveLength(5);
    expect(folder.gitBroadcast).toBeNull();
    expect(broadcastOnDisk(dir)).toBeUndefined();

    (manager as unknown as { close(): void }).close();
  });

  it.skipIf(!HAS_GIT)('resumes an unacked broadcast after the daemon restarts', async () => {
    const { dir, share, manager, folder } = boot('full', ['PEER000001', 'PEER000002']);
    const internals = manager as unknown as Internals;
    spyControls(manager, () => false); // 两台都够不着

    await internals.checkGitCommits();
    writeFileSync(join(share, 'a.txt'), 'local change');
    git(share, ['add', '-A']);
    git(share, ['commit', '-qm', 'feat: 停机期间的提交']);
    const head = git(share, ['rev-parse', 'HEAD']);
    await internals.checkGitCommits();

    // 全部离线也要记账:旧实现里这一笔会因为「一个对端都没送达」而冻住基线等重试,
    // 而基线一旦因别的缘故推进就永久漏掉。现在基线照常推进,账落在台账里。
    expect(folder.gitBroadcast?.targets.sort()).toEqual(['PEER000001', 'PEER000002']);
    expect(folder.lastCommitHash).toBe(head);
    expect(broadcastOnDisk(dir)).toMatchObject({ commitHash: head });

    // 「重启」意味着旧进程先死:不关掉它,索引的 sqlite 句柄会一直攥着临时目录,
    // Windows 上 afterEach 的 rmDir 直接 EPERM(其余用例都关了自己的 manager,
    // 这条有两个 manager 却只关了后者 —— 漏的那个就是旧进程)。
    await shutdown(manager);
    const restarted = reboot(dir);
    expect(restarted.folder.gitBroadcast?.targets.sort()).toEqual(['PEER000001', 'PEER000002']);
    const sent = spyControls(restarted.manager, () => true);
    await (restarted.manager as unknown as Internals).flushPendingGitNotify();
    expect(sent.map((s) => s.deviceId).sort()).toEqual(['PEER000001', 'PEER000002']);
    expect(sent[0]?.msg).toMatchObject({ kind: 'git-commit-notify', commitHash: head });
    // 重启后补投出去的这一笔照样要等回执才销账
    expect(restarted.folder.gitBroadcast?.targets.sort()).toEqual(['PEER000001', 'PEER000002']);
    (restarted.manager as unknown as Internals).onControl(ackOf(head, 'PEER000001'), 'PEER000001');
    (restarted.manager as unknown as Internals).onControl(ackOf(head, 'PEER000002'), 'PEER000002');
    expect(restarted.folder.gitBroadcast).toBeNull();
    expect(broadcastOnDisk(dir)).toBeUndefined();

    await shutdown(restarted.manager);
  });

  it.skipIf(!HAS_GIT)('drops the pending broadcast when the folder stops sending or loses its targets', async () => {
    const { dir, share, manager, folder } = boot('full', ['PEER000001', 'PEER000002']);
    const internals = manager as unknown as Internals;
    spyControls(manager, () => false);

    await internals.checkGitCommits();
    writeFileSync(join(share, 'a.txt'), 'local change');
    git(share, ['add', '-A']);
    git(share, ['commit', '-qm', 'feat: 本机提交']);
    await internals.checkGitCommits();
    expect(folder.gitBroadcast?.targets.sort()).toEqual(['PEER000001', 'PEER000002']);

    // 改成 receive:用户已明确不再往外发,积压的那一笔必须作废(内存与磁盘)
    manager.setFolderGitSync('main', 'receive');
    expect(folder.gitBroadcast).toBeNull();
    expect(broadcastOnDisk(dir)).toBeUndefined();
    const sent = spyControls(manager, () => true);
    await internals.flushPendingGitNotify();
    expect(sent).toEqual([]);

    (manager as unknown as { close(): void }).close();
  });

  it.skipIf(!HAS_GIT)('drops a target that has been unshared from the folder', async () => {
    const { dir, share, manager, folder } = boot('full', ['PEER000001', 'PEER000002']);
    const internals = manager as unknown as Internals;
    spyControls(manager, () => false);

    await internals.checkGitCommits();
    writeFileSync(join(share, 'a.txt'), 'local change');
    git(share, ['add', '-A']);
    git(share, ['commit', '-qm', 'feat: 本机提交']);
    await internals.checkGitCommits();

    // 目录不再共享给任何人:无权外发,台账作废并清盘
    patchDiskFolder(dir, { devices: [] });
    manager.reloadConfig();
    const sent = spyControls(manager, () => true);
    await internals.flushPendingGitNotify();
    expect(sent).toEqual([]);
    expect(folder.gitBroadcast).toBeNull();
    expect(broadcastOnDisk(dir)).toBeUndefined();

    (manager as unknown as { close(): void }).close();
  });
});

describe('incoming git commit notify is receipted to the hop it arrived on', async () => {
  /**
   * 中继出去的通知里 fromDeviceId 仍是最初那台提交设备(两跳之外,本机对它未必有会话),
   * 所以回执必须按**这一跳**寻址 —— 否则中间设备永远等不到回执,会一遍遍重发。
   */
  it.skipIf(!HAS_GIT)('answers a relayed notify back to the relaying device', async () => {
    const { share, manager } = boot('receive', ['PEER000001', 'PEER000002']);
    const internals = manager as unknown as Internals;
    const sent = spyControls(manager, () => true);
    writeFileSync(join(share, 'a.txt'), 'from peer'); // 本测试只验回执与入队,不走结算,无需索引条目

    // 通知由 PEER000002 转发过来,署名仍是最初提交者 PEER000001
    internals.onControl(notify('7'.repeat(40)), 'PEER000002');

    const receipt = sent.find((s) => s.msg.kind === 'git-commit-ack');
    expect(receipt?.deviceId).toBe('PEER000002');
    expect(receipt?.msg).toMatchObject({ kind: 'git-commit-ack', folderId: 'main', commitHash: '7'.repeat(40) });
    // 通知照常入队(回执只是投递层的事,不影响接收流程)
    expect(manager.folderStates[0]?.pendingGitNotify).not.toBeNull();

    (manager as unknown as { close(): void }).close();
  });

  it.skipIf(!HAS_GIT)('receipts even a notify it will not act on (no such folder / send-only mode)', async () => {
    const { manager } = boot('send', ['PEER000001']);
    const internals = manager as unknown as Internals;
    const sent = spyControls(manager, () => true);

    // 本目录是 send 模式:不提交,但回执照回 —— 发送方据此停止重发
    internals.onControl(notify('8'.repeat(40)), 'PEER000001');
    expect(sent.filter((s) => s.msg.kind === 'git-commit-ack')).toHaveLength(1);
    expect(manager.folderStates[0]?.pendingGitNotify).toBeNull();

    (manager as unknown as { close(): void }).close();
  });
});

describe('git sync honors the folder identity gate', async () => {
  /**
   * 盘被换/目录重挂载时,HEAD 读数来自「可能被换掉的盘」:广播等于替错误内容
   * 背书,自动提交更会把新盘内容收进仓库。身份校验失败期间两处都必须按兵不动,
   * 重新采集身份后自动接续 —— 基线不动,恢复后的第一轮 diff 会如实反映停摆期间的提交。
   */
  it.skipIf(!HAS_GIT)('holds broadcast and auto-commit while identity fails, resumes after re-adoption', async () => {
    const { dir, share, manager, folder } = boot('full', ['PEER000001']);
    const internals = manager as unknown as Internals;
    const sent = spyControls(manager);

    await internals.checkGitCommits(); // 建基线

    // 指纹换成不匹配的记录值:身份闸门生效(changed)
    const real = readFolderIdentity(share);
    if (!real) throw new Error('读不到目录真实指纹');
    patchDiskFolder(dir, { folderIdentity: { dev: '999999', ino: '999999' } });
    manager.reloadConfig();

    // ① 本地新提交不广播、基线不推进
    writeFileSync(join(share, 'a.txt'), 'local change');
    git(share, ['add', '-A']);
    git(share, ['commit', '-qm', 'feat: 本机提交']);
    const head = git(share, ['rev-parse', 'HEAD']);
    await internals.checkGitCommits();
    expect(sent).toEqual([]);
    expect(folder.lastCommitHash).not.toBe(head);

    // ② 挂起的对端提交通知不结算(不自动提交,通知继续挂着)
    land(folder, share, 'b.txt', 'from peer');
    internals.onGitCommitNotify(notify('6'.repeat(40)));
    folder.receiveLedger.clear();
    await internals.flushPendingGitNotify();
    expect(commitCount(share)).toBe(2); // 初始 + 本机那笔,镜像提交没发生
    expect(folder.pendingGitNotify).not.toBeNull();

    // ③ 重新采集身份(记录值恢复与盘一致):广播与结算自动接续。
    // 先清掉挂起的通知单看「广播接续」:镜像提交会把基线推过 head,混在一起就
    // 观察不到本地那笔的广播了。
    folder.pendingGitNotify = null;
    patchDiskFolder(dir, { folderIdentity: real });
    manager.reloadConfig();
    await internals.checkGitCommits();
    // 停摆期间的本地提交被广播(基线推进)
    expect(folder.lastCommitHash).toBe(head);
    const broadcast = sent.find((s) => s.msg.kind === 'git-commit-notify');
    expect(broadcast?.msg).toMatchObject({ kind: 'git-commit-notify', commitHash: head });

    // 再看「结算接续」:新的对端提交通知照常自动提交
    land(folder, share, 'c.txt', 'from peer 2');
    const resumed = notify('5'.repeat(40), 'feat: 恢复后的提交');
    resumed.changedFiles = ['c.txt'];
    internals.onGitCommitNotify(resumed);
    folder.receiveLedger.clear();
    await internals.flushPendingGitNotify();
    expect(commitCount(share)).toBe(3); // 初始 + 本机那笔 + 恢复后的镜像提交
    expect(folder.pendingGitNotify).toBeNull();

    (manager as unknown as { close(): void }).close();
  });
});

describe('git changes inventory (manager API)', async () => {
  /** 「Git 改动」徽标与弹窗的数据源:清单现查、单文件 HEAD↔工作区对比、路径穿越拒绝。 */
  it.skipIf(!HAS_GIT)('lists uncommitted changes and diffs a file against HEAD', async () => {
    const { share, manager, folder } = boot('full');
    const internals = manager as unknown as {
      listGitChanges(id: string): { entries: Array<{ path: string; status: string }>; truncated: boolean } | null;
      readGitDiff(id: string, p: string): { head: { exists: boolean; text?: string }; worktree: { exists: boolean; text?: string } };
    };

    writeFileSync(join(share, 'a.txt'), 'v1');
    git(share, ['add', '-A']);
    git(share, ['commit', '-qm', 'feat: 初始']);
    writeFileSync(join(share, 'a.txt'), 'v2');
    writeFileSync(join(share, 'b.txt'), 'brand new');

    // 清单:改一条 + 未跟踪一条
    const list = await internals.listGitChanges('main');
    expect(list).not.toBeNull();
    expect(list!.entries.map((e) => [e.path, e.status]).sort())
      .toEqual([['a.txt', 'modified'], ['b.txt', 'added']]);
    expect(list!.truncated).toBe(false);

    // 单文件对比:HEAD 侧是提交版,工作区侧是改后内容
    const pair = await internals.readGitDiff('main', 'a.txt');
    expect(pair.head.exists).toBe(true);
    expect(pair.head.text).toBe('v1');
    expect(pair.worktree.exists).toBe(true);
    expect(pair.worktree.text).toBe('v2');

    // 新文件不在 HEAD:head 侧如实报缺失,工作区侧照常可看
    const fresh = await internals.readGitDiff('main', 'b.txt');
    expect(fresh.head.exists).toBe(false);
    expect(fresh.worktree.text).toBe('brand new');

    // 路径穿越 / 绝对路径:数据源不经 resolveSharePath,必须在这里挡下
    await expect(internals.readGitDiff('main', '../x')).rejects.toThrow();
    await expect(internals.readGitDiff('main', '/etc/passwd')).rejects.toThrow();

    // 徽标计数:独立刷新循环一次现查到当前条数(与扫描解耦,见 refreshGitBadges)
    await (manager as unknown as { refreshGitBadges(): Promise<void> }).refreshGitBadges();
    expect(folder.gitChangeCount).toBe(2);

    (manager as unknown as { close(): void }).close();
  });
});

describe('git commit files & diff (manager API)', async () => {
  /**
   * 提交展开的两个数据源:某笔提交的文件清单(现查 git show --name-status)
   * 与单文件「上一版(父提交) → 该提交」对比。共享目录不是仓库 → null;
   * 哈希非法/不存在与路径穿越都必须挡下。
   */
  it.skipIf(!HAS_GIT)('lists a commit files and diffs it against the parent commit', async () => {
    const { share, manager } = boot('off', ['PEER000001'], ['plain']);
    const internals = manager as unknown as {
      listGitCommitFiles(id: string, hash: string): Array<{ status: string; path: string; origPath?: string }> | null;
      readGitCommitDiff(id: string, hash: string, p: string, origPath?: string): {
        parent: { exists: boolean; text?: string };
        commit: { exists: boolean; text?: string };
      };
    };

    writeFileSync(join(share, 'a.txt'), 'v1');
    git(share, ['add', '-A']);
    git(share, ['commit', '-qm', '第一笔']);
    const firstHash = git(share, ['rev-parse', 'HEAD']);
    writeFileSync(join(share, 'a.txt'), 'v2');
    writeFileSync(join(share, 'b.txt'), 'brand new');
    git(share, ['add', '-A']);
    git(share, ['commit', '-qm', '第二笔']);
    const secondHash = git(share, ['rev-parse', 'HEAD']);

    // 清单:改 a + 增 b
    const files = await internals.listGitCommitFiles('main', secondHash);
    expect(files).not.toBeNull();
    expect(files!.map((f) => [f.path, f.status[0]]).sort())
      .toEqual([['a.txt', 'M'], ['b.txt', 'A']]);

    // 对比:左 = 父提交里的旧内容,右 = 该提交的新内容
    const pair = await internals.readGitCommitDiff('main', secondHash, 'a.txt');
    expect(pair.parent).toMatchObject({ exists: true, text: 'v1' });
    expect(pair.commit).toMatchObject({ exists: true, text: 'v2' });

    // 新增文件:父提交里没有 → 左栏如实缺失
    const added = await internals.readGitCommitDiff('main', secondHash, 'b.txt');
    expect(added.parent.exists).toBe(false);
    expect(added.commit.text).toBe('brand new');

    // 根提交:没有父 → 左栏缺失,右栏照常(根提交里只动了 initRepo 的 README)
    const rootHash = git(share, ['rev-list', '--max-parents=0', 'HEAD']);
    const rootPair = await internals.readGitCommitDiff('main', rootHash, 'README.md');
    expect(rootPair.parent.exists).toBe(false);
    expect(rootPair.commit).toMatchObject({ exists: true, text: '# git-sync drain fixture\n' });

    // 改名:传 origPath 才能在父提交里读到旧路径(否则谎报「上一版没有」)
    git(share, ['mv', 'a.txt', 'a2.txt']);
    git(share, ['commit', '-qm', '改名']);
    const renameHash = git(share, ['rev-parse', 'HEAD']);
    const renamed = await internals.readGitCommitDiff('main', renameHash, 'a2.txt', 'a.txt');
    expect(renamed.parent).toMatchObject({ exists: true, text: 'v2' });
    expect(renamed.commit).toMatchObject({ exists: true, text: 'v2' });
    const renameFiles = await internals.listGitCommitFiles('main', renameHash);
    expect(renameFiles).toHaveLength(1);
    expect(renameFiles![0]).toMatchObject({ path: 'a2.txt', origPath: 'a.txt' });

    // 非仓库共享目录 → null(与 listGitLog 同款);目录不存在 → 抛
    expect(await internals.listGitCommitFiles('plain', secondHash)).toBeNull();
    await expect(internals.listGitCommitFiles('nope', secondHash)).rejects.toThrow('共享目录不存在');

    // 非法哈希(含选项样式)与不存在但形状合法的哈希
    await expect(internals.listGitCommitFiles('main', '--upload-pack=x')).rejects.toThrow('非法的提交哈希');
    await expect(internals.listGitCommitFiles('main', 'a'.repeat(40))).rejects.toThrow('提交不存在');
    await expect(internals.readGitCommitDiff('main', 'a'.repeat(40), 'a.txt')).rejects.toThrow('提交不存在');

    // 路径闸:穿越与绝对路径都拒
    await expect(internals.readGitCommitDiff('main', secondHash, '../x')).rejects.toThrow('非法的文件路径');
    await expect(internals.readGitCommitDiff('main', secondHash, '/etc/passwd')).rejects.toThrow('非法的文件路径');

    (manager as unknown as { close(): void }).close();
  });
});

describe('git push (manager API)', async () => {
  /** 建一个本地 bare 远程:push 全程离线,不碰网络也不碰用户凭据。 */
  function tempBareRemote(): string {
    const bare = mkdtempSync(join(tmpdir(), 'syncx-push-bare-'));
    execFileSync('git', ['init', '-q', '--bare', bare], { stdio: 'ignore' });
    cleanupDirs.push(bare);
    return bare;
  }

  /** 「推送弹窗」数据源:只列仓库且有未推送提交的目录;现查同时对徽标缓存(含归零)。 */
  it.skipIf(!HAS_GIT)('lists only repos with unpushed commits and aligns the cached badge count', async () => {
    const { share, manager, folder } = boot('off', ['PEER000001'], ['plain']);
    const bare = tempBareRemote();

    // 没有上游:计数与列表都「不可列」—— 目录不进列表,预置的脏缓存被归零
    folder.gitUnpushedCount = 5;
    expect(await manager.listUnpushedByFolder()).toEqual([]);
    expect(folder.gitUnpushedCount).toBe(0);

    // 配好远程与上游、全同步:0 条,同样不进列表
    git(share, ['remote', 'add', 'origin', bare]);
    git(share, ['push', '-u', '-q', 'origin', 'HEAD']);
    expect(await manager.listUnpushedByFolder()).toEqual([]);

    // 提一笔未推送:目录进列表,提交清单新→旧,现查顺手把徽标缓存对齐到 1
    writeFileSync(join(share, 'pushed.txt'), 'new work');
    git(share, ['add', '-A']);
    git(share, ['commit', '-qm', 'feat: 待推送']);
    const all = await manager.listUnpushedByFolder();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ folderId: 'main', path: share, total: 1, truncated: false });
    expect(all[0]!.commits.map((c) => c.subject)).toEqual(['feat: 待推送']);
    expect(folder.gitUnpushedCount).toBe(1);

    // 单目录范围:只查那一个;非仓库目录回空列表;不存在的 id 抛错(路由转 400)
    expect(await manager.listUnpushedByFolder('main')).toHaveLength(1);
    expect(await manager.listUnpushedByFolder('plain')).toEqual([]);
    await expect(manager.listUnpushedByFolder('nope')).rejects.toThrow('共享目录不存在');

    await shutdown(manager);
  });

  /** 单目录推送:成功归零计数(盘上事实为准);失败如实回报;非仓库/不存在直接拒绝。 */
  it.skipIf(!HAS_GIT)('pushes one folder, zeroes its count, and reports failures honestly', async () => {
    const { share, manager, folder } = boot('off', ['PEER000001'], ['plain']);
    const bare = tempBareRemote();

    // 没有远程也没有上游:推送失败(stderr 首行),且失败也重算 —— 计数归零而不是留旧值
    folder.gitUnpushedCount = 3;
    const failed = await manager.pushGitFolder('main');
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.error.length).toBeGreaterThan(0);
    expect(folder.gitUnpushedCount).toBe(0);

    // 配好远程与上游,再提一笔:此刻确实有 1 笔未推送
    git(share, ['remote', 'add', 'origin', bare]);
    git(share, ['push', '-u', '-q', 'origin', 'HEAD']);
    writeFileSync(join(share, 'pushed.txt'), 'new work');
    git(share, ['add', '-A']);
    git(share, ['commit', '-qm', 'feat: 待推送']);
    // 徽标计数的常规刷新路径:独立 30s 循环现查(不随 status 高频推送现跑 git)
    await (manager as unknown as { refreshGitBadges(): Promise<void> }).refreshGitBadges();
    expect(folder.gitUnpushedCount).toBe(1);
    folder.gitUnpushedCount = 7;

    const r = await manager.pushGitFolder('main');
    expect(r).toEqual({ ok: true });
    expect(folder.gitUnpushedCount).toBe(0);
    // 尺子:bare 远程的 HEAD 与本地一致 —— 提交确实到了远程,而不是只把计数抹掉
    expect(git(bare, ['rev-parse', 'HEAD'])).toBe(git(share, ['rev-parse', 'HEAD']));

    // 非仓库目录与不存在的目录:直接拒绝(弹窗只会点仓库目录,这是防线)
    await expect(manager.pushGitFolder('plain')).rejects.toThrow('不是 git 仓库');
    await expect(manager.pushGitFolder('nope')).rejects.toThrow('共享目录不存在');

    await shutdown(manager);
  });

  /** 重入闸:并发跑同仓库 push 会抢 .git 锁,第二个请求必须直接拒绝。 */
  it.skipIf(!HAS_GIT)('rejects a second push while one is already in flight', async () => {
    const { share, manager } = boot('off');
    const bare = tempBareRemote();
    git(share, ['remote', 'add', 'origin', bare]);
    git(share, ['push', '-u', '-q', 'origin', 'HEAD']);
    writeFileSync(join(share, 'pushed.txt'), 'new work');
    git(share, ['add', '-A']);
    git(share, ['commit', '-qm', 'feat: 待推送']);

    const first = manager.pushGitFolder('main');
    await expect(manager.pushGitFolder('main')).rejects.toThrow('已有推送正在进行');
    expect(await first).toEqual({ ok: true });

    await shutdown(manager);
  });
});

/* ==================== 结算内容对齐 + 结算后漂移自愈 ==================== */

/**
 * 2026-11-04 实测事故的契约。事故还原:本地提交被广播后遭改写(reset + 重做),
 * 对端 13 秒内镜像了旧通知(范围收敛:只 stage changedFiles),此刻部分文件内容
 * 尚未经数据面落齐 → 镜像提交把半途内容定格(消息对、内容错);随后本地 revert
 * 的内容又同步过去 → 对端工作树 ≠ HEAD,而这些文件再也不在任何通知的 changedFiles
 * 里(范围收敛拒绝扫荡)→ 残留 17 个脏文件永久挂起。
 *
 * 两条机制:
 *  ① 结算时把 changedFiles 按「工作树内容 vs 本机索引」拆成对齐/未对齐两份,
 *     只提交对齐的;全不对齐则不提交但通知照常结算(基线推进),未对齐的进漂移
 *     台账(gitDeferredMirror,内存与 config.json 同值)。
 *  ② 每轮 checkGitCommits 开头复查台账:内容到齐即补一笔只含已对齐文件的收敛
 *     提交,台账摘除;收敛提交是一笔本地新提交,会被同轮的新提交检测正常广播。
 */

/** 从磁盘配置里读某目录的漂移台账(验证「内存与配置同值」这条不变量)。 */
function deferredOnDisk(dir: string): Record<string, unknown> | undefined {
  const config = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')) as {
    sharedFolders?: Array<{ id?: string; gitDeferredMirror?: Record<string, unknown> }>;
  };
  return config.sharedFolders?.find((f) => f.id === 'main')?.gitDeferredMirror;
}

describe('git mirror commit aligns content before committing and heals drift afterwards', async () => {
  it.skipIf(!HAS_GIT)('commits only content-aligned files and defers the rest to the drift ledger', async () => {
    const { dir, share, manager, folder } = boot('full');
    const internals = manager as unknown as Internals;

    // a.txt 已落齐(索引 + 工作树一致);b.txt 半途(索引宣告 'final-b',盘上还是 'half-way')
    writeFileSync(join(share, 'a.txt'), 'landed-a');
    folder.localIndex.set('a.txt', entryFor('a.txt', 'landed-a'));
    writeFileSync(join(share, 'b.txt'), 'half-way');
    folder.localIndex.set('b.txt', entryFor('b.txt', 'final-b'));

    const msg = notify('a'.repeat(40), 'feat: 半途事故');
    msg.changedFiles = ['a.txt', 'b.txt'];
    internals.onGitCommitNotify(msg);
    await internals.flushPendingGitNotify();

    // 镜像提交只含 a.txt;b.txt 没有被定格进去
    expect(commitCount(share)).toBe(2);
    expect(git(share, ['show', '--name-only', '--format=', 'HEAD']).trim()).toBe('a.txt');
    // 通知照常结算、基线推进
    expect(folder.pendingGitNotify).toBeNull();
    expect(folder.lastCommitHash).toBe(git(share, ['rev-parse', 'HEAD']));
    // b.txt 进漂移台账(内存与磁盘同值),信息来自来源通知
    expect(folder.gitDeferredMirror).toMatchObject({
      hash: 'a'.repeat(40),
      message: 'feat: 半途事故',
      files: ['b.txt'],
    });
    expect(deferredOnDisk(dir)).toMatchObject({ files: ['b.txt'] });

    (manager as unknown as { close(): void }).close();
  });

  it.skipIf(!HAS_GIT)('defers changed files whose new content has not landed yet and heals them later', async () => {
    const { share, manager, folder } = boot('full');
    const internals = manager as unknown as Internals;

    // README.md 盘上与索引都还是旧内容(相对 HEAD 无变更):通知说它变了,但新内容
    // 还在数据面路上。a.txt 已落齐。旧逻辑会把 README.md 当作「对齐」塞进 stageFiles,
    // git add 无物可 stage,通知结算后迟到内容就永久脏在 worktree。
    folder.localIndex.set('README.md', entryFor('README.md', '# git-sync drain fixture\n'));
    land(folder, share, 'a.txt', 'landed-a');

    const msg = notify('f'.repeat(40), 'feat: 迟到内容');
    msg.changedFiles = ['README.md', 'a.txt'];
    internals.onGitCommitNotify(msg);
    await internals.flushPendingGitNotify();

    expect(commitCount(share)).toBe(2);
    expect(git(share, ['show', '--name-only', '--format=', 'HEAD']).trim()).toBe('a.txt');
    expect(folder.pendingGitNotify).toBeNull();
    expect(folder.gitDeferredMirror?.files).toEqual(['README.md']);

    // 新内容随后经数据面落盘:下一拍自愈补一笔收敛提交,工作树干净
    land(folder, share, 'README.md', '# git-sync drain fixture\n\nnew content\n');
    await internals.checkGitCommits();

    expect(commitCount(share)).toBe(3);
    expect(git(share, ['show', '--name-only', '--format=', 'HEAD']).trim()).toBe('README.md');
    expect(git(share, ['status', '--porcelain'])).toBe('');
    expect(folder.gitDeferredMirror).toBeNull();

    (manager as unknown as { close(): void }).close();
  });

  it.skipIf(!HAS_GIT)('keeps a tombstoned new file in the drift ledger until its content lands', async () => {
    const { share, manager, folder } = boot('full');
    const internals = manager as unknown as Internals;

    // 目标提交新增 resource.lx,但内容还没到:本机索引是墓碑、盘上也没有文件。
    // 「墓碑 + 缺失」满足 workTreeContentAligned,但 HEAD 里也没有这个路径 ——
    // 自愈不能据此清台账,否则内容落地后变成未跟踪文件,再没人提交。
    folder.localIndex.set('resource.lx', tombstoneEntry('resource.lx'));
    const msg = notify('a'.repeat(40), 'feat: 新增资源文件');
    msg.changedFiles = ['resource.lx'];
    internals.onGitCommitNotify(msg);
    folder.gitCleanSince = Date.now() - 20_000;
    await internals.flushPendingGitNotify();

    expect(folder.gitDeferredMirror?.files).toEqual(['resource.lx']);
    const afterFlush = commitCount(share);

    await internals.checkGitCommits();
    expect(folder.gitDeferredMirror?.files).toEqual(['resource.lx']);
    expect(commitCount(share)).toBe(afterFlush);

    // 内容落盘后自愈补提交,工作树干净
    land(folder, share, 'resource.lx', 'content');
    await internals.checkGitCommits();
    expect(commitCount(share)).toBe(afterFlush + 1);
    expect(git(share, ['show', '--name-only', '--format=', 'HEAD']).trim()).toBe('resource.lx');
    expect(git(share, ['status', '--porcelain'])).toBe('');
    expect(folder.gitDeferredMirror).toBeNull();

    (manager as unknown as { close(): void }).close();
  });

  it.skipIf(!HAS_GIT)('settles without a commit when nothing aligns, but still advances the baseline', async () => {
    const { dir, share, manager, folder } = boot('full');
    const internals = manager as unknown as Internals;
    const base = git(share, ['rev-parse', 'HEAD']);

    // 两份内容都半途:盘上字节与索引宣告不符
    writeFileSync(join(share, 'a.txt'), 'half-a');
    folder.localIndex.set('a.txt', entryFor('a.txt', 'final-a'));
    writeFileSync(join(share, 'b.txt'), 'half-b');
    folder.localIndex.set('b.txt', entryFor('b.txt', 'final-b'));

    const msg = notify('b'.repeat(40), 'feat: 全半途');
    msg.changedFiles = ['a.txt', 'b.txt'];
    internals.onGitCommitNotify(msg);
    await internals.flushPendingGitNotify();

    // 宁缺勿错:一笔也不提交;但通知照常结算、基线推进 —— 通知本身不能卡住
    expect(commitCount(share)).toBe(1);
    expect(folder.pendingGitNotify).toBeNull();
    expect(folder.lastCommitHash).toBe(base);
    // 台账收全
    expect(folder.gitDeferredMirror?.files).toEqual(['a.txt', 'b.txt']);
    expect(folder.gitDeferredMirror?.hash).toBe('b'.repeat(40));
    expect(deferredOnDisk(dir)?.files).toEqual(['a.txt', 'b.txt']);

    (manager as unknown as { close(): void }).close();
  });

  it.skipIf(!HAS_GIT)('heals drifted files once their content lands and broadcasts the convergence commit', async () => {
    const { share, manager, folder } = boot('full');
    const internals = manager as unknown as Internals;

    writeFileSync(join(share, 'b.txt'), 'half-way');
    folder.localIndex.set('b.txt', entryFor('b.txt', 'final-b'));
    const msg = notify('c'.repeat(40), 'feat: 台账里的欠账\n\n正文第二行');
    msg.changedFiles = ['b.txt'];
    internals.onGitCommitNotify(msg);
    await internals.flushPendingGitNotify();
    expect(commitCount(share)).toBe(1);
    expect(folder.gitDeferredMirror?.files).toEqual(['b.txt']);

    // 内容落齐(盘上字节与索引一致):下一拍产生只含 b.txt 的收敛提交,台账清空
    writeFileSync(join(share, 'b.txt'), 'final-b');
    const sent = spyControls(manager);
    await internals.checkGitCommits();

    expect(commitCount(share)).toBe(2);
    const head = git(share, ['rev-parse', 'HEAD']);
    expect(git(share, ['log', '-1', '--format=%s'])).toBe(
      `chore: 收敛镜像提交后到达的内容 (${'c'.repeat(8)} feat: 台账里的欠账)`,
    );
    expect(git(share, ['show', '--name-only', '--format=', 'HEAD']).trim()).toBe('b.txt');
    expect(folder.gitDeferredMirror).toBeNull();
    // 收敛提交是一笔本地新提交:基线推进,并被正常广播给对端
    expect(folder.lastCommitHash).toBe(head);
    expect(sent.map((s) => s.deviceId)).toEqual(['PEER000001']);
    expect(sent[0]?.msg.kind).toBe('git-commit-notify');
    const broadcast = sent[0]?.msg;
    if (broadcast?.kind !== 'git-commit-notify') throw new Error('broadcast is not a git commit notify');
    expect(broadcast.commitHash).toBe(head);

    (manager as unknown as { close(): void }).close();
  });

  it.skipIf(!HAS_GIT)('treats a deleted file with an index tombstone as aligned and records the deletion', async () => {
    const { share, manager, folder } = boot('full');
    const internals = manager as unknown as Internals;

    // tracked.txt 先进 HEAD,再本地删除 + 索引墓碑:删除已落地 = 对齐(墓碑/删除语义)
    writeFileSync(join(share, 'tracked.txt'), 'tracked\n');
    git(share, ['add', '-A']);
    git(share, ['commit', '-qm', 'chore: 将被删除的文件']);
    rmSync(join(share, 'tracked.txt'));
    folder.localIndex.set('tracked.txt', tombstoneEntry('tracked.txt'));

    const msg = notify('d'.repeat(40));
    msg.changedFiles = ['tracked.txt'];
    internals.onGitCommitNotify(msg);
    await internals.flushPendingGitNotify();

    expect(commitCount(share)).toBe(3);
    expect(git(share, ['log', '-1', '--format=%s'])).toBe('feat: 远端提交');
    // 删除被镜像提交记录:工作树干净,show 显示 D
    expect(git(share, ['status', '--porcelain'])).toBe('');
    expect(git(share, ['show', '--name-status', '--format=', 'HEAD']).trim()).toBe('D\ttracked.txt');
    expect(folder.pendingGitNotify).toBeNull();
    expect(folder.gitDeferredMirror).toBeNull();

    (manager as unknown as { close(): void }).close();
  });

  it.skipIf(!HAS_GIT)('defers files that have no local index entry at all', async () => {
    const { share, manager, folder } = boot('full');
    const internals = manager as unknown as Internals;

    // ghost.txt 盘上有内容、本地索引没有条目(从未收到过内容):视为未对齐
    writeFileSync(join(share, 'ghost.txt'), 'appeared');

    const msg = notify('e'.repeat(40));
    msg.changedFiles = ['ghost.txt'];
    internals.onGitCommitNotify(msg);
    await internals.flushPendingGitNotify();

    expect(commitCount(share)).toBe(1);
    expect(folder.pendingGitNotify).toBeNull();
    expect(folder.gitDeferredMirror?.files).toEqual(['ghost.txt']);

    (manager as unknown as { close(): void }).close();
  });

  it.skipIf(!HAS_GIT)('keeps the drift ledger across a daemon restart and still heals afterwards', async () => {
    const { dir, share, manager, folder } = boot('full');
    const internals = manager as unknown as Internals;

    // 索引条目同时落库:重启后的 localIndex 从 sqlite 重建,得能对上
    writeFileSync(join(share, 'b.txt'), 'half-way');
    const entry = entryFor('b.txt', 'final-b');
    folder.localIndex.set('b.txt', entry);
    folder.index.saveEntry(entry);

    const msg = notify('f'.repeat(40), 'feat: 重启前的欠账');
    msg.changedFiles = ['b.txt'];
    internals.onGitCommitNotify(msg);
    await internals.flushPendingGitNotify();
    expect(folder.gitDeferredMirror).toMatchObject({ files: ['b.txt'] });

    // 重启:内存全清,台账只能来自 config.json —— 漂移文件不因重启而永远没人提交
    (manager as unknown as { close(): void }).close();
    const restarted = reboot(dir);
    expect(restarted.folder.gitDeferredMirror).toMatchObject({
      hash: 'f'.repeat(40),
      message: 'feat: 重启前的欠账',
      files: ['b.txt'],
    });
    expect(deferredOnDisk(dir)).toMatchObject({ files: ['b.txt'] });

    // 重启后台账仍会自愈:内容落齐 → 收敛提交,台账清空
    writeFileSync(join(share, 'b.txt'), 'final-b');
    await (restarted.manager as unknown as Internals).checkGitCommits();
    expect(commitCount(share)).toBe(2);
    expect(restarted.folder.gitDeferredMirror).toBeNull();

    (restarted.manager as unknown as { close(): void }).close();
  });
});

/**
 * 2026-12-15 事故:中文名文件经 git core.quotepath 输出成 `"...\346\265\201..."`
 * 这类引号八进制转义串,被当作真实路径去查本机索引/做内容对齐/git add 全部对不上,
 * 于是同批同步里唯独这两个文件漏提交、且漂移台账自愈也永远失败。修法是源头 diff -z
 * 取真实路径 + 接收端 decodeGitPath 统一解码(兼容未升级对端与存量台账)。
 */
describe('git auto-commit decodes git-quoted (Chinese) paths', async () => {
  beforeAll(() => {
    process.env.SYNCX_SCAN_INTERVAL_MS = '250';
  });

  const CN = 'docs/流星语言设计-v1.md';
  // git core.quotepath=true 对上面路径的输出(可由 `git diff --name-only` 复核)。
  // String.raw 保留字面反斜杠,否则 JS 会把 '\346' 解析成单个字符。
  const CN_QUOTED = String.raw`"docs/\346\265\201\346\230\237\350\257\255\350\250\200\350\256\276\350\256\241-v1.md"`;

  it.skipIf(!HAS_GIT)('mirrors a notify whose changedFiles carry git-escaped Chinese paths', async () => {
    const { share, manager, folder } = boot('full');
    const internals = manager as unknown as Internals;

    // 内容按真实路径落盘(来自数据面);通知却带对端发来的转义路径
    mkdirSync(join(share, 'docs'), { recursive: true });
    land(folder, share, CN, '来自对端的设计稿');
    internals.onGitCommitNotify(notify('d'.repeat(40), 'feat: 中文名设计文档', [CN_QUOTED]));
    await internals.flushPendingGitNotify();

    expect(commitCount(share)).toBe(2);
    expect(git(share, ['log', '-1', '--format=%s'])).toBe('feat: 中文名设计文档');
    // 真路径被 stage 进提交,工作树干净 —— 转义串既没进台账也没漏提交
    expect(git(share, ['status', '--porcelain'])).toBe('');
    expect(folder.gitDeferredMirror).toBeNull();
    // core.quotepath=false 让 git show 也输出真实中文路径,便于断言提交里确实是真路径
    const names = git(share, ['-c', 'core.quotepath=false', 'show', '--pretty=format:', '--name-only', 'HEAD']);
    expect(names).toContain(CN);
    expect(names).not.toContain('346');

    (manager as unknown as { close(): void }).close();
  });

  it.skipIf(!HAS_GIT)('heals a persisted drift ledger whose files are git-escaped paths', async () => {
    const { dir, share, manager, folder } = boot('full');

    // 内容按真实路径落盘 + 索引条目落库(重启后 localIndex 从 sqlite 重建,要对得上)
    const content = '迟到但对齐的设计稿';
    mkdirSync(join(share, 'docs'), { recursive: true });
    writeFileSync(join(share, CN), content);
    const entry = entryFor(CN, content);
    folder.localIndex.set(CN, entry);
    folder.index.saveEntry(entry);

    // 模拟存量:配置里漂移台账存的是转义路径(旧版本漏解码写进去的)
    folder.gitDeferredMirror = { hash: 'e'.repeat(40), message: 'feat: 欠账的中文文档', files: [CN_QUOTED] };
    const config = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')) as {
      sharedFolders: Array<{ id: string; gitDeferredMirror?: unknown }>;
    };
    config.sharedFolders.find((f) => f.id === 'main')!.gitDeferredMirror = folder.gitDeferredMirror;
    writeFileSync(join(dir, 'config.json'), JSON.stringify(config));
    (manager as unknown as { close(): void }).close();

    // 重启:台账还原时转义路径被解码成真路径
    const restarted = reboot(dir);
    expect(restarted.folder.gitDeferredMirror?.files).toEqual([CN]);

    // 内容已到齐 → 自愈成功,收敛提交里是真路径,台账清空
    await (restarted.manager as unknown as Internals).checkGitCommits();
    expect(commitCount(share)).toBe(2);
    expect(restarted.folder.gitDeferredMirror).toBeNull();
    const names = git(share, ['-c', 'core.quotepath=false', 'show', '--pretty=format:', '--name-only', 'HEAD']);
    expect(names).toContain(CN);

    (restarted.manager as unknown as { close(): void }).close();
  });
});
