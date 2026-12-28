/**
 * 会话与目录运行期状态管理(daemon 核心)。
 *
 * 从 cli.ts 的 run() 拆出:此前约 30 个闭包函数共享 folderStates /
 * activeSessions / peerSessions 等可变状态,现在收敛为一个显式管理器类,
 * 依赖(identity / configPath / logger / peerPort)经构造器注入。
 *
 * 职责:
 *  - 共享目录运行期状态(folderStates:索引/执行器/本地索引/忽略规则)与目录级错误采集
 *  - 对端连接:去重书签(peerSessions)、备份会话、断线指数重连、mDNS/配置/入站三路连接入口
 *  - 同步通道生命周期:按目录 devices 指派对账(attach/detach/reconcile)
 *  - 控制面消息:配对/目录邀请/回执/安装包请求,目录清单宣告(folder-sync-list)
 *  - 本地变更扫描(5s 周期由 cli 的定时器驱动)与配置热重载(reloadConfig)
 *  - P2P 自更新(upgradeFromPeer:请求对端 tgz → sha256 校验 → updater 接管)
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { Logger } from 'pino';
import { WebSocket } from 'ws';

import { loadConfig, mutateConfig, folderIdFor, folderIndexKey, folderIndexPath, folderTrashPath, folderVersionsPath, purgeFolderIndex, isUnderDirPrefix, DEFAULT_FS_WATCH_FALLBACK_SCAN_SECS, type FolderIdentity, type GitCommitPendingRecord, type GitDeferredMirrorRecord, type SharedFolderConfig, type GitSyncMode, type ConflictPolicy } from './config.js';
import { FolderWatchHub, DEFAULT_FS_WATCH_DEBOUNCE_MS, type WatchableFolder } from './fs-watcher.js';
import { nextScheduleChangeAt, withinSchedule, formatScheduleSummary, type Schedule } from './schedule.js';
import type { HolidayStore } from './holidays.js';
import { acceptedDevs, checkFolderIdentity, describeIdentityChange, readFolderIdentity, withAcceptedDev, type IdentityChange } from './folder-identity.js';
import { openIndexStore, type IndexStore } from './indexstore.js';
import { createLocalExecutor, resolveSharePath, type LocalExecutor } from './executor.js';
import {
  filterIndexedEntries,
  isHardIgnored,
  isIgnoredPath,
  parseIgnoreRules,
  readFolderIgnoreLines,
  composeIgnoreLines,
  readSyncxIgnoreLines,
  writeSyncxIgnoreLines,
  explainIgnore,
  builtinIgnoreLines,
  type IgnoreRule,
  type IgnoreVerdict,
} from './ignore.js';
import type { WebhookEvent } from './webhook.js';
import { createSyncPeer, type DriftState, type PeerTransport, type ReceiveClaim, type SyncPeer } from './peer.js';
import { freeBytesAt, DISK_GUARD_MIN_FREE_BYTES } from './disk.js';
import { scanFolderAsync } from './scanner.js';
import { slowRequestMs } from './api/perf.js';
import type { IndexEntry } from './index.js';
import { hashBlock, splitIntoBlocks, readBlockAt, chunkHashes, readChunkAt } from './blockstore.js';
import { createVersionVector, incrementVersion, mergeVersions, type VersionVector } from './version.js';
import { recordSyncEvent, setHistoryMaxEvents } from './history.js';
import { parseConflictCopy } from './conflicts.js';
import { TrafficLedger } from './traffic.js';
import type { TrafficStats } from './status.js';
import { encodeSnapshot, decodeSnapshot } from './messages.js';
import { buildFolderDiff, checkDiffAgainstDisk, toSnapshotEntry, type FolderDiff, type SnapshotEntry } from './diff.js';
import { broadcastFolderUpdates } from './broadcast.js';
import { relayToSiblings } from './relay.js';
import { compareContentLimit, imageMimeOf, TEXT_COMPARE_MAX_BYTES } from './file-kind.js';
import { readDriftKnobs, runLocalAudit, type DriftReport } from './drift.js';
import { connectPeer } from './net/client.js';
import { makePeerTransport, attachPeerMessages, sendControlMessage, sendBinaryFrame, type ControlMessage } from './net/wire.js';
import { learnPeerUrl, learnPeerIp, getLanAddresses } from './net/addresses.js';
import { e2eKeyForPeer, wrapTransportBlind } from './e2e.js';
import { hostname as osHostname } from 'node:os';
import { RateLimiter } from './ratelimit.js';
import { isPeerAllowed, addPeer, removePeer, setFolderPaused, setGlobalPaused, setFolderSchedule as persistFolderSchedule, setFolderGitSync as persistFolderGitSync, setFolderConflictPolicy as persistFolderConflictPolicy, setFolderGitStripCoAuthored as persistFolderGitStripCoAuthored, setFolderOnDemand as persistFolderOnDemand, setFolderOnDemandDir as persistFolderOnDemandDir, setFolderPausedFile as persistFolderPausedFile, setFolderE2E as persistFolderE2E, setFolderGitLastCommitHash, setFolderGitRelayPending, setFolderGitBroadcastPending, setFolderGitDeferredMirror as persistFolderGitDeferredMirror, setGlobalSettings as persistGlobalSettings, setScheduleOverride as persistScheduleOverride, setCalendarOverride as persistCalendarOverride, type GlobalSettingsPatch, type FolderE2EPatch } from './devices.js';
import { receiveOffer, makeOfferId, pruneRevokedOffers } from './offers.js';
import { OfferRetryLedger, type TrackedOffer } from './net/offer-retry.js';
import type { DeviceIdentity } from './identity.js';
import type { PeerRuntime, ProgressCounts, RelayActivity, TransferFile, ScheduleState } from './status.js';
import { isBundledRuntime, packSelfTgz, runSelfUpdate, runtimeVersion, sha256Hex } from './selfupdate.js';
import { compareVersions, stripPrerelease } from './upgrade.js';
import { NETWORK_OFFLINE_BACKOFF_MS, offlineAwareReconnectDelay, reconnectDelayMs } from './args.js';
import { hasRoutableInterface } from './net/offline-probe.js';
import { isSelfPeerUrl, localInterfaceAddresses } from './net/peer-address.js';
import { CAP_BINARY1, CAP_DIRECT1, CAP_INDEX_CHUNK1 } from './handshake.js';
import type { DirectControlMessage, DirectService, DirectTransport } from './direct.js';
import { isGitRepo, getLastCommitHash, getCommitInfo, decodeGitPath, hasUncommittedChanges, uncommittedPaths, pathsInHead, autoCommit, workTreeContentAligned, getUncommittedChanges, readFileAtHead, readFileAt, listCommitFiles, getCommitParents, isCommitHash, listRecentCommits, countUnpushedCommits, listUnpushedCommits, GIT_UNPUSHED_LIMIT, gitPush, findGitIndexLock, removeGitIndexLock, getUpstreamCommitHash, listRawCommitMessages, rewriteCommitMessages, type CommitInfo, type GitChangeEntry, type GitCommitEntry, type GitCommitFileEntry, type GitPushResult, type HeadReadResult, type GitIndexLockInfo, type GitIndexLockRemoveResult } from './git-monitor.js';
import { scanEmptyDirs, removeEmptyDirs, type EmptyDirScanResult, type EmptyDirDeleteResult } from './empty-dirs.js';

/** scheduleVerdictFor 的结论:此刻该不该同步、被哪一层挡住、下一个边界何时。 */
export interface ScheduleVerdict {
  inside: boolean;
  /** 临时放行生效中(此时不做任何时段判定)。 */
  overridden?: boolean;
  /** 挡住它的是全局闸门还是目录自己的设置(供文案点名)。 */
  blockedBy?: 'global' | 'folder';
  /** 下一次时段状态可能翻转的时刻(ms);undefined = 无约束。 */
  nextChangeAt?: number;
}

/** 对端 git 提交通知的消息形状(入队、结算、中继共用一份)。 */
type GitCommitNotifyMsg = Extract<ControlMessage, { kind: 'git-commit-notify' }>;

/** 「推送弹窗」每目录一行的数据源(commits 新→旧,最多 GIT_UNPUSHED_LIMIT 条)。 */
export interface UnpushedFolderEntry {
  folderId: string;
  path: string;
  /** 未推送提交总数:独立用 rev-list --count 数的,列表被截断时依然准确。 */
  total: number;
  commits: GitCommitEntry[];
  /** 列表被上限截断(total 超出 GIT_UNPUSHED_LIMIT)。 */
  truncated: boolean;
}

/** 「剔除未推送提交里的 Co-Authored-By」端点成功时的结果。 */
export interface GitStripCoAuthoredUnpushedResult {
  ok: true;
  /** 消息确实因剔除 Co-Authored-By 而变化的提交数(与前端检测口径同一规则)。 */
  stripped: number;
  /** 重写的提交总数(未推送区间长度;重写只改消息,提交个数不变)。 */
  rewritten: number;
}

/** 「Git 自动提交失败」弹窗的数据源:挂起通知、重试状态、失败原因与残留锁现况。 */
export interface GitAutoCommitStatus {
  /** 是否还有一笔提交通知等着结算(放弃自动重试后仍保留,手动重试要用它的提交信息)。 */
  pending: boolean;
  /** 待结算通知的提交信息首行。 */
  commitMessage?: string;
  /** 待结算通知声称改动的文件(展示用,实际提交按工作树全量扫)。 */
  changedFiles: string[];
  /** 本笔已尝试次数。 */
  attempts: number;
  maxAttempts: number;
  /** 下一次自动重试的时刻(ms);缺省 = 没有排定的重试(放弃或退避未起算)。 */
  retryAt?: number;
  /** 自动重试已放弃(次数用尽),等手动重试或下一条通知。 */
  givenUp: boolean;
  /** 最近一次自动提交失败(kind = git-auto-commit)。 */
  error?: { message: string; ts: number };
  /** 当前残留的 index.lock;不存在/非仓库为 null。 */
  lock: GitIndexLockInfo | null;
}

/** 手动重试自动提交的结果。 */
export interface GitAutoCommitRetryResult {
  ok: boolean;
  /** 成功时本机镜像提交 / 当前 HEAD 的哈希。 */
  hash?: string;
  /** 失败原因(git stderr + 可操作提示),或提交仍被延后的说明。 */
  error?: string;
  /** 本次尝试后的计数(成功后归零)。 */
  attempts: number;
}

/** 提交通知的投递回执(销账用),形状见 src/net/wire.ts。 */
type GitCommitAckMsg = Extract<ControlMessage, { kind: 'git-commit-ack' }>;

/** scheduleReconnect 的原因:决定日志措辞(链路断开 vs 拨号失败,见方法注释)。 */
type ReconnectCause = { kind: 'session-closed' } | { kind: 'dial-failed'; error: string };

/**
 * 尚未拿到投递回执的 git 提交通知:**出站广播**与**替别人转发**两条槽共用同一套
 * 投递/销账规则,差别只在目标怎么算(广播 = 该目录全部设备;中继 = 除来源以外)。
 */
interface GitCommitLedger {
  msg: GitCommitNotifyMsg;
  /** 仍未回执的目标设备 id。 */
  targets: string[];
  /**
   * 各目标「本地写成功却始终没回执」的重发次数(仅内存,重启归零)。挡的是永不回执的
   * 旧版本对端:它收到通知会照常处理,只是不回 git-commit-ack,不封顶就会每轮重发。
   */
  attempts: Map<string, number>;
}

/** 台账落盘的记录形状:重发计数不出门(重启后多给几次机会无害,见 attempts)。 */
function toGitPendingRecord(ledger: GitCommitLedger): GitCommitPendingRecord {
  const { msg } = ledger;
  return {
    fromDeviceId: msg.fromDeviceId,
    commitHash: msg.commitHash,
    commitMessage: msg.commitMessage,
    changedFiles: msg.changedFiles,
    ...(msg.diffStat !== undefined ? { diffStat: msg.diffStat } : {}),
    ...(msg.commitSubjects?.length ? { commitSubjects: msg.commitSubjects } : {}),
    parentHash: msg.parentHash,
    targets: ledger.targets,
  };
}

/**
 * 从配置里的待投递记录还原台账(daemon 重启后接着补投)。来源缺失、字段不全或
 * 名单已空都视为无 —— 宁可不投,也不凭一份残缺记录往外发通知(配置可被手改)。
 */
function readGitPending(folderId: string, r: GitCommitPendingRecord | undefined): GitCommitLedger | null {
  if (!r || typeof r.fromDeviceId !== 'string' || !r.fromDeviceId) return null;
  if (typeof r.commitHash !== 'string' || !r.commitHash) return null;
  if (typeof r.commitMessage !== 'string') return null;
  const targets = Array.isArray(r.targets) ? r.targets.filter((d) => typeof d === 'string' && d) : [];
  if (targets.length === 0) return null;
  return {
    targets,
    attempts: new Map(),
    msg: {
      kind: 'git-commit-notify',
      fromDeviceId: r.fromDeviceId,
      folderId,
      commitHash: r.commitHash,
      commitMessage: r.commitMessage,
      // 兼容存量/旧对端写入的 git 引号转义路径(中文名被 core.quotepath 转成
      // `"...\346\265\201..."`),还原时解码成真实路径;已是真实路径则幂等。
      changedFiles: Array.isArray(r.changedFiles) ? r.changedFiles.map(decodeGitPath) : [],
      ...(typeof r.diffStat === 'string' ? { diffStat: r.diffStat } : {}),
      ...(Array.isArray(r.commitSubjects) ? { commitSubjects: r.commitSubjects.filter((s) => typeof s === 'string' && s) } : {}),
      parentHash: typeof r.parentHash === 'string' ? r.parentHash : '',
    },
  };
}

/**
 * 从配置里的漂移台账还原(daemon 重启后自愈继续)。防御性读:字段不全或文件清单
 * 已空都视为无 —— 台账本来就是「等内容到齐」的暂记,残缺记录宁可不认,不能凭它
 * 对工作树乱下判断(配置可被手改)。
 */
function readGitDeferredMirror(r: GitDeferredMirrorRecord | undefined): GitDeferredMirrorRecord | null {
  if (!r || typeof r.hash !== 'string' || !r.hash) return null;
  if (typeof r.message !== 'string') return null;
  // 存量台账可能存着 git 引号转义的中文名路径(见 decodeGitPath),还原时解码,
  // 否则 healDeferredGitMirror 拿转义串查不到本机索引、永远自愈不了。
  const files = Array.isArray(r.files) ? r.files.filter((s) => typeof s === 'string' && s).map(decodeGitPath) : [];
  if (files.length === 0) return null;
  return { hash: r.hash, message: r.message, files };
}

/**
 * 组装镜像提交的提交信息:正文用本批最后一笔的 fullMessage,多于一笔时把其余
 * 提交的 subject(旧→新)附在 body —— 一笔镜像提交里保留整批提交脉络(哈希两侧
 * 本就不同,消息是唯一可对上的线索)。单笔、或通知缺 commitSubjects(旧版对端)
 * 时与原消息一致,不多冗余。
 * 纯函数供目录开关 gitStripCoAuthored 的调用点组合使用(导出供测试)。
 */
export function composeMirrorCommitMessage(msg: GitCommitNotifyMsg): string {
  const rest = (msg.commitSubjects ?? []).slice(0, -1).filter((s) => s.trim());
  if (rest.length === 0) return msg.commitMessage;
  return `${msg.commitMessage}\n\n${rest.join('\n')}`;
}

/** Co-Authored-By 尾注行的匹配:大小写不限,「co」与「authored」之间有无连字符都算。 */
const CO_AUTHORED_BY_RE = /co-?authored-by/i;

/**
 * 从提交信息里剔除 Co-Authored-By 行(目录开关 gitStripCoAuthored 开启时,在
 * composeMirrorCommitMessage 组装出的最终消息上应用):
 * - 剔除**匹配整行**,不只首行 —— 一笔提交可能带多条尾注(多个协作者/多套工具);
 * - 空行紧随被剔除行时一并丢弃,且发生过剔除后收掉消息尾部的空行 ——
 *   否则「正文 + 空行 + 尾注」剔完会在结尾留下悬空的连续空行尾巴;
 * - 没有命中行时原样返回(含返回同一字符串实例),调用点无需关心是否变化。
 */
export function stripCoAuthoredBy(message: string): string {
  const lines = message.split('\n');
  const kept: string[] = [];
  let removed = false;
  for (let i = 0; i < lines.length; i++) {
    if (CO_AUTHORED_BY_RE.test(lines[i]!)) {
      removed = true;
      // 空行紧随剔除行 → 一并跳过,避免中段留下连续空行
      while (i + 1 < lines.length && lines[i + 1]!.trim() === '') i++;
      continue;
    }
    kept.push(lines[i]!);
  }
  if (!removed) return message;
  // 尾注通常挂在消息末尾:剔除后把尾部空行收掉,不留尾巴
  while (kept.length > 0 && kept[kept.length - 1]!.trim() === '') kept.pop();
  return kept.join('\n');
}

/**
 * 自动提交失败时补一句能照着做的提示。index.lock 冲突是 syncx 自己解不开的那一类:
 * 往往是被杀掉的 git 进程留下的残留锁(git 退出时来不及清),而原始报错只给一句
 * 「remove the file manually」。从报错里取出锁路径并报出存在多久、多大,用户才知道
 * 这是陈旧残留而不是别的进程正在提交。
 */
function describeAutoCommitFailure(error: string): string | undefined {
  const lockMatch = /Unable to create '([^']+)': File exists/.exec(error);
  if (!lockMatch) return undefined;
  const lockPath = lockMatch[1]!;
  let info: string;
  try {
    const st = statSync(lockPath);
    const mins = Math.floor((Date.now() - st.mtimeMs) / 60_000);
    info = `已存在${mins >= 1 ? `约 ${mins} 分钟` : '不到 1 分钟'}、${st.size} 字节`;
  } catch {
    return `仓库里有 git 锁文件冲突:${lockPath}(已不可读),下一轮扫描会自动重试`;
  }
  return `仓库里有残留的 git 锁文件 ${lockPath}(${info})。确认没有其它 git 进程在操作后删除它,syncx 会自动重试提交`;
}

/**
 * 收敛提交信息里引用的原消息首行截断:超长的提交主题截到 64 个码点(整个 subject
 * 连前缀仍在一行内可读)。按码点切,避免 slice 劈开代理对。
 */
function truncateGitSubject(line: string, max = 64): string {
  const t = line.trim();
  const chars = [...t];
  return chars.length <= max ? t : `${chars.slice(0, max).join('')}…`;
}

/**
 * 未回执通知的最大重发次数(每次扫描一轮,与邀请台账 offer-retry 同一套口径)。
 * 只累计「本地写成功却没等到回执」的尝试:离线目标不计数、账一直记着 —— 它迟早会回来,
 * 而这时补投正是「内容同步了、提交却永久少一笔」的解药。
 */
const GIT_NOTIFY_MAX_RESENDS = 5;

/**
 * 自动提交本地失败后的重试上限与退避间隔。
 *
 * 失败不丢通知:文件内容已经在工作树里,重试一次就能补上镜像提交;旧做法失败即丢,
 * 只能等下一条提交通知来「顺带扫走」,若对端不再提交,工作树就一直脏着(2026-10-26
 * 实测:残留 index.lock 让四笔提交全部静默失败)。但本地失败可能是持久的(预提交
 * 钩子拒绝、仓库只读),而扫描节拍是 5s —— 不退避就是每 5s 跑一遍 git、刷一屏 WARN,
 * 所以按 60s 间隔重试,上限 5 次(约 4 分钟,与回执台账的口径一致)。
 */
const GIT_AUTO_COMMIT_MAX_ATTEMPTS = 5;
const GIT_AUTO_COMMIT_RETRY_MS = 60_000;
/**
 * 「工作树干净」的观察期:提交通知走控制面、文件内容走数据面,通知常早到几秒。
 * 收到通知却看到干净工作树时,不能立刻判 nothing-to-commit 并结算(结算不可逆:
 * 清空通知 + 推基线,内容随后落盘就再也无人提交)。先按此时长保留通知与基线,
 * 内容一到就走正常镜像提交;期满仍干净才认作真·无变更。取 git-check 节拍的
 * 两倍,给「通知到达 → 首个块开始接收」的 gap 留出至少一轮扫描的余量。
 */
const GIT_CLEAN_WORKTREE_GRACE_MS = 10_000;

/** 一个共享目录的运行期状态:索引、执行器与本地索引,随配置热重载增删。 */
export interface FolderState {
  id: string;
  /**
   * 索引库命名 key(instanceId ?? folderId)。与 wire 身份 id 刻意解耦:
   * wire 用 id 路由,索引按本机实例 key 命名,使「目录实例」与「索引寿命」绑定。
   */
  indexKey: string;
  path: string;
  index: IndexStore;
  executor: LocalExecutor;
  localIndex: Map<string, IndexEntry>;
  ignoreLines: string[];
  transports: PeerTransport[];
  peers: Map<string, SyncPeer>;
  /** transport → 对端设备 id 的映射(attach 时写入,detach 时清理);
   *  用于中转遥测(把中继目标的对端 id 解析出来)与广播/中转的**按设备去重**
   *  (同一设备至多两条连接,同一份增量只发一份,见 broadcast.ts / relay.ts)。 */
  transportDevice: Map<PeerTransport, string>;
  /**
   * 接收认领台账(本目录所有 SyncPeer 共享):同一设备双向两条连接会把同一份
   * 增量各送一次,两条管线并排双落地时,后一次 rename 会覆盖窗口期的本地编辑
   * (静默分叉,2026-09 混版本实测)。规划接收前先认领,已被他人认领则跳过。
   */
  receiveLedger: Map<string, ReceiveClaim>;
  /**
   * drift 哨兵的节流状态(本目录所有 SyncPeer 共享,同 receiveLedger 一个道理):
   * 设备对之间至多两条连接,各挂一份 SyncPeer,而它们审的是同一份本机索引与同一块盘 ——
   * 各记各的话,同一次分叉按连接各报一遍(纯噪音),而轮次序号每次重连归零会让抽样
   * 永远验同一个槽(槽位按 (path, round) 取点)。2026-09-30 双真 daemon 冒烟实测到这两条。
   */
  driftState: DriftState;
  /**
   * drift 哨兵**本地巡检**(验盘那道)的节流状态,与上面那份分开两份。
   *
   * 分开是因为两条腿的触发源不同(一条跟着对端索引交换,一条跟着扫描心跳),而间隔都是半小时:
   * 共用一个 `lastAt` 的话谁先跑谁把整个间隔吃掉,另一条腿就此饿死 —— 表现为「日志里永远只有
   * `peer=…` 那几种行,`peer=local` 一条也没有」,而那是这台机器唯一不依赖对端就能验盘的路径。
   */
  localAuditState: DriftState;
  config: SharedFolderConfig;
  /**
   * 首轮扫描是否只建基线(不写同步记录):索引为空(新目录)时为 true,
   * 存量文件视为基线避免刷屏;索引从盘上恢复(有存量条目)时为 false,
   * 首扫的 diff 是 daemon 离线期间的真实改动,必须记录。首扫完成后清除。
   */
  baselinePending: boolean;
  /**
   * 盘上残留冲突副本数(目录卡「冲突 N」徽标)。冲突副本已列为硬忽略、不进索引,
   * 该计数由每轮扫描顺带盘点(scanFolder.conflictCount)。
   */
  conflictCount: number;
  /**
   * 工作区未提交变更条数(目录卡「Git 改动 N」徽标)。每轮扫描顺带盘点一次
   * (git status 只读、通常 <100ms);与 conflictCount 同一份推送节奏。
   */
  gitChangeCount: number;
  /**
   * 尚未推送到上游分支的提交数(目录卡「未推送 N」徽标)。每轮扫描顺带盘点
   * (rev-list 只读);未设置上游(远程未配置/从未推送)时保持 0,徽标不出现。
   * pushGitFolder / listUnpushedByFolder 完成时立即重算,不必等下一轮扫描。
   */
  gitUnpushedCount: number;
  /**
   * Git 提交同步:上次观测到的 HEAD 提交哈希。null 表示尚未初始化或非 git 仓库。
   * 每次扫描时比对当前 HEAD,不同则说明有新提交,触发广播。自动提交后也更新此字段,
   * 防止把自动提交产生的新哈希误判为「又有一次新提交」而重复广播(死循环防护)。
   */
  lastCommitHash: string | null;
  /**
   * Git 提交同步:已处理过的远端提交哈希集合(去重用)。
   * 对端发来的 commitHash 若已在此集合中,跳过(入队时登记,通知重达不排两次)。
   * 集合大小有上限(见 onGitCommitNotify),超出后淘汰最早的一半,防止无限膨胀。
   */
  processedRemoteCommits: Set<string>;
  /**
   * Git 提交同步:**本机出站广播**的待回执台账(逐目标)。
   * 旧做法是「至少送达一个对端就算成功、随即推进基线」,于是目录配了两台设备时,
   * 一台在线就能把基线推走,另一台(此刻正离线/刚断连)永久收不到这笔通知 —— 内容照样
   * 同步过去,提交却永远少一笔(2026-09-28 实测事故)。现在每个目标各记一笔,
   * 收到它的 git-commit-ack 才摘除;回执不到就每轮扫描补投,基线照常在检测当轮推进
   * (送达保证完全交给台账,不再靠冻住基线重试 —— 那只对「全离线」有效)。
   * 单笔槽位:新提交的广播覆盖旧一笔(接收方 `git add -A` 全量扫,内容随最新一笔一起到)。
   * 与配置里的 `gitBroadcastPending` 同值落盘。
   */
  gitBroadcast: GitCommitLedger | null;
  /**
   * Git 提交同步:对端提交通知的待结算队列。通知由**控制面**送达、可能早于文件
   * 内容经数据面落盘,收到不立即提交(半成品提交会永久定格),由结算步骤等接收
   * 台账排空后执行。新通知覆盖旧通知:提交信息取最新一笔,积压内容一次
   * git add -A 全量扫进(与逐笔通知的净效果一致 —— 本设计不搬运 git 历史)。
   * `viaDeviceId` 记送达它的那一跳(会话)设备 id —— 中继链上通知来源未必与本机
   * 直连;结算闸门按它对账「承载它的会话是否还在」(见 flushPendingGitNotify)。
   */
  pendingGitNotify: { msg: GitCommitNotifyMsg; viaDeviceId?: string } | null;
  /** 挂起等待在途接收期间已打过一条 deferred 日志;抑制每轮扫描重复刷屏,仅日志用。 */
  gitDrainWarned: boolean;
  /**
   * 「初始索引交换未落定 / 通知来源会话不在」开始挡道的时刻(首次观察到时置位,
   * 放行、清队列或暂停时清空)。只给这两类挡法封顶用:它们没有认领保鲜期那样的
   * 自愈时钟,到点强制放行(见 flushPendingGitNotify)。
   */
  gitDrainSince?: number;
  /**
   * 「工作树干净」首次被观察到的时刻(见 GIT_CLEAN_WORKTREE_GRACE_MS)。通知先于
   * 内容到达时工作树暂时干净,不据此立刻结算,而是观察一个短窗口等内容落盘。
   * 内容到达 / 结算 / 新通知覆盖旧槽 / 暂停时清空,观察期内基线保持不动。
   */
  gitCleanSince?: number;
  /**
   * 当前挂起通知的自动提交尝试次数与退避到点时刻(见 GIT_AUTO_COMMIT_MAX_ATTEMPTS)。
   * 本地提交失败不丢通知 —— 工作树里的内容还在,重试就能补上;退避是为了持久性失败
   * (预提交钩子、残留锁)不至于每轮扫描都跑一遍 git。新通知入队时归零:新消息该立刻试。
   */
  gitAutoCommitAttempts: number;
  gitAutoCommitRetryAt?: number;
  /**
   * Git 提交同步:本机镜像提交完成后向其余对端**中继**原始通知,链式拓扑
   * (A—B—C,C 只与 B 配对)的末端因此也能把收到的内容落成提交。
   * 只存尚未拿到回执者(对端离线/握手未完/写了没送到),下一轮扫描补投,全回执即清空。
   * 单笔槽位:下一笔结算的中继会覆盖它 —— 与 pendingGitNotify 同一套取舍,
   * 接收方是 `git add -A` 全量扫,漏投的旧一笔会被下一笔一起带走。
   * 与配置里的 `gitRelayPending` 同值落盘(daemon 重启后这一跳仍能补投,不因重启丢失)。
   */
  gitRelay: GitCommitLedger | null;
  /**
   * Git 提交同步:镜像提交结算后「内容尚未落齐」的**漂移台账**(形状见
   * GitDeferredMirrorRecord;仅本机状态,不进 wire)。
   *
   * 结算(见 flushPendingGitNotify)把通知的 changedFiles 按「工作树内容 vs 本机
   * 索引」拆成两份:对齐的进镜像提交;未对齐的(半途/在途/被改写)不提交,记入
   * 本台账 —— 否则这些文件再也不在任何通知的 changedFiles 里(范围收敛拒绝扫荡),
   * 永远没人提交(2026-11-04 实测残留 17 个脏文件)。每轮扫描的
   * healDeferredGitMirror 逐文件复查,内容到齐即补一笔收敛提交并从台账摘除。
   * 与配置里的 `gitDeferredMirror` 同值落盘(重启不丢,与 gitRelay 同一套不变式)。
   */
  gitDeferredMirror: GitDeferredMirrorRecord | null;
  /**
   * 磁盘守卫当前是否拦着入向接收(checkFolderDiskSpace 判不足时置位)。
   * 解除由守卫复检/扫描心跳完成:空间恢复 → 清目录错误 → 重放各 peer 的积压索引。
   */
  diskBlocked: boolean;
}

/** 一条存活的对端会话:配置热重载新增/移除目录时,对现有连接补建或摘除对应 peer。 */
export interface ActiveSession {
  socket: WebSocket;
  key: Buffer;
  remoteDeviceId: string;
  peers: Map<string, SyncPeer>;
  transports: Array<{ folder: FolderState; transport: PeerTransport }>;
  /** 对端宣告的「它与本机在同步的目录 id 集合」(folder-sync-list 消息)。
   *  undefined = 对端是旧版本(未发送该消息),UI 无法区分「已停止共享」。 */
  remoteFolders?: Set<string>;
  /** 对端宣告的「仍待确认的、来自本机的目录邀请 id 集合」(folder-sync-list)。
   *  空/缺失时 UI 退回「已停止共享」的旧判断。 */
  remotePendingFolders?: Set<string>;
  /**
   * 对端在 kx 中宣告的能力标签(见 handshake.ts PEER_CAPS)。挂**会话**而非 deviceId:
   * 同一设备可能有两双向连接各自握手,能力按连接各算各的。undefined/缺项 = 旧版对端,
   * 本会话数据面走文本 JSON 兼容编码。
   */
  peerCaps?: string[];
}

export interface DeviceLinkInfo {
  online: boolean;
  url?: string;
  remoteFolders?: string[];
  remotePendingFolders: string[];
  version?: string;
  /** 对端主机名(hello 宣告);undefined=旧版本对端未发。 */
  hostname?: string;
  /** 对端运行平台(hello 宣告的 process.platform);undefined=旧版本对端未发,UI 退回字母头像。 */
  platform?: string;
  /** 对端后端形态(node/rust/moonbit);undefined=旧版本对端未发,UI 不展示后端标识。 */
  runtime?: PeerRuntime;
  /** 对端在 kx 里宣告的能力标签(含 direct1);旧版本对端缺省,UI 禁用直发入口。 */
  caps?: string[];
}

/** 内容对比时对端返回的目录索引快照(见 folder-index-request)。 */
export interface PeerSnapshot {
  entries: SnapshotEntry[];
  /**
   * 对端该目录生效的忽略规则行(含内置默认行)。
   * undefined = 对端未提供(旧版本):此时无法判定「差异是规则使然」,
   * 报告会退化为把这类条目一律当成待同步差异。
   */
  ignoreLines?: string[];
  /** 对端此刻的传输进度,用于在报告里提示「可能含传输中的中间态」。 */
  progress?: ProgressCounts;
  /** 本机收齐快照的时刻(毫秒)。 */
  at: number;
}

/** 从对端取回的单个文件内容(只读,见 file-content-request)。 */
export interface PeerFileResult {
  data: Buffer;
  size: number;
  /** 对端该条目的版本向量;同步后据此算两端都认可的新版本。 */
  version?: Array<[string, number]>;
}

/** 一次目录对比的完整结果(Web 弹窗与 CLI 共用同一份 JSON)。 */
export interface FolderDiffResult {
  folderId: string;
  /** 本机该目录的落地路径。 */
  folderPath: string;
  deviceId: string;
  /** 对端版本(来自 hello);undefined = 未知。 */
  deviceVersion?: string;
  /** 对端主机名(hello 宣告);undefined = 旧版本对端未宣告。 */
  deviceHostname?: string;
  /**
   * 本机记录的该对端可达地址(ws://ip:port,手动填写或反向发现学到)。
   * undefined = 尚未学到(只有入站连接且对方未广播端口时)。
   */
  deviceUrl?: string;
  /** 本机主机名:报告里「本机」一栏,便于确认这份报告出自哪台机器。 */
  localHostname: string;
  /** 本机 LAN 地址(IPv4,多网卡时多个);空数组 = 没有非环回地址。 */
  localAddresses: string[];
  /** 对端快照的收齐时刻,报告上标注「数据取自 …」。 */
  remoteAt: number;
  diff: FolderDiff;
  /** 本机此刻的传输进度(全为 0 时不给)。非零说明报告可能含传输中的中间态。 */
  localProgress?: PeerSnapshot['progress'];
  /** 对端快照里带回的它此刻的传输进度。 */
  remoteProgress?: PeerSnapshot['progress'];
}

/**
 * 双栏对比页一次请求的完整结果:在差异分类之外,额外给出**两侧的条目清单**。
 *
 * 差异分类(ADR-0013)刻意不返回 in-sync 的条目 —— 报告里它们没有信息量;
 * 但目录结构视图必须看到「两边都一样的那些文件」,否则用户无法相信「对齐」是完整的。
 * 两侧清单 + 分类结果一起给,前端按路径合并成行即可,不必再猜哪条被折叠了。
 */
export interface FolderCompareResult extends FolderDiffResult {
  /** 本机索引条目(含墓碑:UI 按 deleted 决定是否展示)。 */
  local: SnapshotEntry[];
  /** 对端快照条目。 */
  remote: SnapshotEntry[];
}

/** 单个文件某一侧的状态(内容对比弹窗用)。 */
export interface FileSideState {
  exists: boolean;
  /** 文本内容;二进制 / 过大 / 不存在时为 undefined。 */
  text?: string;
  size?: number;
  binary?: boolean;
  /**
   * 图片预览:该侧是浏览器能解码的图片后缀、且没超图片上限时给出(data 为 base64)。
   *
   * 与 text 并不互斥 —— `.svg` 既是图片又是可读文本,两侧都给,前端在「预览 / 逐行」
   * 之间切换。raster 图片只给 image(`binary` 同时为 true,那是事实)。
   */
  image?: { mime: string; data: string };
  /** 超过体积上限:不回传内容,只给大小(弹窗降级为整文件覆盖)。 */
  tooLarge?: boolean;
  /** 该侧条目的版本向量。 */
  version?: Array<[string, number]>;
  /** 取不到内容的原因(对端离线 / 未共享 / 文件不存在 / 读取失败)。 */
  error?: string;
}

/** GET /api/folders/file 的响应:同一个文件在本机与对端的两侧状态。 */
export interface FileCompareResult {
  folderId: string;
  folderPath: string;
  deviceId: string;
  path: string;
  local: FileSideState;
  remote: FileSideState;
}

/** 对比请求等待对端快照的上限。目录很大时对端要现算摘要 + 分片发送,给足余量。 */
const SNAPSHOT_TIMEOUT_MS = 20_000;
/** 一片多少条:2000 条约几百 KB,远低于单帧上限,又不会把大目录拆成几十片。 */
const SNAPSHOT_CHUNK_ENTRIES = 2000;
/** 片数上限(仅用于校验对端声明的 total,挡异常/恶意消息造成内存膨胀)。 */
const MAX_SNAPSHOT_CHUNKS = 500;
/**
 * 兜底全量重发的抑制窗口(60s):同一 (目录, 对端) 在窗口内已发过「指纹相同」
 * 的全量时,重连后的 2s 兜底不再重发。旧版对端不认指纹消息,每次会话重建都
 * 触发兜底;链路抖动连续重建时就是全目录 × 全量的重发风暴(2026-11-04 实测:
 * 一次抖动 6 目录 × 双 transport 9 连发)。窗口外或指纹变了照发,旧对端的
 * 收敛最坏延迟一个窗口。对齐 MoonBit/Rust 的 INITIAL_FALLBACK_SUPPRESS_MS。
 */
const FULL_INDEX_SUPPRESS_MS = 60_000;

/**
 * 单文件内容对比的体积上限(2 MiB)。
 *
 * 内容要经控制通道以 base64 回传(体积 ×4/3),再进 JSON 交给浏览器做行级差异;
 * 再大既撑爆单帧(chunk 上限 64MB,但大文件会让 UI 卡死),也没有可读性 ——
 * 超限时弹窗降级为「整文件覆盖」,不回传内容。
 */
const FILE_COMPARE_MAX_BYTES = 2 * 1024 * 1024;
/** 等待对端回文件内容 / 写入回执的上限。 */
const FILE_REQUEST_TIMEOUT_MS = 20_000;

/**
 * 进度是否表示「此刻真的有传输在跑」。
 *
 * 目录卡的进度是常态存在的(每个共享目录都有一条,空闲时为 0/0/0),所以判断
 * 「要不要提醒用户报告可能含中间态」不能只看字段有没有,必须看数值。
 */
function isTransferring(p: { pending: number; sending: number; receiving: number }): boolean {
  return p.pending + p.sending + p.receiving > 0;
}

/**
 * Buffer → 文本;二进制返回 undefined。
 *
 * 判据不只是「含 NUL」:UTF-16 / 部分单字节编码的文件不含 NUL 却也不是可读文本,
 * 故再补一道 UTF-8 往返校验(解码后重新编码必须与原文逐字节相同)。
 */
function decodeText(data: Buffer): string | undefined {
  if (data.length === 0) return '';
  if (data.subarray(0, Math.min(data.length, 8192)).includes(0)) return undefined;
  const text = data.toString('utf8');
  return Buffer.compare(Buffer.from(text, 'utf8'), data) === 0 ? text : undefined;
}

export interface SessionManagerDeps {
  identity: DeviceIdentity;
  configPath: string;
  /** 配置目录(索引库/pid 等落盘位置)。 */
  configDir: string;
  /** 本机 peer 监听端口(出站拨号时对端会回校,这里仅作为 connectPeer 参数)。 */
  peerPort: number;
  logger: Logger;
  /**
   * 对外可见状态可能已变(设备上下线、对端版本/目录清单、邀请与错误增删、
   * 扫描结果、接收落地)。控制面的状态推送通道据此实时刷新 Web UI。
   *
   * 这是「低延迟」入口,不是「唯一」入口:状态推送另有兜底重算,所以这里漏打一个
   * 通知点只表现为「该变化晚几秒到界面」,不会永久不刷新。多个通知点合并在一个
   * 窗口内也只推一帧,因此宁可多打不可漏打。
   */
  onStatusChanged?: () => void;
  /**
   * 同步事件 Webhook 出口(完成/冲突/错误三类,见 webhook.ts)。
   * cli 注入通知器的 notify(火后忘);不注入 = 事件只走界面,不外推。
   */
  onWebhookEvent?: (ev: WebhookEvent) => void;
  /**
   * 在网判据(无网自动挂起,见 checkNetworkState):缺省用 os.networkInterfaces()
   * 找非回环可用接口。测试/特殊环境可注入替身。
   */
  probeNetwork?: () => boolean;
  /**
   * 网络恢复回调(offline→online 翻转时调用一次):cli 接 discovery.kick() 立即
   * 补一轮 mDNS 广播+查询,不等下一个 30s tick。离线翻转不回调(mDNS 是门控暂停)。
   */
  onNetworkRecovered?: () => void;
  /**
   * 节假日日历(见 holidays.ts):时段规则里的「工作日/休息日」据此判定。
   * 不注入 = 按星期几退化。判定路径只在内存里查,永不触网。
   */
  holidays?: HolidayStore;
  /**
   * 性能探针落点(与 api/perf.ts 的 PerfLog 同形):扫描耗时探针经它与慢请求、
   * 事件循环卡顿走同一条日志线(--log-file 持久化)。cli 注入 logger.info;
   * 缺省(测试/最小 deps)不接,扫描计时完全静默。
   */
  perfLog?: (line: string) => void;
  /**
   * 兜底全量扫描间隔变化回调(watch 降级 / fsWatch 设置变更时触发):cli 据此重挂
   * 兜底定时器,让「watcher 正常 = 分钟级兜底、不可用 = 原扫描节奏」即时生效。
   * 缺省不接(测试/最小 deps 静默);当前值也可随时经 fallbackScanIntervalMs() 查询。
   */
  onFallbackScanIntervalChanged?: (intervalMs: number) => void;
  /**
   * 设备间直发服务(ADR-0028)。由 cli 建好后传入:它持有 `<configDir>/inbox`,
   * 协议消息经本管理器的会话收发,状态变更走 onStatusChanged 推给 Web UI。
   * 测试里的最小 deps 可以不传 —— 直发消息在这种情况下按未知 kind 忽略。
   */
  direct?: DirectService;
}

export class SyncSessionManager {
  /** 每个共享目录独立的索引/执行器/本地索引状态(可变:配置热重载可新增/移除目录)。 */
  folderStates: FolderState[];

  private readonly identity: DeviceIdentity;
  private readonly configPath: string;
  private readonly configDir: string;
  private readonly peerPort: number;
  private readonly logger: Logger;
  /** 状态变更通知(见 SessionManagerDeps.onStatusChanged);缺省为空操作。 */
  private readonly notifyStatus: () => void;
  /** Webhook 事件出口(见 SessionManagerDeps.onWebhookEvent);缺省为空操作。 */
  private readonly emitWebhook: (ev: WebhookEvent) => void;
  /** 在网判据(见 SessionManagerDeps.probeNetwork)。 */
  private readonly probeNetwork: () => boolean;
  /** 网络恢复回调(见 SessionManagerDeps.onNetworkRecovered)。 */
  private readonly onNetworkRecovered?: () => void;
  /** 性能探针落点(见 SessionManagerDeps.perfLog);缺省不接,扫描计时静默。 */
  private readonly perfLog?: (line: string) => void;
  /** 兜底扫描间隔变化回调(见 SessionManagerDeps.onFallbackScanIntervalChanged);缺省不接。 */
  private readonly onFallbackScanIntervalChanged?: (intervalMs: number) => void;
  /** 设备间直发服务(见 SessionManagerDeps.direct);缺省 = 不启用直发。 */
  private readonly direct?: DirectService;
  /**
   * 当前是否在网(无非回环可用接口 = 离线)。驱动三件事:重连退避拉长、mDNS
   * 广播门控、恢复时立即补拨。**不影响**扫描与心跳 —— 扫描照跑才能把本地改动
   * 记进索引,网络恢复时两侧索引仍相等,指纹跳过(见 peer.beginInitialIndexExchange)
   * 才能继续生效;心跳照发才能及时收割死 socket(对死 socket 的 ping 是零成本空操作)。
   */
  private networkOnline = true;
  /**
   * 各目录上一轮进度快照是否「真的有传输在跑」—— 传输完成(completed)事件的边沿
   * 检测状态:getSyncProgress 每次聚合时翻转,置落沿即发一条(见该函数)。
   */
  private readonly folderWasTransferring = new Map<string, boolean>();
  /** 目录错误 → webhook 的去重:同一目录同一条错误只外推一次(扫描会反复记同一错误)。 */
  private readonly lastWebhookError = new Map<string, string>();
  /**
   * 回溯清理的节流键:每个目录最近一次执行「规则变更回溯清理」时的 ignoreLines 指纹。
   * 扫描每轮都会跑,但清理是 O(索引条数)×规则数的全表遍历,弱机上不便宜 —— 只在
   * 规则内容真正变化后的第一轮执行(createFolderState 装载时已用同批规则清过,首轮
   * 天然跳过;之后的轮次键相同直接短路)。
   */
  private readonly lastPurgeRulesKey = new Map<string, string>();
  /**
   * folder-sync-list 日志降噪:记每个对端最近一条 info 日志的「消息内容指纹 + 时刻」。
   * 会话建立/重连会让对端在 1 秒内重播同一份宣告 6-10 条(生产日志实证),内容没变
   * 就是纯噪声 —— 重复期间降 debug,内容指纹(含 pendingFolderIds)变了才回到 info。
   * 状态更新(remoteFolders / notifyStatus)不受降噪影响,永远照常执行。
   */
  private readonly lastFolderSyncListSig = new Map<string, { sig: string; atMs: number }>();

  // --- 目录级同步错误采集(Web UI 目录卡上的错误提示) ---
  // 记录每个目录最近一次同步失败的错误信息(内存态,不落盘);同一目录再次出错覆盖,
  // 一轮完整扫描无新错误则清除(问题自愈后提示自动消失)。
  private readonly folderErrorsState = new Map<string, { message: string; ts: number; kind?: string; identityChange?: IdentityChange }>();
  // --- 传输流量统计(流量面板:累计字节 + 5min 窗口采样环,内存态、重启清零)---
  private readonly traffic = new TrafficLedger();
  // 待清理索引库:removeFolder 时登记「目录实例 key」,等配置热重载关闭该目录的
  // 索引连接后再删文件,规避 Windows 下 unlink 打开中的库报 EBUSY。
  // 注:这只是「尽早清理」的优化,正确性不依赖它 —— 目录实例化(instanceId)保证新实例
  // 永远打开新文件名的空库,残留的旧库即便没删掉也不会被复用;启动时的孤儿回收会兜底清掉。
  private readonly pendingIndexPurge = new Set<string>();

  // --- 对端连接去重与断线重连 ---
  // mDNS 重播 + config.peers 主动连接 + 双向同时拨号会在同一对端上产生重复连接。
  // 模型:peerSessions 是「与某对端的当前会话」书签,只指向 socket 存活的会话;
  // 重复连接照常注册(消息 handlers 可收数据)作为备份,但不抢书签;本机多余的
  // 出站拨号在拨号侧直接关闭。书签会话断开时先把书签移交给其余存活会话,
  // 没有才清书签并排定重连。
  // 旧实现按连接计数放行并无条件覆盖书签:书签被覆盖到一条随即被对端关闭的
  // 连接上 → 书签孤儿化,sendControlTo 永远失败,设备却显示在线,
  // 邀请/回执全部静默丢失(曾导致「添加共享目录对端收不到确认」)。
  // 记录由本机主动发起(outbound)的连接的 URL,断线后可按 URL 重连;
  // 入站连接(url 未知)依赖对端重连。
  private readonly outboundPeerUrls = new Map<string, string>();
  /**
   * 本机经反向发现**实际写进 config.peers** 的地址(deviceId → url)。
   *
   * 有了这层归属,对端换 IP(手机开关 WiFi / DHCP 续租)时才能把**自己写过的那条**摘掉
   * 再写新地址,而不是只追加 —— 否则 peers 里逐月堆积拨不通的僵尸条目,每条都占一轮
   * 30s 退避重连(实测某台机留着手机三个历史地址)。只记本机写的那条:用户手填的地址
   * 永远不被自动删除,多实例同机(同一 host 不同端口)也不会被误伤。
   */
  private readonly writtenPeerUrls = new Map<string, string>();
  private readonly reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly reconnectAttempts = new Map<string, number>();
  /**
   * (folderId:remoteDeviceId) → 最近一次兜底/被索要全量的时刻与本机指纹:
   * 抑制闸的跨 attach 记忆(会话重建不清,见 FULL_INDEX_SUPPRESS_MS 与
   * gateFullIndexResend)。条目两个标量字段,规模以「目录 × 对端」为上界,
   * 不做主动清理。
   */
  private readonly fullIndexSent = new Map<string, { at: number; fingerprint: string }>();
  // 跟踪所有 peer socket(入站 + 出站),关闭时统一断开,避免客户端 socket
  // 保持事件循环活跃导致进程无法退出。
  private readonly peerSockets = new Set<WebSocket>();
  // 存活会话注册表:配置热重载新增/移除目录时,对现有连接补建或摘除对应目录的 peer
  private readonly activeSessions: ActiveSession[] = [];
  // 按对端 deviceId 索引的存活会话:用于向已连接对端推送 control 控制面消息
  // (配对请求 / 目录共享邀请 / 确认回执)。离线对端查不到即跳过(连接建立时会自动补发)。
  private readonly peerSessions = new Map<string, ActiveSession>();
  /**
   * 对端经 hello 宣告的运行版本 / 主机名 / 平台,按 deviceId 存储,与「书签会话」解耦。
   * 任意一条与该对端的存活会话收到 hello 都更新此 map,因此设备卡显示的对端版本 /
   * 主机名 / 操作系统图标不再受「书签会话 ≠ 实际收到 hello 的会话」影响 —— 双连接 /
   * 重连 / 书签迁移等拓扑抖动下均稳定,不会再偶发「版本未知」。
   */
  private readonly peerInfo = new Map<string, { version?: string; hostname?: string; platform?: string; runtime?: PeerRuntime }>();
  /**
   * 心跳存活探测:每个 peer socket 自最近一次 ping 起是否收到过 pong。
   * 网络分区 / 对端静默掉线时,本端 socket 仍停留在 OPEN 状态,sessionAlive 据此
   * 误判为「在线」→ 设备卡常显在线、却永远收不到数据(孤儿 peer)。靠应用层
   * ping/pong 探活,连续未回 pong 的 socket 由心跳强制 terminate,触发 close 清理
   * 并排定重连,杜绝僵尸在线。
   */
  private readonly peerLiveness = new Map<WebSocket, boolean>();
  /**
   * 上一轮心跳时各 socket 的写缓冲字节数(见 outboundDrainObserved)。
   * 探活判死前用它区分「链路忙」与「对端已死」:这是大索引帧拖死 ping/pong 的
   * 误杀保护(ADR-0027),不是新的超时机制。
   */
  private readonly peerOutboundBytes = new Map<WebSocket, number>();
  /** 心跳定时器句柄;close() 时清除,避免阻止 daemon 退出。 */
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  /** git 提交检测心跳定时器句柄;close() 时清除(见 startGitCheckTimer)。 */
  private gitCheckTimer: ReturnType<typeof setInterval> | undefined;
  /**
   * git 结算/检测一轮的进行中标志。git 调用异步化后 checkGitCommits 会让出主线程,
   * 5s 定时器与扫描节拍可能并发重入 —— 两轮叠加会对同一批通知重复结算/重复提交。
   * 重入直接跳过(下一轮心跳自然会补上),与旧同步版「天然原子」行为对齐。
   */
  private gitCheckRunning = false;
  /** git 徽标独立刷新定时器句柄;close() 时清除(见 startGitBadgeTimer)。 */
  private gitBadgeTimer: ReturnType<typeof setInterval> | undefined;
  /** 最近的中转活动环形缓冲(ADR-0014 遥测);上限 100,溢出丢弃最旧。仅供拓扑视图展示。 */
  private readonly relayActivity: RelayActivity[] = [];
  private static readonly RELAY_ACTIVITY_CAP = 100;
  /** 等待对端 self-binary-response 的挂起请求(requestId → resolver)。 */
  private readonly pendingBinary = new Map<string, (resp: Extract<ControlMessage, { kind: 'self-binary-response' }>) => void>();
  /**
   * 出站邀请的「至少一次」投递台账(见 net/offer-retry.ts):把邀请自愈窗口从
   * 「等下次会话重播」缩到 5 秒。接收方处理邀请即回 offer-receipt;旧版本对端
   * 不回,重发 5 次自动放弃,接收侧幂等去重使重发无害。
   */
  private readonly offerLedger = new OfferRetryLedger({
    send: (message, target) => this.sendControlTo(target, message),
    log: (text) => this.logger.info(`[offer-retry] ${text}`),
  });
  /**
   * 等待对端索引快照的挂起请求(requestId → 累积分片)。内容对比功能用:
   * 快照按片返回,集齐 total 片才 resolve;超时或对端明确报错则 reject。
   * 与 pendingBinary 分开存放:对比请求允许并发(多个目录/多个对端同时比),
   * 键都是随机 requestId,互不干扰。
   */
  private readonly pendingSnapshots = new Map<
    string,
    {
      folderId: string;
      total: number;
      chunks: Map<number, SnapshotEntry[]>;
      ignoreLines?: string[];
      progress?: PeerSnapshot['progress'];
      resolve: (result: PeerSnapshot) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  /**
   * 等待对端「单个文件内容」的挂起读请求(requestId → resolve/reject)。
   * 双栏对比页用:文件内容按需索取,一次响应即完成(不像快照要分片),
   * 故用最简单的 pending 形态。
   */
  private readonly pendingPeerFiles = new Map<
    string,
    {
      resolve: (result: PeerFileResult) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  /** 等待对端「已按指定内容落盘」回执的挂起写请求。 */
  private readonly pendingPeerWrites = new Map<
    string,
    {
      resolve: () => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  /** 扫描重入保护(见 runScan)。 */
  private scanning = false;
  /** 扫描进行中新收到的触发不丢弃,合并成「本轮跑完补跑一轮」(见 runScan)。 */
  private scanQueued = false;
  /**
   * 扫描进行中排队补跑请求的口径:undefined = 全扫;Set = 只扫这些脏目录。
   * 多个排队请求合并时脏目录取并集,一旦混入全扫请求即整体退化为全扫(见 runScan)。
   */
  private queuedDirtyFolders?: Set<string>;
  /**
   * drift 哨兵本地巡检的两个旋钮(抽样条数 / 最小间隔),构造时读一次 —— 与 peer 侧
   * 「建管线时读」同一口径(见 drift.ts 的 readDriftKnobs)。`sampleN === 0` 整道关掉。
   */
  private readonly driftSampleN: number;
  private readonly driftIntervalMs: number;
  /**
   * 上一轮已写进同步历史的漂移检出指纹(目录 → 指纹集合)。
   *
   * 一个没人修的漂移会**每一轮都命中**:哨兵半小时一轮,不去重的话同一处不一致一天能往
   * 时间线里灌 48 条,真正的新事件反而被埋掉。只跟**紧邻的上一轮**比 —— 修好之后又坏是
   * 新的交付事件,该记;去掉这段内存也没关系,最多重启后把当轮重记一遍。
   */
  private driftReported = new Map<string, Set<string>>();
  /**
   * 全局暂停开关(config.paused 的内存镜像):为 true 时所有目录的数据面停摆。
   * 构造时从配置读取,热重载 / setGlobalPaused 时同步;各目录自己的 paused
   * 存在 folder.config 上,两者任一生效即视为暂停(见 folderPausedNow)。
   */
  private globalPaused = false;
  /**
   * 文件系统监听驱动扫描总开关(config.fsWatchEnabled 的内存镜像,缺省 true):
   * false = 不建任何 watcher,扫描退回纯定时节奏。
   */
  private fsWatchEnabled = true;
  /**
   * 兜底全量扫描间隔(秒,config.fsWatchFallbackScanSecs 的内存镜像,缺省 600):
   * watcher 正常工作时定时全扫只做兜底;watcher 不可用时本值不生效(退回原节奏)。
   */
  private fsWatchFallbackScanSecs = DEFAULT_FS_WATCH_FALLBACK_SCAN_SECS;
  /**
   * 是否同步 `node_modules`(config.syncNodeModules 的内存镜像,缺省 false = 忽略):
   * 拼忽略规则时决定内置默认要不要带 `node_modules` 那一行(见 ignore.ts 的
   * builtinIgnoreLines)。与 fsWatch 那组一样是全局设置镜像,构造/热重载/
   * setGlobalSettings 三处同步。
   */
  private syncNodeModules = false;
  /**
   * 文件系统监听 hub(见 fs-watcher.ts)。惰性创建:由 daemon 装配点 startFolderWatchers()
   * 显式启动(cli 在 manager 就绪后调用);单元测试不调用则完全不建 watcher,行为与
   * 旧架构一致。此后每轮扫描 / 暂停翻转 / 配置热重载都会经 syncWatchers 对账集合。
   */
  private watchHub?: FolderWatchHub;
  /**
   * 电源守卫(powerguard.ts)上报的挂起原因:非空时所有目录数据面视同暂停,
   * 与 globalPaused 独立叠加(恢复守卫不影响用户手动暂停,反之亦然)。
   * 由 cli 在 onStateChange 里经 setPowerGuardReason 注入;非 Windows 恒为 null。
   */
  private powerGuardReason: string | null = null;
  /**
   * 推送的重入闸:并发跑同仓库的 `git push` 会抢 .git 锁,第二个请求直接拒绝。
   * 推送是长网络操作(单目录最长 120s),没有这道闸,连点两下就会让两侧结果互相打架。
   */
  private gitPushRunning = false;
  /**
   * 剔除未推送提交 Co-Authored-By 的 filter-branch 重写进行中(重入闸,见
   * stripGitCoAuthoredUnpushed)。与 gitPushRunning 互斥:重写正在把未推送区间的
   * 提交对象换成一串新对象、结束时把分支指向新链,期间叠加 git push / 再一次重写 /
   * 自动提交都会互相踩踏(自动提交的新提交会悬在被替换的旧链上、随重写孤儿化)。
   */
  private gitRewriteRunning = false;
  /**
   * 剔除重写的**入场闸**(异步化配套):git 调用改异步后,stripGitCoAuthoredUnpushed
   * 的预检(上游/消息/工作区)会让出主线程,真正的 gitRewriteRunning 置位被推迟到
   * 重写启动那一刻 —— 预检期间第二个并发调用会穿过闸门跟着跑 filter-branch,两个
   * 重写进程在同一个 .git-rewrite 工作目录上相撞(实测 cd: .git-rewrite: No such file)。
   * 入场闸在方法入口**同步**置位、finally 清除,把「剔除进行中」的判定提前到第一个
   * await 之前,语义与旧同步版一致。
   */
  private gitRewriteStarting = false;
  /**
   * 全局发送带宽上限(config.maxSendKbps 的内存镜像,KB/s):目录未单独配置
   * maxBandwidthKbps 时的兜底默认。构造时读取,热重载 / setGlobalSettings 时同步;
   * 生效点是 transport 的令牌桶(attach 时创建),改值后由 rebuildRateLimitedTransports
   * 重建「未单独限速」目录的通道让它立即生效。
   */
  private maxSendKbps?: number;
  /**
   * 每路径版本份数上限(config.versionsPerPath 的内存镜像)。上限是 executor 闭包常量,
   * 改值后由 rebuildExecutors 重建全部执行器生效。
   */
  private versionsPerPath?: number;
  /** 各配置时段目录最近一次观察的「数据面是否应活动」签名,供边界巡检识别翻转。 */
  private scheduleSignature = '';
  /**
   * 全局同步时段(config.syncSchedule 的内存镜像):与目录时段是**交集** —— 全局是这台
   * 机器的硬闸门(省电/省流量的纪律),目录只能在其内再收窄,不能反向放宽。
   */
  private syncSchedule?: Schedule;
  /** 临时放行的到期时刻(ms);到点由巡检节拍收回。只解时段,不解手动暂停与电源守卫。 */
  private scheduleOverrideUntil?: number;
  /** 节假日日历(注入;缺省 = 无日历,「工作日」退化为按星期几判,见 scheduleVerdictFor)。 */
  private readonly holidays?: HolidayStore;
  /**
   * 下一个时段边界的精确定时器:60s 巡检的粒度太粗(边界最多延迟一分钟生效,且放行到期
   * 会「多开几分钟」),这里按算出的 nextChangeAt 挂一次性 timer 准点醒来。unref,不拖退出。
   */
  private scheduleWake?: NodeJS.Timeout;
  /** 同步时段边界巡检定时器(见 checkScheduleTransitions)。 */
  private scheduleTimer?: NodeJS.Timeout;
  /**
   * close() 之后置位:随后 socket 的 close 事件**不得再排定重连**。
   * 优雅关闭时 close() 会 terminate 所有 peer socket,而 terminate 触发的 close
   * 事件是异步到达的 —— 那时 close() 早已清空 reconnectTimers 并返回,于是关闭
   * 路径上反而会新排一个 0~30s 的重连定时器(未 unref),既把正在退出的 daemon
   * 钉在事件循环里,又可能真的向外拨号。与「peer socket 未 terminate 导致进程
   * 无法退出」同源,由本标志兜底。
   */
  private closed = false;

  constructor(deps: SessionManagerDeps, initialFolders: SharedFolderConfig[]) {
    this.identity = deps.identity;
    this.configPath = deps.configPath;
    this.configDir = deps.configDir;
    this.peerPort = deps.peerPort;
    this.logger = deps.logger;
    this.notifyStatus = deps.onStatusChanged ?? ((): void => {});
    this.emitWebhook = deps.onWebhookEvent ?? ((): void => {});
    this.probeNetwork = deps.probeNetwork ?? hasRoutableInterface;
    this.onNetworkRecovered = deps.onNetworkRecovered;
    this.holidays = deps.holidays;
    this.perfLog = deps.perfLog;
    this.onFallbackScanIntervalChanged = deps.onFallbackScanIntervalChanged;
    this.direct = deps.direct;
    // drift 哨兵本地巡检的旋钮:构造时读一次,与 peer 侧建管线时读的是同一对环境变量
    const driftKnobs = readDriftKnobs();
    this.driftSampleN = driftKnobs.sampleN;
    this.driftIntervalMs = driftKnobs.intervalMs;
    // 全局开关与全局设置都是 config.json 的顶层字段,不在 initialFolders 里:构造时读一次
    const bootConfig = loadConfig(deps.configPath);
    this.globalPaused = bootConfig.paused === true;
    this.maxSendKbps = bootConfig.maxSendKbps;
    this.versionsPerPath = bootConfig.versionsPerPath;
    this.fsWatchEnabled = bootConfig.fsWatchEnabled !== false;
    this.fsWatchFallbackScanSecs = bootConfig.fsWatchFallbackScanSecs ?? DEFAULT_FS_WATCH_FALLBACK_SCAN_SECS;
    this.syncNodeModules = bootConfig.syncNodeModules === true;
    this.syncSchedule = bootConfig.syncSchedule;
    this.scheduleOverrideUntil = bootConfig.scheduleOverrideUntil;
    setHistoryMaxEvents(bootConfig.historyMaxEvents);
    this.folderStates = initialFolders.map((f) => this.createFolderState(f));
    // 启动即探一次:带着关掉的 WiFi 起的 daemon 直接进离线形态(退避拉长/mDNS 停发),
    // 不用等第一个心跳 tick 才发现
    this.refreshNetworkStateAndApply();
    this.startHeartbeat();
    this.startScheduleTicker();
    this.startGitBadgeTimer();
  }

  /**
   * 时段巡检:每分钟核对一次「各目录此刻该不该活动 + 临时放行是否到期」,状态签名变了
   * 就统一对账(出窗口摘数据通道、进窗口重挂 + 补扫)。
   *
   * 固定 60s 节拍之外,还会按算出的**最近边界时刻**挂一次性定时器准点醒来(见
   * armScheduleWake)—— 边界远于两个节拍时不必挂精确定时器,60s 兜底足矣;但「临时
   * 放行到期」晚一分钟收就等于多放行一分钟,那条必须准点。
   */
  private startScheduleTicker(): void {
    this.scheduleTimer = setInterval(() => {
      if (this.closed) return;
      this.checkScheduleTransitions();
    }, 60_000);
    this.scheduleTimer.unref?.();
    // 先跑一次登记基线签名:否则启动后第一次巡检会被当成「翻转」,凭空对账 + 补扫
    this.checkScheduleTransitions();
  }

  /** 当前生效的临时放行到期时刻(ms);未在放行中 = undefined。 */
  scheduleOverrideUntilAt(now: number = Date.now()): number | undefined {
    return this.scheduleOverrideActive(now) ? this.scheduleOverrideUntil : undefined;
  }

  /** 此刻是否处于临时放行中(只豁免时段约束,手动暂停与电源守卫照旧生效)。 */
  private scheduleOverrideActive(nowMs: number): boolean {
    return this.scheduleOverrideUntil !== undefined && this.scheduleOverrideUntil > nowMs;
  }

  /**
   * 单个目录此刻的时段结论。全局与目录时段取**交集**(全局是硬闸门),任一在窗口外即
   * 不活动,并给出「被谁挡住」与下一个边界时刻(横幅/徽标据此写「23:00 自动恢复」)。
   * 临时放行期间一律视为窗口内(同时解开全局与目录两层)。
   * 「工作日/休息日」按注入的节假日日历判;没有日历数据时退化为按星期几,绝不为
   * 「拉不到节假日接口」把目录锁死(见 holidays.ts 的三条硬约束)。
   */
  scheduleVerdictFor(folder: FolderState, now: Date = new Date()): ScheduleVerdict {
    if (this.scheduleOverrideActive(now.getTime())) return { inside: true, overridden: true };
    const holidays = this.holidays;
    const isWorkday = holidays ? (d: Date): boolean => holidays.isWorkday(d) : undefined;
    const globalNext = nextScheduleChangeAt(this.syncSchedule, now, isWorkday);
    const folderNext = nextScheduleChangeAt(folder.config.schedule, now, isWorkday);
    if (!withinSchedule(this.syncSchedule, now, isWorkday)) {
      return { inside: false, blockedBy: 'global', nextChangeAt: globalNext ?? folderNext };
    }
    if (!withinSchedule(folder.config.schedule, now, isWorkday)) {
      return { inside: false, blockedBy: 'folder', nextChangeAt: folderNext ?? globalNext };
    }
    const both = [globalNext, folderNext].filter((x): x is number => x !== undefined);
    return { inside: true, nextChangeAt: both.length > 0 ? Math.min(...both) : undefined };
  }

  /** 核对状态签名,变了就对账 + 补扫;同时挂好下一次精确唤醒。 */
  private checkScheduleTransitions(): void {
    const now = new Date();
    let signature = this.scheduleOverrideActive(now.getTime()) ? 'override' : '';
    let earliest: number | undefined;
    const consider = (at: number | undefined): void => {
      if (at !== undefined && (earliest === undefined || at < earliest)) earliest = at;
    };
    for (const folder of this.folderStates) {
      const v = this.scheduleVerdictFor(folder, now);
      signature += `|${folder.id}:${v.inside ? 1 : 0}`;
      consider(v.nextChangeAt);
    }
    consider(this.scheduleOverrideUntil);

    // 首轮只登记基线(启动时 reconcile 已按实时状态对过账),不触发对账
    const flipped = this.scheduleSignature !== '' && signature !== this.scheduleSignature;
    this.scheduleSignature = signature;
    this.armScheduleWake(earliest);
    if (!flipped) return;
    this.logger.info(`sync schedule window ${this.scheduleVerdictSummary(now)}`);
    this.applyPausedState();
    // 进入窗口:把停摆期间的本地改动扫出来广播(重挂通道只互发索引,新文件要靠扫描发现)
    void this.runScan();
  }

  /** 一次性精确唤醒:边界到点立刻重算,不等下一个 60s 节拍;远于两个节拍就不挂。 */
  private armScheduleWake(at: number | undefined): void {
    if (this.scheduleWake) {
      clearTimeout(this.scheduleWake);
      this.scheduleWake = undefined;
    }
    if (at === undefined || this.closed) return;
    const delay = Math.max(at - Date.now(), 200);
    if (delay > 2 * 60_000) return;
    this.scheduleWake = setTimeout(() => {
      this.scheduleWake = undefined;
      if (!this.closed) this.checkScheduleTransitions();
    }, delay);
    this.scheduleWake.unref?.();
  }

  /** 日志用的一句话摘要:哪些目录被时段挡住、被谁挡。 */
  private scheduleVerdictSummary(now: Date): string {
    if (this.folderStates.length === 0) return '(无共享目录)';
    return this.folderStates
      .map((f) => {
        const v = this.scheduleVerdictFor(f, now);
        if (v.overridden) return `${f.id}=放行中`;
        return v.inside ? `${f.id}=窗口内` : `${f.id}=窗口外(${v.blockedBy})`;
      })
      .join(' ');
  }

  /**
   * 全部目录此刻的时段结论(folderId → state),供状态页下发。
   * 判定只在后端做一份:前端只渲染这个结果 —— 曾经前后端各写一份 isWithinSchedule,
   * 规则复杂化后必然漂移。
   */
  scheduleStates(now: Date = new Date()): Record<string, ScheduleState> {
    const out: Record<string, ScheduleState> = {};
    for (const folder of this.folderStates) {
      const v = this.scheduleVerdictFor(folder, now);
      out[folder.id] = {
        inside: v.inside,
        ...(v.overridden ? { overridden: true } : {}),
        ...(v.blockedBy ? { blockedBy: v.blockedBy } : {}),
        ...(v.nextChangeAt !== undefined ? { nextChangeAt: v.nextChangeAt } : {}),
        summary: formatScheduleSummary(folder.config.schedule),
      };
    }
    return out;
  }

  /**
   * 顶部横幅的状态:什么时候该提示「当前不在同步时段内」。
   * 刻意只在「没有任何目录在同步、且原因确实是时段」时出现 —— 多目录机器上「部分目录
   * 在时段外」是常态,常驻横幅就成了噪音。手动暂停/电源守卫各有自己的提示,不混进来。
   */
  scheduleBannerState(now: Date = new Date()): {
    visible: boolean;
    blockedBySchedule: number;
    total: number;
    nextChangeAt?: number;
    overrideUntil?: number;
  } {
    const total = this.folderStates.length;
    let blockedBySchedule = 0;
    let next: number | undefined;
    let anyActive = false;
    for (const f of this.folderStates) {
      // 手动暂停 / 全局暂停 / 电源守卫各有各的徽标与文案,不记进时段的账:
      // 否则「用户自己按了暂停」会被横幅说成「因为时段所以不同步」,归错因
      if (this.globalPaused || this.powerGuardReason !== null || f.config.paused === true) continue;
      const v = this.scheduleVerdictFor(f, now);
      if (v.inside) {
        anyActive = true;
        continue;
      }
      blockedBySchedule++;
      if (v.nextChangeAt !== undefined && (next === undefined || v.nextChangeAt < next)) next = v.nextChangeAt;
    }
    const overrideUntil = this.scheduleOverrideActive(now.getTime()) ? this.scheduleOverrideUntil : undefined;
    return {
      // 放行中必须继续显示:横幅此刻的内容是「剩余时间 + 一键取消」,收起就等于让用户
      // 对着一个看不见的定时开关。其余情况:确有目录因时段停着、且没有任何目录在同步。
      visible: overrideUntil !== undefined || (blockedBySchedule > 0 && !anyActive),
      blockedBySchedule,
      total,
      nextChangeAt: next,
      overrideUntil,
    };
  }

  /**
   * 启动应用层心跳:周期性向每个 peer socket 发 ping,并依据最近一次 pong 判定存活。
   * 收到 pong(由 ws 库在收到 ping 后自动回发)则标记存活;连续一轮 ping 后未回 pong,
   * 视为已死并强制 terminate → close 回调清理会话、排定重连。
   * 间隔取 20s,留给 TCP 重传与瞬时抖动余量,避免误杀健康但短暂卡顿的连接。
   */
  private startHeartbeat(): void {
    const INTERVAL_MS = 20000;
    this.heartbeatTimer = setInterval(() => {
      // 在网巡检搭心跳的车:无网时重连退避拉长、mDNS 广播门控暂停,恢复立即补拨
      // 补广播(见 checkNetworkState)。探测是纯内存读,20s 一次零成本,不新增定时器。
      this.refreshNetworkStateAndApply();
      for (const socket of this.peerSockets) {
        const alive = this.peerLiveness.get(socket);
        if (alive === false) {
          // 上一轮 ping 后始终没收到 pong:探活失败,强制断开(close 会清理 + 重连)。
          //
          // 例外:**本端出站积压仍在减少**时不判死。ping/pong 与数据共用同一条 ws
          // socket,写缓冲里压着几十 MB 时 pong 确实会晚到 —— 那是「链路忙」而不是
          // 「对端死了」。把忙当死会形成 2026-11 的死循环:大索引发不完 → 判死 →
          // 重连 → 从头再发一份(ADR-0027)。判据取「在途字节比上一轮少」:真死连接
          // 的写缓冲只增不减(对端不读),忙链路的缓冲会随对端消费持续下降。
          if (this.outboundDrainObserved(socket)) {
            this.peerLiveness.set(socket, true);
          } else {
            this.logger.info('peer socket failed liveness probe (no pong); terminating');
            try {
              socket.terminate();
            } catch {
              // socket 已关闭,close 回调会做清理
            }
            continue;
          }
        }
        // 标记待探测,随后发 ping;本端 OPEN 但实际已死的对端不会回 pong,下轮即被收割
        this.peerLiveness.set(socket, false);
        try {
          socket.ping();
        } catch {
          // 已关闭,close 回调会做清理
        }
      }
    }, INTERVAL_MS);
    // 心跳定时器不应阻止 daemon 在 SIGTERM 时退出
    if (typeof this.heartbeatTimer.unref === 'function') this.heartbeatTimer.unref();
  }

  /**
   * 这条 socket 上一轮心跳以来的出站积压是否在减少(见 startHeartbeat 的例外分支)。
   * 记下本轮读数供下轮比较;首次见到该 socket 时返回 true(还没有基线,不判死)。
   */
  private outboundDrainObserved(socket: WebSocket): boolean {
    const now = this.peerOutboundBytes.get(socket);
    const current = Math.max(0, Number(socket.bufferedAmount) || 0);
    this.peerOutboundBytes.set(socket, current);
    if (now === undefined) return true;
    return current < now;
  }

  /** 当前是否在网(无非回环可用接口 = 离线;供 mDNS 门控与状态透出)。 */
  isNetworkOnline(): boolean {
    return this.networkOnline;
  }

  /** 立即巡检一次在网状态并应用翻转(心跳节拍搭车;测试/运维也可直接调)。 */
  checkNetworkState(): void {
    this.refreshNetworkStateAndApply();
  }

  /**
   * 巡检在网状态,翻转时统一应用:
   *  - online→offline:记一行日志。重连退避由 scheduleReconnect 现读本状态拉长;
   *    mDNS 广播由 cli 注入的门控暂停。**不动**扫描/git/心跳(理由见 networkOnline 字段注释)。
   *  - offline→online:清掉所有在等的重连定时器立即补拨(否则最坏要干等 5 分钟),
   *    并回调 onNetworkRecovered 让 cli 补一轮 mDNS 广播+查询。
   * 状态没翻转时是纯内存比较,直接返回。
   */
  private refreshNetworkStateAndApply(): void {
    // 与 scheduleReconnect 同一道闸:close() 之后不再巡检、不再触发恢复补拨
    if (this.closed) return;
    const online = this.probeNetwork();
    if (online === this.networkOnline) return;
    this.networkOnline = online;
    if (!online) {
      this.logger.info(
        `network offline (no routable interface); reconnect backoff raised to ${NETWORK_OFFLINE_BACKOFF_MS / 1000}s, mDNS announcements paused`,
      );
    } else {
      this.logger.info('network back online; flushing pending reconnects');
      for (const deviceId of [...this.reconnectTimers.keys()]) {
        const timer = this.reconnectTimers.get(deviceId);
        if (timer) {
          clearTimeout(timer);
          this.reconnectTimers.delete(deviceId);
        }
        // forceReconnect 内部有 isPeerConnected 幂等守卫与「无地址即返回」,
        // 重复调用安全;失败会落回正常重连调度
        this.forceReconnect(deviceId);
      }
      this.onNetworkRecovered?.();
    }
    this.notifyStatus();
  }

  /* ==================== 目录运行期状态与错误采集 ==================== */

  /** 为一个共享目录创建运行期状态(索引/执行器/本地索引/忽略规则)。 */
  createFolderState(f: SharedFolderConfig): FolderState {
    const id = folderIdFor(f);
    const indexKey = folderIndexKey(f);
    // 索引按「目录实例 key」命名:新实例必然打开全新空库,不可能继承上一轮的旧条目/旧墓碑
    const index = openIndexStore(folderIndexPath(this.configDir, indexKey));
    // 回收站在共享目录之外:`<configDir>/trash/<index key>`。放在共享根里会在用户目录中
    // 留下常驻痕迹(并被 git status 报成未跟踪文件),见 config.folderTrashPath。
    const executor = this.captureFolderErrors(
      id,
      createLocalExecutor(
        f.path,
        index,
        folderTrashPath(this.configDir, indexKey),
        folderVersionsPath(this.configDir, indexKey),
        { versionsPerPath: this.versionsPerPath },
      ),
    );
    // 索引快照只取一次:下面三处(硬忽略断根 / 本地索引 / 基线判定)都要用,
    // 而 listEntries 是全表扫描,启动时对每个目录重复调用不划算。
    const stored = index.listEntries();
    // 忽略规则每设备本地:.gitignore(默认并入,可按目录关闭)+ .syncxignore(优先级更高)
    const ignoreLines = readFolderIgnoreLines(f.path, f.useGitignore !== false, this.syncNodeModules);
    const loadRules = parseIgnoreRules(ignoreLines);
    // 装载期回溯清理(与扫描期的 purgeNowIgnoredEntries 同口径):
    //  - 硬忽略路径:历史条目(含墓碑)直接断根。旧版本曾把 .git 当普通内容索引
    //    (2026-09-15 事故),这些遗留条目是删除传播的种子——清掉后配合
    //    filterIndexedEntries 的过滤,本机再不可能就 .git 外推任何东西。
    //  - 用户级规则命中的条目(活条目与墓碑都摘):规则加入之前扫进去的条目(如
    //    .gitignore 补 target/ 之前的 rust/target 构建产物,2026-11-23 实测 10.4 万条)
    //    早已被 filterIndexedEntries 挡在 localIndex 之外,但仍滞留在库里白占空间;
    //    一并摘除,把库收敛回真实内容。
    //  墓碑也摘的理由(2026-12-01):忽略路径的墓碑已**没有任何消费者**——入向闸门二
    //  会把它们丢弃(带同规则的端),全量快照过滤(peer.ts sendFullIndexSnapshot)不再
    //  外发,computeTombstones 也不再新造。留着只剩三害:每次启动全表加载的固定税、
    //  指纹含僵尸致交换退化、无规则的旧端收到后会被本机规则隔空删文件(与「安静分叉」
    //  哲学相反)。摘除同样**不产生新墓碑**,两端各自静默收敛。
    const purgeable = new Set(
      stored
        .filter(
          (entry) =>
            !f.pausedFiles?.includes(entry.path) &&
            (isHardIgnored(entry.path) || isIgnoredPath(loadRules, entry.path, false)),
        )
        .map((entry) => entry.path),
    );
    for (const path of purgeable) {
      index.removeEntry(path);
    }
    if (purgeable.size > 0) {
      this.logger.info(
        `folder ${f.path}: removed ${purgeable.size} legacy ignored entr${purgeable.size === 1 ? 'y' : 'ies'} from the index (never synced again)`,
      );
    }
    // 剔除后的条目才是这个目录真正的索引内容;基线判定也基于它:库里若只剩硬忽略条目,
    // 清完即视为空索引建基线,而不是把首扫的存量文件当成「新增」刷一屏同步记录。
    const usable = purgeable.size === 0 ? stored : stored.filter((entry) => !purgeable.has(entry.path));
    const localIndex = new Map(
      filterIndexedEntries(loadRules, usable).map((e) => [e.path, e]),
    );
    // 索引为空 → 首扫是建基线(存量文件不算新增);索引有存量 → 首扫 diff 是
    // daemon 离线期间的真实改动,要写同步记录
    const baselinePending = usable.length === 0;
    return { id, indexKey, path: f.path, index, executor, localIndex, ignoreLines, transports: [], peers: new Map(), transportDevice: new Map(), receiveLedger: new Map(), driftState: { lastAt: 0, round: 0 }, localAuditState: { lastAt: 0, round: 0 }, config: f, baselinePending, conflictCount: 0, gitChangeCount: 0, gitUnpushedCount: 0, lastCommitHash: f.gitLastCommitHash ?? null, processedRemoteCommits: new Set(), gitBroadcast: readGitPending(id, f.gitBroadcastPending), pendingGitNotify: null, gitDrainWarned: false, gitAutoCommitAttempts: 0, gitRelay: readGitPending(id, f.gitRelayPending), gitDeferredMirror: readGitDeferredMirror(f.gitDeferredMirror), diskBlocked: false };
  }

  /**
   * 回溯清理:ignore 规则变更后,把「不再参与同步」的历史活条目从索引库与
   * localIndex 中摘除。仅在规则内容相对上次执行有变化的那一轮跑
   * (见 lastPurgeRulesKey;createFolderState 装载时已用同批规则清过,首轮天然跳过)。
   *
   * 规则每轮重读,但索引库只会增量写:规则加入之前扫进去的条目(如 .gitignore 补
   * target/ 之前的 rust/target 构建产物,2026-11-23 实测 10.4 万条)不会被追认删除,
   * 长期滞留 —— 指纹永远含这些僵尸,对端每次会话都因指纹不等索要全量索引,弱机端
   * (手机)要反复消化几万条,追平从秒级退化到分钟级。
   *
   * 活条目与墓碑都摘(2026-12-01 放宽):忽略路径的墓碑已无消费者——入向闸门二丢弃、
   * 全量快照过滤不外发、computeTombstones 不再新造,留着只剩启动全表加载税与
   * 「无规则旧端被本机规则隔空删文件」的反向伤害(理由详见装载期回溯清理的注释);
   * 单文件暂停的路径双向冻结,不动。摘除**不产生新墓碑**,两端各自静默收敛:
   * 对端带同款清理时它自己也会摘掉,指纹重新一致。
   */
  private purgeNowIgnoredEntries(folder: FolderState, rules: IgnoreRule[]): void {
    const key = folder.ignoreLines.join('\n');
    if (this.lastPurgeRulesKey.get(folder.id) === key) return;
    this.lastPurgeRulesKey.set(folder.id, key);
    const removed: string[] = [];
    for (const [path, entry] of folder.localIndex) {
      if (folder.config.pausedFiles?.includes(path) === true) continue;
      if (!isIgnoredPath(rules, path, false)) continue;
      folder.index.removeEntry(path);
      folder.localIndex.delete(path);
      removed.push(path);
    }
    if (removed.length > 0) {
      this.logger.info(
        `folder ${folder.path}: 回溯清理 ${removed.length} 条不再参与同步的索引条目(忽略规则变更后)`,
      );
    }
  }

  /**
   * 为尚未记录身份指纹的目录采集并持久化指纹(仅本机、不写共享目录)。
   *
   * 只在**索引为空**时采集:新实例的索引必然为空 → 扫描只可能「发送」、绝不可能产生墓碑,
   * 此时把当前根目录当作「正常身份」记下来是安全的。反过来说,既有实例的索引非空时,
   * 若目录正处于「盘未挂载 / 被换掉 / 被清空」的坏状态,贸然采集就把坏状态当成正常身份
   * 记了下来,保护彻底失效 —— 那种情况留给用户在界面上「移除并重新添加」。
   *
   * 覆盖「手改 config.json 热重载新增目录」这条不经 addSharedFolder 的路径,否则该目录会
   * 因缺指纹退化为「结构守卫」模式(能同步,但只在整棵目录清空时才拦得住)。
   */
  private adoptFolderIdentityIfSafe(f: SharedFolderConfig, index: IndexStore): void {
    if (f.folderIdentity !== undefined) return;
    if (index.listEntries().length > 0) return;
    const identity = readFolderIdentity(f.path);
    if (!identity) return;
    // 先写内存:即使持久化失败,本次运行期间也已被保护
    f.folderIdentity = identity;
    try {
      mutateConfig(this.configPath, (config) => {
        const target = config.sharedFolders.find((x) => folderIdFor(x) === folderIdFor(f));
        if (!target || target.folderIdentity !== undefined) return false;
        target.folderIdentity = identity;
        return true;
      });
      this.logger.info(`folder identity recorded: ${f.path} (dev=${identity.dev} ino=${identity.ino})`);
    } catch (error) {
      this.logger.warn(
        `folder identity persist failed: ${f.path}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** 目录级错误列表(倒序),供 status 下发到目录卡。 */
  getFolderErrors(): Array<{ folder: string; message: string; ts: number; kind?: string; identityChange?: IdentityChange }> {
    return [...this.folderErrorsState.entries()]
      .map(([folder, e]) => ({
        folder,
        message: e.message,
        ts: e.ts,
        ...(e.kind ? { kind: e.kind } : {}),
        ...(e.identityChange ? { identityChange: e.identityChange } : {}),
      }))
      .sort((a, b) => b.ts - a.ts);
  }

  recordFolderError(folderId: string, error: unknown, detail?: string, kind?: string, identityChange?: IdentityChange): void {
    const message = error instanceof Error ? error.message : String(error);
    const full = detail ? `${detail}: ${message}` : message;
    const prev = this.folderErrorsState.get(folderId);
    this.folderErrorsState.set(folderId, {
      message: full,
      ts: Date.now(),
      ...(kind ? { kind } : {}),
      ...(identityChange ? { identityChange } : {}),
    });
    // 指纹对照不进 message(UI 用结构化字段渲染高亮),日志里由这里补一句,
    // 排查换盘问题时日志是唯一线索源
    const changeNote = identityChange ? ` (${describeIdentityChange(identityChange)})` : '';
    this.logger.warn(`folder ${folderId} sync error: ${full}${changeNote}`);
    // 目录卡上的错误横幅属「要看就得看到」的信息,不能等兜底 tick
    this.notifyStatus();
    // webhook 只在「新错误」时外推:同一目录同文案的错误每轮扫描都在重记,
    // 不去重就是推送风暴(disk-space 一类由守卫自己走状态迁移,同样受此去重保护)
    if (this.lastWebhookError.get(folderId) !== full) {
      this.lastWebhookError.set(folderId, full);
      this.emitWebhook({ kind: 'error', ts: Date.now(), folderId, message: `${full}${changeNote}` });
    }
  }

  private clearFolderError(folderId: string, opts?: { exceptKind?: string | string[]; onlyKind?: string }): void {
    // onlyKind:只清指定 kind 的错误(该状态机自己确认已恢复),别顺手抹掉
    // 目录身份 / 磁盘守卫这类别人负责的横幅
    if (opts?.onlyKind) {
      const cur = this.folderErrorsState.get(folderId);
      if (cur?.kind !== opts.onlyKind) return;
    }
    // exceptKind:这些 kind 的错误生命周期由专门状态机维护(磁盘守卫、自动提交重试),
    // 扫描的「本轮干净」不算它们恢复 —— 否则横幅每 5s 闪现闪灭
    if (opts?.exceptKind) {
      const cur = this.folderErrorsState.get(folderId);
      const except = Array.isArray(opts.exceptKind) ? opts.exceptKind : [opts.exceptKind];
      if (cur?.kind && except.includes(cur.kind)) return;
    }
    // 内容未变时不打扰推送通道(clearFolderError 每轮扫描都会对每个目录调用)
    if (this.folderErrorsState.delete(folderId)) {
      // 错误自愈后清去重记录:同一错误将来再次出现时仍应外推一次
      this.lastWebhookError.delete(folderId);
      this.notifyStatus();
    }
  }

  /**
   * drift 哨兵的本地巡检(检查 B:本机宣告 vs 本机盘,按时钟跑)。
   *
   * 与对端轮(peer.ts 的 `runDriftAudit`)的分工是按**数据来源**划的:A 比两份宣告,只有在收到对端
   * 索引的那一刻才拿得起候选集;B 的输入全在本机索引里(`blocks` 是 IndexEntry 的必填字段),
   * 不需要任何对端配合,所以它跟着扫描心跳走。继续挂在对端轮上的话有两类盘永远验不到:对端长期
   * 离线 / 目录安静到没有索引交换的盘,以及端到端加密的盲区设备(那边只能比密文视图)。
   *
   * 三道门:①旋钮关到 0(与对端轮同一个 `SYNCX_DRIFT_SAMPLE_N`,一起关);②这个目录此刻没在传
   * —— 收与供都算,口径是各 SyncPeer 的 `getSyncProgress()`(它的 `sending` 是**租约内**的供块
   * 文件数,比 peer 侧那道裸 `serving.size > 0` 略宽,过期租约不再挡巡检);③距**本目录**上次巡检
   * 未到间隔。状态用 `folder.localAuditState`,与对端轮那份分开,理由见那个字段的注释。
   *
   * 没有候选也照发计数行:「一切干净」与「这道从没跑起来」在日志里必须长得不一样。
   */
  private runLocalAuditPass(folder: FolderState): void {
    if (this.driftSampleN === 0) return;
    for (const peer of folder.peers.values()) {
      const p = peer.getSyncProgress();
      if (p.pending > 0 || p.sending > 0) return;
    }
    const now = Date.now();
    if (now - folder.localAuditState.lastAt < this.driftIntervalMs) return;
    folder.localAuditState.lastAt = now;
    folder.localAuditState.round++;
    const report = runLocalAudit(folder.localIndex.values(), {
      round: folder.localAuditState.round,
      n: this.driftSampleN,
      verify: (samples) => folder.executor.verifySampledSlots(samples),
    });
    // peer=local 标明这一轮没有对端参与(对端轮填的是那台设备的 id),日志里两种轮次一眼分得开。
    this.reportDrift(folder.id, { ...report, peer: 'local', round: folder.localAuditState.round });
  }

  /**
   * drift 哨兵一轮审计的去向:计数行落日志,**真实检出**另落同步历史。
   *
   * 计数行无条件打(哪怕 sampled=0):没有它,「这一片舰队内容一致」与「哨兵根本没跑起来」
   * 在日志里是同一副样子。检出明细另起行、按检出类别给 WARN/DEBUG —— 盘读不出是常态
   * (刚改完、正被移走),把它做成 WARN 只会训练用户无视这个前缀。
   *
   * 不走 folderErrors:那条通道一个目录只有一个槽位、且下一轮干净扫描就清横幅,而扫描周期
   * 是秒级 —— 半小时一次的哨兵检出会在目录卡上闪一下就没。检出改记同步历史的 `drift`
   * 动作,UI 从「漂移审计」入口筛这个动作,跨重启可查;unreadable 不计入历史(它不是漂移)。
   *
   * 历史只记**新出现**的检出(与上一轮逐条比指纹):同一处不一致连续命中不重复入库,
   * 否则一天 48 条把时间线填满。日志仍然每轮照打(排查要看「这一轮抽到了什么」)。
   */
  private reportDrift(folderId: string, report: DriftReport): void {
    const { summary } = report;
    const peer = report.peer && report.peer !== 'local' ? report.peer : undefined;
    const previous = this.driftReported.get(folderId);
    const current = new Set<string>();
    this.logger.info(
      `audit folder=${folderId} peer=${report.peer || '?'} round=${report.round}` +
      ` candidates=${summary.candidates} sampled=${summary.sampled}` +
      ` declared=${summary.declared} disk=${summary.disk} unreadable=${summary.unreadable}`,
    );
    for (const f of report.findings) {
      const line = `drift folder=${folderId} peer=${report.peer || '?'} ${f.kind} ${f.path}` +
        `${f.slot >= 0 ? ` slot=${f.slot}` : ''}: ${f.detail}`;
      if (f.kind === 'unreadable') {
        this.logger.debug(line);
        continue;
      }
      this.logger.warn(line);
      const fingerprint = `${f.kind}|${f.path}|${f.slot}|${f.detail}`;
      current.add(fingerprint);
      if (previous?.has(fingerprint)) continue;
      recordSyncEvent(this.configPath, {
        ts: Date.now(),
        folderId,
        path: f.path,
        action: 'drift',
        direction: peer ? 'remote' : 'local',
        ...(peer ? { deviceId: peer } : {}),
        kind: f.kind,
        slot: f.slot,
        detail: f.detail,
      });
    }
    this.driftReported.set(folderId, current);
  }

  /**
   * 磁盘守卫判定:本轮接收需要 needed 字节,所在盘可用空间须同时覆盖它并保留
   * 水位线(DISK_GUARD_MIN_FREE_BYTES),否则拦下整轮入向(见 peer.checkDiskSpace)。
   *
   * 错误横幅只在状态迁移时记/清:每轮索引与 5s 扫描心跳都会复检,若每次都
   * recordFolderError 就是推送风暴。statfs 读不到(free undefined)按放行处理 ——
   * 守卫不能因为自己失明的比没有守卫更糟,真写失败仍会走既有 apply* 错误通道。
   */
  private checkFolderDiskSpace(folder: FolderState, needed: number): boolean {
    const free = freeBytesAt(folder.path);
    const ok = free === undefined || free >= needed + DISK_GUARD_MIN_FREE_BYTES;
    if (ok) {
      if (folder.diskBlocked) {
        folder.diskBlocked = false;
        // 解除归守卫管:立刻清错误(不等下一轮扫描的 clear),并重放积压
        this.clearFolderError(folder.id);
        this.logger.info(`disk space recovered: ${folder.id}, resuming inbound`);
        for (const peer of folder.peers.values()) peer.retryDiskBlocked();
      }
      return true;
    }
    if (!folder.diskBlocked) {
      folder.diskBlocked = true;
      this.recordFolderError(
        folder.id,
        new Error(
          `磁盘空间不足:准备接收约 ${Math.max(1, Math.ceil(needed / 1048576))} MB,` +
            '低于保留水位,已暂停入向同步;释放空间后自动恢复(出向与删除不受影响)',
        ),
        undefined,
        'disk-space',
      );
    } else {
      // 已在拦:仅静默刷新时间戳,让横幅显示的「最近一次确认」不显旧,不再推送
      const prev = this.folderErrorsState.get(folder.id);
      if (prev?.kind === 'disk-space') {
        this.folderErrorsState.set(folder.id, { ...prev, ts: Date.now() });
      }
    }
    return false;
  }

  /**
   * 给 executor 的写操作包一层错误捕获:任何 apply 系列与 beginReceive /
   * finalizeReceive(本地扫描应用与对端推送接收、冲突、删除共用同一执行器)抛错
   * 都归到所属目录,失败原因原样抛出,不改变既有重试语义。
   *
   * 句柄两个方法分两种包法:beginReceive 是同步的(只算槽位布局、读磁盘上的旧位图),
   * 用 wrapSync —— 它会在句柄创建当场因路径不安全抛错,那条接收随即作废;
   * finalizeReceive 是异步收尾,走常规 wrap。
   */
  private captureFolderErrors(folderId: string, executor: LocalExecutor): LocalExecutor {
    const wrap = <A extends unknown[]>(fn: (...args: A) => Promise<unknown>) =>
      async (...args: A): Promise<unknown> => {
        try {
          return await fn(...args);
        } catch (error) {
          this.recordFolderError(folderId, error);
          throw error;
        }
      };
    const wrapSync = <A extends unknown[], R>(fn: (...args: A) => R) =>
      (...args: A): R => {
        try {
          return fn(...args);
        } catch (error) {
          this.recordFolderError(folderId, error);
          throw error;
        }
      };
    return {
      beginReceive: wrapSync((entry, opts) => executor.beginReceive(entry, opts)) as LocalExecutor['beginReceive'],
      // 磁盘守卫的预估读取:partialBytes 自己保证不抛错(失败即退回「不扣在途」的旧口径),
      // 所以不套 wrap —— 一次预估读不出来不该记进目录错误、更不该影响本轮。
      partialBytes: (entry, opts) => executor.partialBytes(entry, opts),
      // 抽样验盘(drift 哨兵):同样不套 wrap —— 它按契约不抛错,读不出来只记 unreadable。
      // 一次抽样失败若被写进目录错误横幅,哨兵就把「想知道的」变成了「一直在响的」。
      verifySampledSlots: (samples) => executor.verifySampledSlots(samples),
      finalizeReceive: wrap((entry, handle) => executor.finalizeReceive(entry, handle)) as LocalExecutor['finalizeReceive'],
      applyDelete: wrap((path, tombstone) => executor.applyDelete(path, tombstone)) as LocalExecutor['applyDelete'],
      applyConflict: wrap((path, local, remote, handle, deviceId) =>
        executor.applyConflict(path, local, remote, handle, deviceId),
      ) as LocalExecutor['applyConflict'],
      applySend: wrap((path, deviceId) => executor.applySend(path, deviceId)) as LocalExecutor['applySend'],
      applyConflictKeepLocal: wrap((local, remote) =>
        executor.applyConflictKeepLocal(local, remote),
      ) as LocalExecutor['applyConflictKeepLocal'],
      applyPlaceholder: wrap((entry) => executor.applyPlaceholder(entry)) as LocalExecutor['applyPlaceholder'],
    };
  }

  /** 指派/忽略开关变化后立即使某目录的忽略规则与本地索引生效(配置 watcher 随后兜底)。 */
  refreshFolderIgnoreRules(path: string): void {
    const folder = this.folderStates.find((f) => resolve(f.path) === resolve(path));
    if (folder) {
      folder.config = loadConfig(this.configPath).sharedFolders.find((f) => resolve(f.path) === resolve(path)) ?? folder.config;
      folder.ignoreLines = readFolderIgnoreLines(folder.path, folder.config.useGitignore !== false, this.syncNodeModules);
      folder.localIndex = new Map(
        filterIndexedEntries(parseIgnoreRules(folder.ignoreLines), folder.index.listEntries()).map((e) => [e.path, e]),
      );
      // 规则变了,watch 事件的过滤谓词也要跟着换(syncWatchers 每次对账重建谓词、
      // hub 侧换表项热替换,见 fs-watcher.syncFolders)
      if (this.watchHub) this.syncWatchers();
    }
  }

  /**
   * 全局忽略开关(syncNodeModules)变化后,刷新全部目录的规则文本与内存索引。
   * 与 refreshFolderIgnoreRules 同一口径(只差作用域):规则文本变了但不等下一轮扫描
   * 重读,当下就对账、当下就生效。
   */
  private refreshAllFolderIgnoreRules(): void {
    for (const folder of this.folderStates) {
      folder.ignoreLines = readFolderIgnoreLines(
        folder.path,
        folder.config.useGitignore !== false,
        this.syncNodeModules,
      );
      folder.localIndex = new Map(
        filterIndexedEntries(parseIgnoreRules(folder.ignoreLines), folder.index.listEntries()).map((e) => [e.path, e]),
      );
    }
  }

  /* ==================== 本地变更扫描 ==================== */

  /**
   * 触发一轮扫描。dirtyFolders 省略 = 全扫兜底(定时器 / 手动触发 / 暂停恢复等路径);
   * 给定脏目录 id 列表 = watch 事件驱动的按需重扫,本轮只扫这些目录(scanOnce 里
   * 判定引擎/diff/墓碑管线全复用,不改)。
   *
   * 慢设备上大目录的单轮扫描可能超过定时间隔,若允许并发重入,两轮 scanFolder
   * 会在对方 applySend 写回索引之前各自对同一文件检出变更 → 同一次编辑产生两条
   * 记录 + 两次版本递增 + 两次广播。因此同一时刻只允许一轮扫描在跑。
   *
   * 但「在跑就丢弃」会造成另一种丢失:冲突处理/版本恢复等动作写盘后追的这次
   * 触发若撞上定时扫描窗口,磁盘变化要等下一个定时周期才被索引看见(目录卡
   * 冲突徽标迟迟不减)。改为排队合并:扫描中收到新触发只记一次 scanQueued,
   * 本轮收尾后补跑一轮 —— 多次触发塌缩成一轮,既有界又不漏。补跑口径取排队
   * 请求的并集:脏目录合并进 queuedDirtyFolders,一旦混入全扫请求即整体退化为全扫。
   */
  async runScan(dirtyFolders?: Iterable<string>): Promise<void> {
    if (this.scanning) {
      if (dirtyFolders === undefined) {
        this.queuedDirtyFolders = undefined;
      } else if (this.queuedDirtyFolders !== undefined) {
        for (const id of dirtyFolders) this.queuedDirtyFolders.add(id);
      } else {
        this.queuedDirtyFolders = new Set(dirtyFolders);
      }
      this.scanQueued = true;
      return;
    }
    this.scanning = true;
    try {
      let batch: ReadonlySet<string> | undefined = dirtyFolders === undefined ? undefined : new Set(dirtyFolders);
      do {
        this.scanQueued = false;
        await this.scanOnce(batch);
        // 本次触发期间若有新请求排队:补跑一轮,口径换成排队请求的合并结果
        if (this.scanQueued) {
          batch = this.queuedDirtyFolders;
          this.queuedDirtyFolders = undefined;
        }
      } while (this.scanQueued);
    } finally {
      this.scanning = false;
      // 一轮扫描会同时改动条目/墓碑数、传输进度与目录错误 —— 扫完统一通知一次。
      // 传输过程中的进度由兜底 tick 补齐,不必逐块推送。
      this.notifyStatus();
    }
  }

  /**
   * 一轮扫描本体。onlyFolders 给定时只扫这些目录(watch 事件驱动的按需重扫);
   * 省略 = 全扫兜底。轮尾的 git 提交检测/通知结算**不**随 onlyFolders 收窄:
   * 重试台账的补投节奏原本就挂在扫描轮上,watch 架构下轮次变疏,收窄会让
   * 「内容同步了、提交却少一笔」的补投饿死到下一个兜底周期。
   */
  private async scanOnce(onlyFolders?: ReadonlySet<string>): Promise<void> {
    // 整轮计时:见函数尾部的 [perf] 扫描整轮 日志(Termux 排查「扫描吃掉主线程」用)
    const roundStart = performance.now();
    // 本轮真正走到扫描的目录数(被暂停/身份门禁挡住的不计,它们几乎不耗时)
    let roundScannedFolders = 0;
    // watcher 集合对账兜在每轮开头:目录恢复挂载/身份重采后自动补建监听,
    // 目录消失后自动摘除(见 syncWatchers)。一次对账只有每目录两次 stat 的成本。
    this.syncWatchers();
    // 其它共享目录的归一化根路径:扫描某目录时,命中这些路径的子目录视为嵌套共享根,不重复索引
    // (含 baselinePending 的新建目录——父目录在其基线扫描期间也不应重复索引子目录文件)
    const otherRoots = this.folderStates.map((f) => resolve(f.path));
    for (const folder of this.folderStates) {
      // 只扫指定目录(watch 事件驱动的按需重扫):不在脏名单的目录本轮跳过;
      // onlyFolders 省略 = 全扫兜底,照旧走全部目录。
      if (onlyFolders && !onlyFolders.has(folder.id)) continue;
      // 暂停的目录(目录级或全局):数据面整体停摆 —— 不扫描、不广播、不应用变更。
      // 控制面照常(连接保持在线),恢复后由下一轮扫描 / reconcile 继续同步。
      // 「改动 / 未推送」徽标不在这里刷:它已与扫描彻底解耦(见 refreshGitBadges),
      // 收窄轮 / 暂停 / 时段外都不再影响徽标的新鲜度。
      if (this.folderPausedNow(folder)) continue;
      // 一轮扫描走到这里且后续无错误即视为「干净」:清除该目录上一次的错误提示,
      // 让问题自愈后目录卡上的错误横幅自动消失。磁盘守卫错误除外 —— 它的解除
      // 只认磁盘实际可用空间(下面复检),扫描干净不代表盘有空间。
      // git-auto-commit 也豁免:通知还挂在队列里、只是处于失败退避期时,横幅要一直
      // 亮着(它由结算路径在提交成功/放弃时自己清,见 flushPendingGitNotify)
      this.clearFolderError(folder.id, { exceptKind: ['disk-space', 'git-auto-commit'] });
      // 磁盘守卫复检:扫描是必然存在的低频心跳。被拦期间若空间已恢复,
      // checkFolderDiskSpace(0) 会顺带解除拦截、清错误并重放各 peer 的积压索引。
      if (folder.diskBlocked) this.checkFolderDiskSpace(folder, 0);
      // 目录身份门禁:共享根的 dev/ino 与首次纳入同步时记录的不一致 = 换盘 / 重新挂载 /
      // 目录被删了重建 → 跳过本轮扫描、绝不产生墓碑。这是「盘不见了 / 目录被换掉了」与
      // 「用户真的删光了文件」之间唯一可靠的区分点(后者根目录身份不变)。
      // 参照 Syncthing 的 .stfolder,但**不往共享目录写任何文件**(见 folder-identity.ts)。
      // 目录卡上给出原因与恢复方式,而不是静默不同步;同一原因不重复刷日志。
      const verdict = checkFolderIdentity(folder.path, folder.config.folderIdentity);
      if (verdict === 'remounted-known') {
        // 设备号曾人工确认过 → 静默采回来,本轮照常扫描。典型场景是 Android A/B 分区
        // 设备:每次 OTA 切到另一个 slot,`/data` 的 device-mapper minor 挪一位,
        // st_dev 跟着变而 inode 始终不变(见 docs/adr/0009 附录)。
        this.adoptKnownDev(folder);
      } else if (verdict === 'missing' || verdict === 'changed' || verdict === 'remounted') {
        // 指纹对照走结构化字段(卡片渲染成高亮的「旧值 → 新值」),正文保持原有措辞。
        // missing 时目录读不到、没有「变后」值,只带记录侧。
        const identityChange: IdentityChange | undefined =
          verdict === 'missing'
            ? folder.config.folderIdentity
              ? { recorded: folder.config.folderIdentity }
              : undefined
            : { recorded: folder.config.folderIdentity!, current: readFolderIdentity(folder.path) ?? undefined };
        const reason =
          verdict === 'missing'
            ? '目录不存在或不可读(盘未挂载?)'
            : verdict === 'remounted'
              ? '仅设备号变化而 inode 未变:疑似同一磁盘被重新挂载(重启 / 磁盘重枚举 / 容器重启),目录实体大概率没变'
              : '目录身份与记录不符(换盘 / 重新挂载 / 目录被重建?)';
        const prev = this.folderErrorsState.get(folder.id);
        if (!prev || !prev.message.includes('目录身份校验失败')) {
          this.recordFolderError(
            folder.id,
            new Error(
              `目录身份校验失败:${reason}。已暂停该目录同步以防误删。` +
                (verdict === 'missing'
                  ? '挂载/放好正确的盘后,下一轮扫描会自动恢复'
                  : '确认目录内容就是要同步的数据后,点目录卡上的「重新采集身份」仅更新指纹(不动索引);拿不准就移除并重新添加该目录'),
            ),
            '目录不可信',
            verdict === 'missing' ? 'identity-missing' : verdict === 'remounted' ? 'identity-remounted' : 'identity-changed',
            identityChange,
          );
        }
        continue;
      }
      // 每轮扫描重读忽略文件:.gitignore(按目录配置可关)+ .syncxignore,改动即生效
      // 扫描耗时探针:与慢请求/事件循环卡顿共用同一条 perfLog 线与同一阈值
      // (SYNCX_SLOW_REQ_MS,缺省 300ms)。异步扫描已让出主线程,但慢目录本身仍是
      // 一轮里最大的耗时项,把它点名出来(仅 ≥ 阈值才记,平时零噪声)。
      const scanStart = performance.now();
      roundScannedFolders += 1;
      let diff;
      try {
        folder.ignoreLines = readFolderIgnoreLines(folder.path, folder.config.useGitignore !== false, this.syncNodeModules);
        // 规则变更回溯清理:仅在规则相对上次清理有变化的那一轮执行(见
        // purgeNowIgnoredEntries),把不再参与同步的历史条目从索引/localIndex 摘除
        const scanRules = parseIgnoreRules(folder.ignoreLines);
        this.purgeNowIgnoredEntries(folder, scanRules);
        // 嵌套共享根:排除自身,其余共享根传入扫描器,使父目录不再重复索引子目录文件
        const nestedRoots = otherRoots.filter((r) => r !== resolve(folder.path));
        // 异步扫描(scanFolderAsync):遍历语义与同步版 scanFolder 完全一致,
        // 但 readdir/stat 之间定期让出主线程,Termux 等慢存储上不再把事件循环饿死。
        // 同步版保留给测试/工具路径。
        diff = await scanFolderAsync(
          folder.path,
          folder.index,
          scanRules,
          this.identity.deviceId,
          nestedRoots,
        );
      } catch (error) {
        // 扫描本身失败(如目录读取权限异常):记录到目录卡,下一轮扫描重试
        this.recordFolderError(folder.id, error, '扫描失败');
        continue;
      }
      const scanMs = performance.now() - scanStart;
      if (this.perfLog && scanMs >= slowRequestMs()) {
        this.perfLog(`[perf] 扫描 ${folder.path} ${Math.round(scanMs)}ms(${diff.filesSeen} 条目)`);
      }
      // 徽标计数源:副本已硬忽略不进索引,取扫描顺带盘点的结果(零额外 IO)
      folder.conflictCount = diff.conflictCount;
      // 「改动 N / 未推送 N」徽标已从扫描体中拆除(见 refreshGitBadges):此前挂在
      // 扫描里,收窄轮(只扫脏目录)/ 暂停 / 时段外都刷不到,加上自更新重启清零,
      // 远端实测徽标整排消失且长期不恢复。独立 30s 循环统一现查,与 Rust 侧
      // spawn_git_counts_loop 同构。
      // 结构性守卫:目录身份无法校验时(平台不提供 inode / 配置里尚未采集指纹),把
      // 「一个文件都没看到、却要删东西」当作目录不可信的形态,拒绝执行这批删除。
      // 只有这个极端情形被挡 —— 而那正是「盘未挂载 / 目录被换掉」的样子;正常的单文件
      // 删除(扫描仍能看到别的文件)不受影响。采集到指纹的目录根本不走这条分支。
      if (verdict === 'unknown' && diff.filesSeen === 0 && diff.tombstones.length > 0) {
        const prev = this.folderErrorsState.get(folder.id);
        if (!prev || !prev.message.includes('无法校验目录身份')) {
          this.recordFolderError(
            folder.id,
            new Error(
              `无法校验目录身份(平台未提供 inode 或尚未采集指纹),且本轮扫描未发现任何文件:` +
                `已拒绝执行这 ${diff.tombstones.length} 条删除。确认目录未挂载/未被清空后,` +
                `在界面移除并重新添加该目录即可恢复`,
            ),
            '目录不可信',
          );
        }
        continue;
      }
      // 建基线的目录(空索引首扫)不写记录,避免把存量文件当成"新增"刷屏;
      // 索引从盘上恢复的目录,首扫 diff 是离线期间的真实改动,要记录
      const recordEvents = !folder.baselinePending;
      for (const tomb of diff.tombstones) {
        // 防御闸门:同步协议与索引一律使用 '/' 分隔符。若墓碑路径里出现 '\'(Windows 平台
        // 分隔符),只可能是本地路径构造与本机索引(来自协议)不一致——这正是 2026-09-15
        // 「整棵子目录被判删除并广播」事故的形态。此处宁可拒绝该条删除并在目录卡报错,
        // 也绝不执行:索引错配绝不能演变成不可逆的数据丢失。
        if (tomb.path.includes('\\')) {
          this.recordFolderError(
            folder.id,
            new Error(`拒绝执行可疑删除(路径含平台分隔符 '\\',疑似路径构造与索引不一致): ${tomb.path}`),
            '可疑删除',
          );
          continue;
        }
        // 单文件暂停:冻结路径连本地删除也不外推(索引保持原样,恢复后下一轮
        // 扫描重新发现缺失并正常墓碑化 —— 暂停期间盘面动作不丢,只是推迟)
        if (folder.config.pausedFiles?.includes(tomb.path)) continue;
        try {
          await folder.executor.applyDelete(tomb.path, tomb);
          folder.localIndex.set(tomb.path, tomb);
          if (recordEvents) {
            recordSyncEvent(this.configPath, {
              ts: Date.now(),
              folderId: folder.id,
              path: tomb.path,
              action: 'delete',
              direction: 'local',
            });
          }
        } catch (error) {
          // 索引写入失败,下一轮扫描重试;错误已由 executor 包装层归到目录卡
          this.recordFolderError(folder.id, error, `删除 ${tomb.path} 失败`);
        }
      }
      // 暂停路径的墓碑上面已跳过执行,广播侧同样要摘掉(否则"本地冻结、对端照删")
      const sends: IndexEntry[] = diff.tombstones.filter(
        (t) => !folder.config.pausedFiles?.includes(t.path),
      );
      for (const path of diff.changed) {
        // 单文件暂停:本机改动不外推(索引不前移,恢复后重新 diff 即同步)
        if (folder.config.pausedFiles?.includes(path)) continue;
        const isNew = !folder.localIndex.has(path);
        try {
          const updated = await folder.executor.applySend(path, this.identity.deviceId);
          folder.localIndex.set(path, updated);
          sends.push(updated);
          if (recordEvents) {
            recordSyncEvent(this.configPath, {
              ts: Date.now(),
              folderId: folder.id,
              path,
              action: isNew ? 'add' : 'update',
              direction: 'local',
            });
          }
        } catch (error) {
          // 文件在扫描后被删除/重命名,下一轮扫描处理;错误已由 executor 包装层归到目录卡
          this.recordFolderError(folder.id, error, `同步 ${path} 失败`);
        }
      }
      // 接收模式:本地扫描仍更新本地索引(供对端索引比对与自愈),但绝不把本地
      // 新增/修改/删除广播出去,从根上防止残缺端把完整端的文件误删/覆盖
      if (sends.length > 0 && !folder.config.receiveOnly) {
        broadcastFolderUpdates(folder, sends);
      }
      folder.baselinePending = false;
      // drift 哨兵的本地巡检:验「本机宣告 vs 本机盘」。放在本轮扫描与本地改动落地之后 ——
      // 此刻索引就是刚被更新过的那份,也正是我们即将外推给舰队的东西。
      this.runLocalAuditPass(folder);
    }
    // 扫描完成后检查 git 提交(若有目录启用了 gitSync)
    await this.checkGitCommits();
    // 整轮耗时探针:含各目录落库/广播与 git 提交盘点 —— 这是 5s 周期 tick 实际
    // 占用主线程的总量(Termux 实证「~5s 卡顿 / 6s 周期」时,这条日志直接回答
    // 「一轮扫描整体吃掉多少」;阈值与单目录口径同源)。
    const roundMs = performance.now() - roundStart;
    if (this.perfLog && roundMs >= slowRequestMs()) {
      this.perfLog(`[perf] 扫描整轮 ${Math.round(roundMs)}ms(${roundScannedFolders} 个目录)`);
    }
  }

  /* ==================== 文件系统监听(事件驱动的按需重扫) ==================== */

  /**
   * 启动文件系统监听(daemon 装配点:cli 在 manager 就绪后调用一次;测试可不调用 ——
   * 不调用则完全不建 watcher,扫描行为与旧架构一致)。每个「存在且身份校验通过」
   * 的共享目录建一个递归 fs.watch(排队延后建,不阻塞启动);事件经防抖聚合后驱动
   * 该目录的单目录重扫,停摆期间的目录只静音不摘监听。
   * 平台不支持递归 watch 时 hub 内部降级并回调 onFallbackScanIntervalChanged,
   * cli 据此把兜底定时器退回原扫描节奏(warn 只打一次,见 fs-watcher.ts)。
   */
  startFolderWatchers(): void {
    if (this.watchHub || this.closed) return;
    this.watchHub = new FolderWatchHub({
      // 防抖窗口:生产 2s;测试经环境变量注入短窗口避免慢测试
      debounceMs: Number(process.env.SYNCX_FS_WATCH_DEBOUNCE_MS) || DEFAULT_FS_WATCH_DEBOUNCE_MS,
      onScanDirty: (folderIds) => void this.runScan(folderIds),
      onDegraded: () => this.notifyFallbackIntervalChanged(),
      log: (level, line) => this.logger[level](line),
    });
    this.syncWatchers();
  }

  /* ==================== git 提交检测心跳(独立于扫描轮) ==================== */

  /**
   * 启动 git 提交检测心跳(daemon 装配点:cli 在 manager 就绪后调用一次;测试可不
   * 调用 —— 不调用则检测仍挂扫描轮尾,行为与旧架构一致)。
   *
   * 为什么扫描轮兜不住:纯 git 命令产生的提交只动 .git,而 .git 被文件监听硬忽略
   * —— 提交后没有任何工作树事件驱动扫描,检测只能等兜底全扫(缺省 600s)兜住,
   * 「本机提交 → 本机广播」这一跳因此慢到分钟级。这条独立心跳每 5s 跑一轮
   * checkGitCommits:有基线且 HEAD 未变时只是一次毫秒级 rev-parse,发现变化才做
   * 完整的提交盘点与广播。节拍与 Rust 端排空泵的 5s 节流(GIT_COMMIT_CHECK_INTERVAL_MS)
   * 和 MoonBit 端的 GIT_CHECK_TICKS 心跳同节奏。重入闸见 gitCheckRunning(git 调用
   * 异步化后函数体会让出主线程,定时器 × 扫描轮尾可能并发)。
   */
  startGitCheckTimer(): void {
    if (this.gitCheckTimer || this.closed) return;
    // 测试经环境变量注入短周期,避免真实等待 5s(同 SYNCX_FS_WATCH_DEBOUNCE_MS 模式)
    const intervalMs = Number(process.env.SYNCX_GIT_CHECK_MS) || 5000;
    const timer = setInterval(() => void this.checkGitCommits(), intervalMs);
    timer.unref?.();
    this.gitCheckTimer = timer;
  }

  /**
   * 启动 git 徽标独立刷新循环(daemon 装配点:构造器调用;close() 时清除)。
   *
   * 「改动 N / 未推送 N」徽标**不挂在扫描上** —— 那是 2026-11-05 远端实测的徽标整排
   * 消失事故的根因:收窄轮(只扫脏目录)刷不到别的目录、时段外/暂停整轮跳过、
   * 自更新重启清零后要等下一次全扫才能填回来,三个口子任何一个都能让徽标长期
   * 停在旧值。现在与扫描、暂停、时段全部解耦:每 30s 对**所有**目录现查一遍
   * (git 子进程已异步化,不再冻结事件循环),有变化才 notifyStatus。
   * 与 Rust 侧的独立计数循环(spawn_git_counts_loop,GIT_COUNT_INTERVAL=30s)同构同节奏;
   * git 徽标是目录卡的事实陈述,连手动暂停的目录也照刷 —— 徽标说真话,同步归同步。
   */
  private startGitBadgeTimer(): void {
    if (this.gitBadgeTimer || this.closed) return;
    const intervalMs = Number(process.env.SYNCX_GIT_BADGE_MS) || 30_000;
    const timer = setInterval(() => void this.refreshGitBadges(), intervalMs);
    timer.unref?.();
    this.gitBadgeTimer = timer;
  }

  /** 现查全部目录的 git 徽标(独立循环的 tick;测试直接调它,不等 30s)。 */
  private async refreshGitBadges(): Promise<void> {
    if (this.closed) return;
    let changed = false;
    for (const folder of this.folderStates) {
      const isRepo = isGitRepo(folder.path);
      // 工作区未提交变更条数(「Git 改动」弹窗按需现查,这里只维持徽标量级);
      // 与上游分支比较的提交数(未设置上游时 0,徽标不出现)。
      const changeCount = isRepo ? ((await getUncommittedChanges(folder.path))?.entries.length ?? 0) : 0;
      const unpushed = isRepo ? ((await countUnpushedCommits(folder.path)) ?? 0) : 0;
      if (folder.gitChangeCount !== changeCount) {
        folder.gitChangeCount = changeCount;
        changed = true;
      }
      if (folder.gitUnpushedCount !== unpushed) {
        folder.gitUnpushedCount = unpushed;
        changed = true;
      }
    }
    // 徽标随状态推送下发;无变化不打扰高频通道。
    if (changed) this.notifyStatus();
  }

  /**
   * watcher 集合对账:为每个「目录存在且身份校验通过」的目录保持一个监听。
   * 调用时机:启动、每轮扫描开头(自愈:目录恢复挂载/身份重采后自动补建)、
   * 暂停状态翻转、配置热重载。
   *
   * 暂停/时段外/电源守卫挂起的目录**不再摘监听,而是静音**(muted,见 fs-watcher):
   * 这类翻转在 proot/Termux 上是同步重建递归 watch 的风暴源(实测一次放行拖到 81s 返回、
   * 事件循环连卡 353s)。静音与摘监听的同步语义等价(停摆目录本来就被扫描门禁跳过,
   * 且每个恢复路径都会显式补扫一轮),但翻转零重建成本。身份门禁仍摘除:对可能被换掉的盘
   * 保持监听没有意义(重扫有门禁,这里省掉无谓 IO)。
   *
   * 每次对账同时为目录注入最新的事件过滤谓词(见 WatchableFolder.filterEvent):
   * 2026-10 实测事故 —— WebStorm 后台 git 集成每 ~2s 刷一次 .git/index,macOS 递归
   * fs.watch 把 .git 子树事件照单全收,旧实现「事件只当触发器」让 daemon 以 ~95% CPU
   * 连续全量重扫 36243 轮。`.git` 对同步语义是硬忽略,监听层同样不该看见它。
   */
  private syncWatchers(): void {
    if (!this.watchHub) return;
    const watchables: WatchableFolder[] = [];
    if (this.fsWatchEnabled) {
      for (const folder of this.folderStates) {
        // 与扫描门禁同口径:身份校验失败(missing/changed/remounted)不建 watcher,
        // 防止对「可能被换掉的盘」的事件反复触发重扫(重扫本身有门禁,这里省掉无谓 IO)
        const verdict = checkFolderIdentity(folder.path, folder.config.folderIdentity);
        if (verdict === 'missing' || verdict === 'changed' || verdict === 'remounted') continue;
        // 谓词闭包捕获规则对象:与扫描器同一来源(folder.ignoreLines,scanOnce 每轮
        // 重读、规则保存/热重载时刷新)+ 同一判据(isIgnoredPath = 硬忽略闸门 +
        // gitignore 语义)。每次对账都重建谓词,hub 侧换表项即可热替换,不会陈旧。
        // isDir 一律按 false 传:fs.watch 的 filename 分不出文件还是目录,按文件语义
        // 判最保守 —— 目录规则仍经前缀回溯命中「被忽略目录下的文件」(node_modules/x),
        // 而「被忽略目录自身」的孤立事件放行,宁可多扫也不冒吞掉整棵子树变化的风险。
        const rules = parseIgnoreRules(folder.ignoreLines);
        watchables.push({
          id: folder.id,
          path: folder.path,
          // 停摆(时段外 / 手动暂停 / 全局暂停 / 电源守卫)→ 静音:监听留着,事件不聚成扫描
          muted: this.folderPausedNow(folder),
          filterEvent: (rel) => isIgnoredPath(rules, rel, false),
          // 剪枝(isDir=true)与事件过滤(isDir=false)刻意不是一个口径:fs.watch 的
          // ignore 在「进目录前」就问,被忽略目录的**自身路径**必须命中才能不进子树 ——
          // 传 false 时 node_modules 自身放行,整棵子树照旧走一遍(实测差一倍:目录命中
          // 3.3s/2,570 WD vs 只命中子路径 6.5s/8,447 WD)。反方向代价:恰与目录规则
          // 同名的普通文件会被多剪,其变更由定时兜底全扫覆盖,不误同步语义。
          // 剪枝只是优化,正确性仍由 filterEvent 那层兜(旧版 Node 静默忽略 ignore 选项,
          // 那层没剪到的事件仍靠 filterEvent 在聚合前扔掉)。
          pruneIgnored: (rel) => isIgnoredPath(rules, rel, true),
          // 指纹 = 规则全文:剪枝集在建监听时固化进 watcher(不能像 filterEvent 那样
          // 只换表项),hub 对账时指纹变才重挂该目录 —— 与 purgeNowIgnoredEntries 同一
          // 「规则全文即指纹」口径。时段/暂停翻转不改 ignoreLines,不会触发重建。
          pruneKey: folder.ignoreLines.join('\n'),
        });
      }
    }
    this.watchHub.syncFolders(watchables);
  }

  /**
   * 兜底全量扫描的当前间隔(毫秒):
   *  - 集成测试显式注入 SYNCX_SCAN_INTERVAL_MS 时以它为准(测试钩子,保留原节奏);
   *  - watcher 正常工作(fsWatchEnabled 且未降级)= fsWatchFallbackScanSecs(缺省 600s);
   *  - watcher 不可用(未启动 / 被配置关闭 / 平台降级)= 原扫描节奏(5s 或环境变量)。
   */
  fallbackScanIntervalMs(): number {
    const legacy = Number(process.env.SYNCX_SCAN_INTERVAL_MS) || 5000;
    if (process.env.SYNCX_SCAN_INTERVAL_MS !== undefined && process.env.SYNCX_SCAN_INTERVAL_MS !== '') {
      return legacy;
    }
    if (!this.fsWatchEnabled) return legacy;
    if (!this.watchHub || !this.watchHub.healthy) return legacy;
    return this.fsWatchFallbackScanSecs * 1000;
  }

  /** 兜底扫描间隔变化时通知装配方(cli 重挂定时器);间隔没变不打扰。 */
  private notifyFallbackIntervalChanged(): void {
    this.onFallbackScanIntervalChanged?.(this.fallbackScanIntervalMs());
  }

  /** 观测:某目录当前是否挂着 fs.watch(测试用;运行期仅供诊断)。 */
  isFolderWatched(folderId: string): boolean {
    return this.watchHub?.hasWatcher(folderId) ?? false;
  }

  /* ==================== Git 提交同步 ==================== */

  /**
   * 目录身份闸门对 git 同步的延伸:指纹校验失败(missing/changed/remounted)时,
   * git 的 HEAD 读数来自「可能被换掉的盘」—— 拿去广播等于替错误内容背书,自动
   * 提交更会把新盘的内容收进仓库。跳过本轮,横幅确认身份后自动接续:基线不动,
   * 恢复后的第一轮 diff 会如实反映停摆期间的全部提交。
   * 与扫描门禁(scanOnce)同一判据;remounted-known / unknown 放行。
   */
  private gitBlockedByIdentity(folder: FolderState): boolean {
    const verdict = checkFolderIdentity(folder.path, folder.config.folderIdentity);
    return verdict === 'missing' || verdict === 'changed' || verdict === 'remounted';
  }

  /**
   * 检查各目录的 git HEAD 变化:若检测到新提交,广播给其他共享设备。
   * 在每轮扫描末尾调用,复用 5 秒定时间隔,不额外起定时器;上一轮未拿到回执的
   * 出站广播与中继由 flushPendingGitNotify 开头补投,同一节拍。
   */
  private async checkGitCommits(): Promise<void> {
    // git 调用异步化后本轮会让出主线程:重入(定时器 × 扫描节拍叠加)直接跳过,
    // 交给下一轮心跳;不做这层闸,两轮并发会对同一批通知重复结算/重复提交。
    if (this.gitCheckRunning) return;
    this.gitCheckRunning = true;
    try {
      // 先结算挂起的对端提交通知(见 pendingGitNotify),再检测本地新提交:
      // 结算里的自动提交会把基线同步推到新 HEAD,下面的比对因此不会把
      // 镜像提交误判成本地新提交而回弹给对端(死循环防护不变)。
      await this.flushPendingGitNotify();
      // 漂移台账自愈(机制二):结算时未落齐的文件内容到位后,在这里补一笔收敛提交。
      // 刻意放在下方新提交检测**之前**:收敛提交是一笔本地新提交,下面的循环会把它
      // 当作新 HEAD 正常广播给对端并对齐基线 —— 自愈自己不推基线,广播这一跳免了。
      await this.healDeferredGitMirror();
      for (const folder of this.folderStates) {
        if (this.folderPausedNow(folder)) continue;
        if (this.gitBlockedByIdentity(folder)) continue;
        const mode = folder.config.gitSync;
        // 只处理启用了发送的模式('send' 或 'full')
        if (!mode || mode === 'off' || mode === 'receive') continue;

        if (!isGitRepo(folder.path)) {
          this.setGitBaseline(folder, null);
          continue;
        }

        const currentHash = await getLastCommitHash(folder.path);
        if (!currentHash) continue;

        if (folder.lastCommitHash === null) {
          // 无基线(首次启用 / 重启后配置里没有):只记录基线,不广播。
          // 这是「绝不重放历史提交」的兜底 —— 停机期间漏掉的提交最多只有一次(见
          // gitLastCommitHash 的持久化),而首次启用时把整段历史推出去才是真灾难。
          this.setGitBaseline(folder, currentHash);
          continue;
        }

        if (currentHash === folder.lastCommitHash) continue;

        // 检测到新提交,收集信息并广播(逐目标记账,见 broadcastGitCommit)
        const info = await getCommitInfo(folder.path, folder.lastCommitHash, currentHash);
        // 基线照常在检测当轮推进:送达保证已经交给待回执台账(未回执者在每轮扫描开头补投)。
        // 不再靠「冻住基线等下次全离线重试」—— 那种判据只要有一个对端在线就把基线推走了,
        // 其余离线对端永久收不到这一笔(内容同步了、提交少一笔,2026-09-28 实测)。
        this.setGitBaseline(folder, currentHash);
        if (info) {
          this.broadcastGitCommit(folder, info);
          // 新提交刚落地时,工作树里的文件改动可能还没经过扫描广播(fs-watch 偶发
          // 漏事件,或本轮扫描先于 checkout 完成):立刻补扫该目录,把内容经数据面
          // 推出去。否则通知先到、内容要等下一个兜底全扫(默认 10 分钟)才到,对端
          // 的干净观察期早已把通知结清,工作树永久脏(2026-12-28 实测约 110s 延迟)。
          await this.runScan(new Set([folder.id]));
        }
      }
    } finally {
      this.gitCheckRunning = false;
    }
  }

  /**
   * 结算挂起的对端提交通知(每轮扫描末尾,先于新提交检测)。
   *
   * 通知从**控制面**来,文件内容却走数据面、要等块拉齐 —— 立刻 `git add -A`
   * 会把半套文件定格成一笔提交,且基线已推进,永远不会再有第二笔通知来纠正。
   * 所以等接收台账排空再提交:排空判据用 receiveLedger 而非 peer 的 pending 表,
   * 前者在连接拆除时主动释放、有保鲜期自愈,后者在「对端消失但未断连」时可能
   * 永久滞留,拿它当判据会把结算无限期挂起。在途与否看**认领的新鲜度**:接收侧
   * 每收一块就刷新认领时刻,健康传输(哪怕慢链路上要跑十分钟)永不被打断;
   * 只有 60 秒收不到任何块的死认领才放行,照旧提交并告警 —— 保留活性优先于
   * 等待一个可能永不到来的终局。
   *
   * 「台账为空」还有一类假排空:刚重连/刚解停时**初始索引交换还没落定**,对端的
   * 索引未到、接收规划尚未产出,认领必然为空。旧判据把它当排空,重连后 2 秒就把
   * 半套文件定格成一笔提交(2026-10-14 实测:提交 09:00:02,内容 09:00:05 才落盘)。
   * 现在加上两条挡法:①该目录任一已挂 peer 的入向交换未落定(见
   * peer.initialCatchUpBlockedSince);②通知来源那一跳的会话已不在(内容可能停在
   * 半途,认领已随拆除释放)。两条都从首次挡道起以 60s 封顶,超时强制放行并告警。
   *
   * 工作树干净(内容早已落地并随上一笔结算提交过,或对端提交无净变更)时跳过
   * 提交,但仍把基线推到当前 HEAD:不提交就没有新哈希,基线不推进下一轮又会被
   * 「新提交检测」当成有一笔要广播的提交,白耗一次重试。
   *
   * 自动提交**本地失败**时不丢通知:内容已经在工作树里,退避重试就能补上(见
   * GIT_AUTO_COMMIT_MAX_ATTEMPTS);旧做法失败即丢,只能等下一条通知来顺带扫走,
   * 对端不再提交时工作树会一直脏着。次数用尽后只停止自动重试、通知仍保留 ——
   * 目录卡「提交失败」弹窗里的手动重试与下一条通知都要靠它(见 retryGitAutoCommit)。
   *
   * 真正落成一笔镜像提交后要把这条通知**中继**给本机其余对端(见 relayGitCommitNotify),
   * 链式拓扑 A—B—C 的末端因此也能提交;开头先补投两份未拿到回执的台账 —— 上一轮的
   * 中继(替别人转发)与本机的出站广播(自己那笔提交,见 gitBroadcast)。
   */
  private async flushPendingGitNotify(): Promise<void> {
    const CLAIM_IDLE_MAX_MS = 60_000;
    // 「交换未落定 / 来源会话不在」这两类挡法的封顶 —— 它们没有认领那样的自愈时钟
    const INITIAL_CATCH_UP_MAX_MS = 60_000;
    this.retryGitCommitRelays();
    this.retryGitCommitBroadcasts();
    for (const folder of this.folderStates) {
      const pending = folder.pendingGitNotify;
      if (!pending) continue;
      const mode = folder.config.gitSync;
      if (!mode || mode === 'off' || mode === 'send') {
        this.settlePendingGitNotify(folder);
        folder.gitDrainWarned = false;
        folder.gitDrainSince = undefined;
        continue;
      }
      // 自动重试已放弃:通知还挂着,但不再由扫描反复尝试 —— 留给用户手动重试,
      // 或下一条通知覆盖槽位时把计数归零(见 onGitCommitNotify)。
      // 手动重试之外还有一条出路:用户直接在终端 `git commit` 把工作树清干净 ——
      // 这笔内容已经提交,横幅再挂着就是误报,结清并推进基线;工作树仍脏才保留
      // 横幅等手动「立即提交」或下一条通知。
      if (folder.gitAutoCommitAttempts >= GIT_AUTO_COMMIT_MAX_ATTEMPTS) {
        if (!(await hasUncommittedChanges(folder.path))) {
          this.logger.info(
            `git auto-commit settled by external manual commit: ${folder.id} (from ${pending.msg.fromDeviceId}) "${pending.msg.commitMessage.split('\n')[0]}"`,
          );
          this.settlePendingGitNotify(folder);
          this.setGitBaseline(folder, await getLastCommitHash(folder.path));
        }
        continue;
      }
      // 暂停与身份拦阻是结算的中场休息、不是挡法本身:挂起计时清零,恢复后重新起算 ——
      // 否则一次隔夜的定时暂停就能把下面「交换未落定」的 60s 封顶用光,解停后对端
      // 的索引还没换完,半套文件就被强提交了。
      if (this.folderPausedNow(folder) || this.gitBlockedByIdentity(folder)) {
        folder.gitDrainWarned = false;
        folder.gitDrainSince = undefined;
        folder.gitCleanSince = undefined; // 中场休息:干净观察计时清零,恢复后重新起算
        continue;
      }
      // 剔除重写进行中(与推送互斥的 gitRewriteRunning 闸,见 stripGitCoAuthoredUnpushed):
      // filter-branch 正在重建该仓库的提交对象、结束时把分支指到新链 —— 此刻叠加自动提交,
      // 新提交会悬在被替换的旧链上、随重写一并孤儿化。暂缓一轮,闸放开后照常结算;
      // 与暂停同性质(中场休息),挂起计时一并清零、不消耗下面 60s 封顶的时钟。
      if (this.gitRewriteRunning) {
        folder.gitDrainWarned = false;
        folder.gitDrainSince = undefined;
        continue;
      }
      // 只认「还活着」的在途接收:本管线自己的陈旧认领(块重试耗尽的滞留)不算,
      // 它已由保鲜期判死,继续等只会把结算挂死(见 peer.ts 的认领保鲜期)
      const now = Date.now();
      const inFlight = [...folder.receiveLedger.values()].filter(
        (c) => now - c.ts < CLAIM_IDLE_MAX_MS,
      ).length;
      // 初始索引交换未落定的对端(**入向**腿,见 peer.initialCatchUpBlockedSince):
      // 对端索引还没到,接收规划都还没产出,此刻台账为空不代表没有入向内容。
      let catchUpPeers = 0;
      for (const p of folder.peers.values()) {
        if (p.initialCatchUpBlockedSince() !== undefined) catchUpPeers++;
      }
      // 通知来的那一跳会话已经不在了:内容可能停在半途且没人观察(peer 拆除即释放
      // 该管线的全部认领),等它重连把内容续上,或封顶。
      const sourceAway = pending.viaDeviceId !== undefined && !folder.peers.has(pending.viaDeviceId);
      const catchUpBlocked = catchUpPeers > 0 || sourceAway;
      const reasons: string[] = [];
      if (inFlight > 0) {
        reasons.push(`waiting for ${inFlight} in-flight receive(s), idle cap ${CLAIM_IDLE_MAX_MS / 1000}s`);
      }
      if (catchUpPeers > 0) reasons.push(`initial index exchange pending with ${catchUpPeers} peer(s)`);
      if (sourceAway) reasons.push(`notify source ${pending.viaDeviceId} is offline`);
      if (reasons.length > 0) {
        // 封顶记账从「交换/来源」首次挡道的观察起算;认领的挡法有保鲜期自愈、
        // 健康慢传输会被逐块刷新,不参与这个时钟(否则慢链路上跑十分钟的文件
        // 会把 60s 用光,收齐那一刻反手被强提交)。
        if (catchUpBlocked && folder.gitDrainSince === undefined) folder.gitDrainSince = now;
        if (!folder.gitDrainWarned) {
          folder.gitDrainWarned = true;
          this.logger.info(`git auto-commit deferred: ${folder.id} (${reasons.join('; ')})`);
        }
        // 到点强制放行:交换/来源不像认领那样有自愈时钟,没有封顶可能无限期悬着。
        const blockedSince = folder.gitDrainSince ?? now;
        if (catchUpBlocked && inFlight === 0 && now - blockedSince >= INITIAL_CATCH_UP_MAX_MS) {
          this.logger.warn(
            `git auto-commit flushing while catch-up unresolved: ${folder.id} (${reasons.join('; ')}) (partial content may be committed)`,
          );
        } else {
          continue;
        }
      }
      // 上一轮尝试失败后的退避期:通知留在队列里,到点再试。扫描是 5s 节拍,
      // 不退避就会对持久性失败(钩子、残留锁)每 5s 跑一遍 git、刷一屏 WARN。
      if (folder.gitAutoCommitRetryAt !== undefined && now < folder.gitAutoCommitRetryAt) continue;
      folder.gitDrainWarned = false;
      folder.gitDrainSince = undefined;
      const stalled = folder.receiveLedger.size;
      if (stalled > 0) {
        this.logger.warn(
          `git auto-commit flushing with ${stalled} stale claim(s) in the ledger: ${folder.id} (partial content may be committed)`,
        );
      }
      const { msg } = pending;
      // 工作树此刻干净,不等于通知对应的内容「真不需要提交」:通知走控制面、
      // 文件走数据面,前者常早到几秒(2026-12-15 实测:通知 09:01:06、内容 09:01:11
      // 才落盘)。旧逻辑在此立即 settle + 推基线 —— 内容随后落盘时通知已清、基线已
      // 等于 HEAD(内容落盘不是 commit,「新提交检测」看不到),再无机制补这笔,工作树
      // 永久脏。改为先观察一个短窗口:期间保留通知与基线,内容一到就走下面的正常
      // 镜像提交;观察期满仍干净才认作真·无变更并结算。
      if (folder.gitCleanSince === undefined) {
        folder.gitCleanSince = now;
        this.logger.info(
          `git auto-commit deferred: worktree clean, awaiting data-plane content: ${folder.id} (from ${msg.fromDeviceId}) "${msg.commitMessage.split('\n')[0]}"`,
        );
      }
      if (!(await hasUncommittedChanges(folder.path))) {
        if (now - folder.gitCleanSince < GIT_CLEAN_WORKTREE_GRACE_MS) continue; // 观察期内不结算
        // 观察期满仍是干净的:此刻确实没有可提交的内容(对端提交无净变更,或内容
        // 还在路上)。但不能把 changedFiles 就此丢掉 —— 数据面可能晚于观察期才
        // 落盘(2026-12-28 实测:发送端 fs-watch 漏事件,内容晚了约 110s 才广播),
        // 通知一清、基线一推,后续到达的内容就再无人提交,工作树永久脏。把清单
        // 记入漂移台账,内容到齐后由 healDeferredGitMirror 补一笔收敛提交;
        // 若内容始终不来或与 HEAD 本就一致,自愈按「工作树无未提交变更」摘除,
        // 不会产生空提交。
        folder.gitCleanSince = undefined;
        if (msg.changedFiles.length > 0) {
          this.recordGitDeferredMirror(folder, msg, msg.changedFiles);
          this.logger.info(
            `git auto-commit skipped (nothing to commit yet): ${folder.id} (from ${msg.fromDeviceId}) "${msg.commitMessage.split('\n')[0]}" — ${msg.changedFiles.length} 个文件转入漂移台账等待内容到达`,
          );
        } else {
          this.logger.info(
            `git auto-commit skipped (nothing to commit): ${folder.id} (from ${msg.fromDeviceId}) "${msg.commitMessage.split('\n')[0]}"`,
          );
        }
        this.settlePendingGitNotify(folder);
        this.setGitBaseline(folder, await getLastCommitHash(folder.path));
        continue;
      }
      // 工作树已有内容(数据面落盘):清掉干净观察计时,走下面的正常镜像提交
      folder.gitCleanSince = undefined;
      /* ── 机制一:结算前逐文件内容对齐(宁缺勿错)──
       * 台账排空只证明「没有在途接收」,不证明「内容已经落齐」:对端镜像提交把
       * 半途内容定格(消息对、内容错)的事故里,认领早已释放、结算闸门一路放行,
       * 差的就是这一道内容比对。把 changedFiles 拆成两份:工作树内容与本机索引
       * 逐块一致的(或索引墓碑 + 盘上已删的)才进本次镜像提交;未对齐的不提交,
       * 记入漂移台账(gitDeferredMirror),由 healDeferredGitMirror 在内容到齐后
       * 补提交 —— 这些文件从此不在任何通知的 changedFiles 里,不记台账就永久挂起。
       * 旧版对端的通知没有文件清单(changedFiles 为空),无从逐文件判定,保持
       * 既有全量兜底不变。 */
      let stageFiles = msg.changedFiles;
      let deferredFiles: string[] = [];
      let committedFiles: string[] = [];
      if (msg.changedFiles.length > 0) {
        const aligned: string[] = [];
        for (const rel of msg.changedFiles) {
          if (workTreeContentAligned(folder.path, rel, folder.localIndex.get(rel))) aligned.push(rel);
          else deferredFiles.push(rel);
        }
        // 对齐只说明「盘上字节 == 本机索引」,不代表通知对应的新内容已经落盘:
        // 内容还在数据面路上时,盘上还是旧内容、本机索引也是旧内容,两者自然对齐,
        // 但相对 HEAD 毫无变化。若把这种文件算进镜像提交,git add 不会 stage 任何
        // 东西(2026-12-28 实测:129 个文件只提交了已落盘的 5 个),通知一结算,
        // 随后到达的 124 个文件就永久脏在 worktree。再用 git status 逐路径问一遍
        // 「相对 HEAD 是否真有未提交变更」:没有变更的视为内容未到,转入漂移台账。
        let ready = aligned;
        if (aligned.length > 0) {
          const dirty = await uncommittedPaths(folder.path, aligned);
          if (dirty !== null) {
            ready = aligned.filter((rel) => dirty.has(rel));
            const notYet = aligned.filter((rel) => !dirty.has(rel));
            if (notYet.length > 0) deferredFiles.push(...notYet);
          }
        }
        if (aligned.length === 0) {
          // 全都不对齐:一笔也不提交 —— 半途内容绝不能被定格;但通知照常结算 +
          // 基线推进(沿用「干净工作树跳过提交但推进基线」的口径,通知本身不能
          // 卡住),剩余文件交给漂移台账的自愈。
          this.logger.warn(
            `git auto-commit settled without commit (no changed file content aligned with the local index): ${folder.id} (from ${msg.fromDeviceId}) "${msg.commitMessage.split('\n')[0]}" — ${deferredFiles.length} 个文件进漂移台账: ${deferredFiles.slice(0, 10).join(', ')}${deferredFiles.length > 10 ? ' …' : ''}`,
          );
          this.recordGitDeferredMirror(folder, msg, deferredFiles);
          this.settlePendingGitNotify(folder);
          this.setGitBaseline(folder, await getLastCommitHash(folder.path));
          continue;
        }
        // 对齐但相对 HEAD 无变更的文件已经进了漂移台账;若一个待提交的都没有,
        // 仍按既有契约落一笔 --allow-empty 空提交(两端提交链对齐),stageFiles
        // 必须保留非空清单,否则 autoCommit 会退回全量 add -A 兜底。
        stageFiles = ready.length > 0 ? ready : aligned;
        committedFiles = ready;
        if (deferredFiles.length > 0) {
          this.logger.info(
            `git mirror commit narrowed to content-aligned files: ${folder.id} — committing ${ready.length}, deferring ${deferredFiles.length} to the drift ledger (${deferredFiles.slice(0, 10).join(', ')}${deferredFiles.length > 10 ? ' …' : ''})`,
          );
        }
      }
      const filesDesc = stageFiles.length
        ? `${stageFiles.length} 个文件: ${stageFiles.slice(0, 10).join(', ')}${stageFiles.length > 10 ? ' …' : ''}`
        : '无文件变更';
      this.logger.info(
        `auto-committing: ${folder.id} (from ${msg.fromDeviceId}) "${msg.commitMessage.split('\n')[0]}" — ${filesDesc}`,
      );
      folder.gitAutoCommitAttempts += 1;
      // 目录级开关 gitStripCoAuthored:开启时在组装出的最终消息上剔除 Co-Authored-By
      // 尾注(缺省关闭 = 行为不变)。中继给其余对端的仍是原始通知,只有本机落库的
      // 这笔镜像提交信息被剔除。
      const mirrorMessage = composeMirrorCommitMessage(msg);
      const result = await autoCommit(
        folder.path,
        folder.config.gitStripCoAuthored === true ? stripCoAuthoredBy(mirrorMessage) : mirrorMessage,
        // 范围收敛:只 stage 通知宣称的文件 —— 工作树里用户并发的未提交改动
        // 不属于这笔镜像提交,绝不能被 add -A 顺手打包(根治 2026-11-04 的
        // 「脚本改名被回声镜像消息吞掉」事故);机制一再此之上再按内容对齐收窄
        // (见上),内容未落齐的文件绝不定格进提交
        stageFiles,
      );
      if (result.success) {
        this.logger.info(`auto-commit success: ${folder.id} -> ${result.hash?.slice(0, 8)}`);
        // 逐文件容错跳过的路径(本机 git 从未见过,批量 add 会一票否决的那种):
        // 这笔提交照常落,但跳过的文件没有任何后续机制会再认领 —— 必须留痕。
        if (result.skippedPaths?.length) {
          this.logger.warn(
            `git mirror commit skipped ${result.skippedPaths.length} path(s) absent from this repo (commit proceeds): ${folder.id}: ${result.skippedPaths.join(', ')}`,
          );
        }
        this.settlePendingGitNotify(folder);
        // 更新基线并落盘:防止扫描循环把这个自动提交误判为「新提交」再广播回去(死循环防护)
        this.setGitBaseline(folder, result.hash ?? (await getLastCommitHash(folder.path)));
        // 同时把本机产生的新哈希也加入去重集合
        if (folder.lastCommitHash) {
          folder.processedRemoteCommits.add(folder.lastCommitHash);
        }
        this.relayGitCommitNotify(folder, msg);
        // 未对齐的文件进漂移台账(提交失败则不动台账:通知还挂着,下轮结算会重新判定)
        if (deferredFiles.length > 0) {
          this.recordGitDeferredMirror(folder, msg, deferredFiles);
        }
        // 本笔镜像提交已把「此前欠着、这次对齐了」的文件一并提交:从台账摘除,
        // 否则自愈会对着 HEAD 里已有的内容再补一笔空收敛提交
        const ledger = folder.gitDeferredMirror;
        if (ledger && committedFiles.length > 0) {
          const remaining = ledger.files.filter((rel) => !committedFiles.includes(rel));
          if (remaining.length !== ledger.files.length) {
            this.setGitDeferredMirror(folder, remaining.length > 0 ? { hash: ledger.hash, message: ledger.message, files: remaining } : null);
          }
        }
      } else {
        const error = result.error ?? 'git auto-commit failed';
        this.logger.warn(
          `auto-commit failed (attempt ${folder.gitAutoCommitAttempts}/${GIT_AUTO_COMMIT_MAX_ATTEMPTS}): ${folder.id}: ${error}`,
        );
        // 通知不丢:内容还在工作树里,退避到点再试就能补上这一笔。横幅给出能照着做的
        // 提示(残留 index.lock 是这类失败里最常见、也是唯一需要用户动手的一种)。
        const hint = describeAutoCommitFailure(error);
        this.recordFolderError(
          folder.id,
          new Error(hint ? `${error}\n${hint}` : error),
          'Git 自动提交失败',
          'git-auto-commit',
        );
        if (folder.gitAutoCommitAttempts >= GIT_AUTO_COMMIT_MAX_ATTEMPTS) {
          // 停止自动重试但**保留通知与横幅**:工作树依旧是脏的、这一笔仍未提交,
          // 手动「立即提交」与下一条通知都还要用它(提交信息 / 积压内容);下一次
          // 提交的通知照旧覆盖并重置计数。横幅由 settle / 新通知成功提交后自清。
          folder.gitAutoCommitRetryAt = undefined;
          this.logger.warn(
            `auto-commit giving up after ${GIT_AUTO_COMMIT_MAX_ATTEMPTS} attempts: ${folder.id}; notify kept for manual retry or the next commit notification`,
          );
        } else {
          folder.gitAutoCommitRetryAt = now + GIT_AUTO_COMMIT_RETRY_MS;
        }
      }
    }
  }

  /**
   * 通知已结清(提交成功 / 工作树干净无需提交 / 目录关掉了 git 同步):清队列、
   * 重试账与专属横幅。放弃重试那一步刻意不走这里 —— 工作树还脏,横幅要留着。
   */
  private settlePendingGitNotify(folder: FolderState): void {
    folder.pendingGitNotify = null;
    folder.gitAutoCommitAttempts = 0;
    folder.gitAutoCommitRetryAt = undefined;
    folder.gitCleanSince = undefined;
    this.clearFolderError(folder.id, { onlyKind: 'git-auto-commit' });
  }

  /** 更新漂移台账并落盘(与 setGitRelay 同一套「内存与配置同值」不变式;null = 台账已收敛清空)。 */
  private setGitDeferredMirror(folder: FolderState, next: GitDeferredMirrorRecord | null): void {
    folder.gitDeferredMirror = next;
    persistFolderGitDeferredMirror(this.configPath, folder.id, next ?? undefined);
  }

  /**
   * 把结算时未对齐的文件并入该目录的漂移台账。多笔通知的欠账合并去重(files 取并集),
   * hash/message 取最新一笔 —— 台账只描述「这些内容还没提交」,收敛提交的信息引用
   * 最新的来源即可。
   */
  private recordGitDeferredMirror(folder: FolderState, msg: GitCommitNotifyMsg, files: string[]): void {
    const prev = folder.gitDeferredMirror;
    const merged = prev ? [...new Set([...prev.files, ...files])] : files;
    this.setGitDeferredMirror(folder, { hash: msg.commitHash, message: msg.commitMessage, files: merged });
  }

  /**
   * 漂移台账自愈:结算后经数据面落齐/回落的内容,补一笔收敛提交(机制二)。
   *
   * 镜像提交按内容对齐收窄后,未对齐的文件进了台账 —— 而它们从此不在任何通知的
   * changedFiles 里(范围收敛拒绝扫荡),没人再提交就永久脏着。这里在每轮
   * checkGitCommits 开头逐文件复查「工作树内容 vs 本机索引」:已对齐的收集起来,
   * 非空则 autoCommit 一笔**本地新提交**(消息 `chore: 收敛镜像提交后到达的内容
   * (<hash8> <原消息首行>)`),成功后从台账摘除;失败沿用 describeAutoCommitFailure
   * 提示与错误通道,台账保留下轮再试 —— 不设上限次数,内容不到齐就一直脏着,
   * 反正对齐判据保证了提交内容不会错。
   *
   * 收敛提交会被同轮的新提交检测当作新 HEAD 正常广播给对端(对端工作树内容一致 →
   * 对端结算走「nothing to commit」跳过并推进基线,可接受 —— 内容早已一致,只欠
   * 一笔提交记录)。中途叠加的暂停/身份闸/重写闸与结算闸门同口径:中场休息,不自愈。
   */
  private async healDeferredGitMirror(): Promise<void> {
    for (const folder of this.folderStates) {
      const ledger = folder.gitDeferredMirror;
      if (!ledger) continue; // 台账为空:零开销(不读盘不比文件)
      if (this.folderPausedNow(folder) || this.gitBlockedByIdentity(folder)) continue;
      if (this.gitRewriteRunning) continue; // filter-branch 进行中:叠加自动提交会被孤儿化(见结算闸门)
      // 关了 git 同步不再动它的仓库(改模式会清台账,这里兜手改配置的底)
      const mode = folder.config.gitSync;
      if (!mode || mode === 'off') continue;
      if (!isGitRepo(folder.path)) continue;
      const aligned = ledger.files.filter((rel) => workTreeContentAligned(folder.path, rel, folder.localIndex.get(rel)));
      if (aligned.length === 0) continue; // 内容还没到齐:下轮再试(不设上限)
      // 对齐只说明盘上内容与索引一致,不代表 HEAD 里还没有这份内容:对端提交
      // 无净变更、或内容已随别的提交落库时,直接 autoCommit 会落一笔空提交。
      // 逐路径问 git status,只提交真正还有未提交变更的文件;对齐且已干净的
      // 直接从台账摘除。
      const dirty = await uncommittedPaths(folder.path, aligned);
      if (dirty === null) continue; // git 查询失败:按未知处理,下轮再试
      const toCommit = aligned.filter((rel) => dirty.has(rel));
      // 「对齐且干净」不等于「内容已落库」:索引墓碑 + 盘上缺失对目标新增、
      // 数据面尚未送到的文件同样成立(2026-12-28 resource.lx 实测:自愈据此
      // 清掉台账,随后内容落地成未跟踪文件,再无人提交)。只有 HEAD 里确实
      // 已有该路径的才算已落库;HEAD 里没有的留在台账里等内容到达。
      const clean = aligned.filter((rel) => !dirty.has(rel));
      let settled: string[] = [];
      if (clean.length > 0) {
        const inHead = await pathsInHead(folder.path, clean);
        if (inHead === null) continue; // git 查询失败:按未知处理,下轮再试
        settled = clean.filter((rel) => inHead.has(rel));
      }
      if (toCommit.length === 0) {
        if (settled.length === 0) continue; // 内容还没到:下轮再试
        const remaining = ledger.files.filter((rel) => !settled.includes(rel));
        this.setGitDeferredMirror(
          folder,
          remaining.length > 0 ? { hash: ledger.hash, message: ledger.message, files: remaining } : null,
        );
        this.logger.info(
          `git drift ledger cleared without commit (content already matches HEAD): ${folder.id} (${settled.length} 个文件)`,
        );
        continue;
      }
      const subject = ledger.message.split('\n')[0] ?? '';
      const message = `chore: 收敛镜像提交后到达的内容 (${ledger.hash.slice(0, 8)} ${truncateGitSubject(subject)})`;
      const result = await autoCommit(folder.path, message, toCommit);
      if (result.success) {
        const remaining = ledger.files.filter((rel) => !toCommit.includes(rel) && !settled.includes(rel));
        this.setGitDeferredMirror(
          folder,
          remaining.length > 0 ? { hash: ledger.hash, message: ledger.message, files: remaining } : null,
        );
        this.logger.info(
          `git drift healed: ${folder.id} -> ${result.hash?.slice(0, 8)} (${toCommit.length} 个文件: ${toCommit.slice(0, 10).join(', ')}${toCommit.length > 10 ? ' …' : ''})`,
        );
        if (result.skippedPaths?.length) {
          this.logger.warn(
            `git drift heal skipped ${result.skippedPaths.length} path(s) absent from this repo (commit proceeds): ${folder.id}: ${result.skippedPaths.join(', ')}`,
          );
        }
      } else {
        const error = result.error ?? 'git auto-commit failed';
        this.logger.warn(`git drift heal commit failed: ${folder.id}: ${error}`);
        const hint = describeAutoCommitFailure(error);
        this.recordFolderError(
          folder.id,
          new Error(hint ? `${error}\n${hint}` : error),
          'Git 漂移收敛提交失败',
          'git-auto-commit',
        );
      }
    }
  }

  /**
   * 把一笔远端提交通知**原样**中继给本机该目录的其余对端(不含通知来源)。
   *
   * 只在镜像提交真的成功之后调用,这正是链路不会成环的原因:一笔提交每经一台
   * 真正落了提交的设备才多走一跳;回到提交者自己(或任何内容已齐的设备)时,
   * 工作树必然干净 → 走 skip 分支不再提交,也就不会再转发。此外接收方按
   * commitHash 在入队前就去重,所以 mesh 拓扑下直连的两条路径只会各落一笔提交、
   * 第二份通知在门口即被丢弃。
   *
   * 不改写消息任何字段:fromDeviceId 仍是最初那台提交设备,commitHash 仍是它的哈希,
   * 中继设备自己的镜像哈希从头到尾不出门。
   */
  private relayGitCommitNotify(folder: FolderState, msg: GitCommitNotifyMsg): void {
    // 'receive' 只进不出:这种模式的设备不向对端发任何 git 提交消息,中继也不破例
    if (folder.config.gitSync !== 'full') return;
    const targets = (folder.config.devices ?? []).filter((d) => d !== msg.fromDeviceId);
    const attempts = new Map<string, number>();
    let pending: string[] = [];
    let sent: string[] = [];
    if (targets.length) {
      const push = this.pushGitNotifyTargets(msg, targets, attempts);
      pending = push.pending;
      sent = push.sent;
    }
    // 单笔槽位:未拿到回执者留在台账里(压根没人可投则清空),回执到达即摘除
    this.setGitRelay(folder, pending.length ? { msg, targets: pending, attempts } : null);
    const offline = targets.filter((d) => !sent.includes(d));
    const hash8 = msg.commitHash.slice(0, 8);
    if (sent.length) {
      this.logger.info(`git commit relayed: ${folder.id} ${hash8} -> ${sent.join(', ')} (awaiting ack)`);
    }
    if (offline.length) {
      this.logger.info(
        `git commit relay deferred: ${folder.id} ${hash8} (offline: ${offline.join(', ')}, retry next scan)`,
      );
    }
  }

  /**
   * 逐目标补投一份通知台账。口径与邀请台账一致(见 net/offer-retry.ts):
   * **本地写成功不等于送达** —— 回执到达前目标一律留着;离线不消耗重发次数
   * (它回来时补投,这正是「内容同步了、提交少一笔」的解药);写成功却总是不回执的
   * 设备(旧版本对端不认识 git-commit-notify)到上限单独摘除,绝不无限重发。
   */
  private pushGitNotifyTargets(
    msg: GitCommitNotifyMsg,
    targets: string[],
    attempts: Map<string, number>,
  ): { pending: string[]; dropped: string[]; sent: string[] } {
    const pending: string[] = [];
    const dropped: string[] = [];
    const sent: string[] = [];
    for (const deviceId of targets) {
      if (!this.sendControlTo(deviceId, msg)) {
        pending.push(deviceId);
        continue;
      }
      sent.push(deviceId);
      const tries = (attempts.get(deviceId) ?? 0) + 1;
      attempts.set(deviceId, tries);
      (tries >= GIT_NOTIFY_MAX_RESENDS ? dropped : pending).push(deviceId);
    }
    return { pending, dropped, sent };
  }

  /**
   * 补投上一轮没拿到回执的中继(对端当时离线、握手未完,或写了却没真正送到),含 daemon
   * 重启前留在配置里的那笔 —— 台账落盘就是为了让这一跳不因重启永久丢失。
   */
  private retryGitCommitRelays(): void {
    for (const folder of this.folderStates) {
      const relay = folder.gitRelay;
      if (!relay) continue;
      const shared = folder.config.devices ?? [];
      const live = relay.targets.filter((d) => d !== relay.msg.fromDeviceId && shared.includes(d));
      if (folder.config.gitSync !== 'full' || live.length === 0) {
        // 模式被改成 receive/off,或这些目标已不再共享该目录:台账作废,绝不越权外发
        this.setGitRelay(folder, null);
        this.logger.info(
          `git commit relay dropped: ${folder.id} ${relay.msg.commitHash.slice(0, 8)} (${
            folder.config.gitSync !== 'full' ? 'gitSync no longer full' : 'no shared target left'
          })`,
        );
        continue;
      }
      if (this.folderPausedNow(folder)) continue;
      const { pending, dropped, sent } = this.pushGitNotifyTargets(relay.msg, live, relay.attempts);
      if (!sent.length) continue; // 一台都够不着:静等下一轮,不刷屏(台账已落盘,重启也丢不掉)
      this.setGitRelay(folder, pending.length ? { msg: relay.msg, targets: pending, attempts: relay.attempts } : null);
      const hash8 = relay.msg.commitHash.slice(0, 8);
      if (dropped.length) {
        this.logger.warn(
          `git commit relay abandoned: ${folder.id} ${hash8} (no ack from ${dropped.join(', ')} after ${GIT_NOTIFY_MAX_RESENDS} resend(s); peer may run an old version without git-commit-ack)`,
        );
      }
      this.logger.info(
        `git commit relay resent: ${folder.id} ${hash8} (${
          pending.length ? `awaiting ack: ${pending.join(', ')}` : 'no target left'
        })`,
      );
    }
  }

  /**
   * 补投本机出站广播里还没拿到回执的那笔提交(逐目标)。规则与中继补投同形:
   * 模式已不再发送、目标已不再共享该目录 → 台账作废;暂停期间按住不投(恢复即续);
   * 目标全部离线时静默等待,**不放弃** —— 这笔提交可能再也没有下一笔来带走它。
   */
  private retryGitCommitBroadcasts(): void {
    for (const folder of this.folderStates) {
      const ledger = folder.gitBroadcast;
      if (!ledger) continue;
      const shared = folder.config.devices ?? [];
      const live = ledger.targets.filter((d) => shared.includes(d));
      const mode = folder.config.gitSync;
      if (!mode || mode === 'off' || mode === 'receive' || live.length === 0) {
        this.setGitBroadcast(folder, null);
        this.logger.info(
          `git commit broadcast dropped: ${folder.id} ${ledger.msg.commitHash.slice(0, 8)} (${
            !mode || mode === 'off' || mode === 'receive' ? 'gitSync no longer sends' : 'no shared target left'
          })`,
        );
        continue;
      }
      if (this.folderPausedNow(folder)) continue;
      const { pending, dropped, sent } = this.pushGitNotifyTargets(ledger.msg, live, ledger.attempts);
      if (!sent.length) continue; // 同上:全离线就静等,不放弃这笔账
      this.setGitBroadcast(
        folder,
        pending.length ? { msg: ledger.msg, targets: pending, attempts: ledger.attempts } : null,
      );
      const hash8 = ledger.msg.commitHash.slice(0, 8);
      if (dropped.length) {
        this.logger.warn(
          `git commit broadcast abandoned: ${folder.id} ${hash8} (no ack from ${dropped.join(', ')} after ${GIT_NOTIFY_MAX_RESENDS} resend(s); peer may run an old version without git-commit-ack)`,
        );
      }
      this.logger.info(
        `git commit broadcast resent: ${folder.id} ${hash8} (${
          pending.length ? `awaiting ack: ${pending.join(', ')}` : 'no target left'
        })`,
      );
    }
  }

  /** 更新基线哈希并落盘(内存与磁盘始终同值,热重载读回的必然是最新基线)。 */
  private setGitBaseline(folder: FolderState, hash: string | null): void {
    if (folder.lastCommitHash === hash) return;
    folder.lastCommitHash = hash;
    if (hash === null) {
      // 非 git 仓库:清掉磁盘上的陈旧基线,免得日后重建仓库时拿旧哈希去比对
      mutateConfig(this.configPath, (config) => {
        const f = config.sharedFolders.find((x) => folderIdFor(x) === folder.id);
        if (!f || f.gitLastCommitHash === undefined) return false;
        f.gitLastCommitHash = undefined;
      });
    } else {
      setFolderGitLastCommitHash(this.configPath, folder.id, hash);
    }
  }

  /**
   * 更新中继台账并落盘(内存与配置同值):daemon 重启后 readGitPending 读回这份记录,
   * 这一跳就不会因为「B 在投给 C 之前重启」而永久丢失。重发计数只活在内存(见 attempts)。
   */
  private setGitRelay(folder: FolderState, next: GitCommitLedger | null): void {
    folder.gitRelay = next;
    setFolderGitRelayPending(this.configPath, folder.id, next ? toGitPendingRecord(next) : undefined);
  }

  /** 更新出站广播的待回执台账并落盘(与 setGitRelay 同一套「内存与配置同值」不变式)。 */
  private setGitBroadcast(folder: FolderState, next: GitCommitLedger | null): void {
    folder.gitBroadcast = next;
    setFolderGitBroadcastPending(this.configPath, folder.id, next ? toGitPendingRecord(next) : undefined);
  }

  /**
   * 向目录的**每一台**对端设备广播 git 提交通知,并把这份名单原样记入待回执台账。
   *
   * 旧实现返回「是否至少送达一个对端」,调用方据此推进基线 —— 于是一台在线就能替全体
   * 决定性,离线那台永久漏掉这笔通知。现在判定权交给回执:每台设备各自记账,基线照常
   * 推进(补投不再依赖冻住基线,而依赖台账本身)。
   */
  private broadcastGitCommit(folder: FolderState, info: CommitInfo): void {
    const devices = folder.config.devices ?? [];
    // 新的一笔覆盖旧台账时必须**合并**旧清单:镜像提交改成范围收敛(bd72cb9)后,
    // 接收方只 stage 清单里声明的路径 —— 旧台账未回执就被覆盖的话,只出现在旧
    // changedFiles 里的文件从此不在任何通知里,在接收方 worktree 永久挂成
    // 「已改未提交」(2026-11-10 ws 超时修复一笔被 fs-watch 一笔顶掉漏
    // moonbit/api/ws_test.mbt 实测;注释里「接收方 git add -A 全量扫」的旧前提
    // 已随范围收敛消失)。合并后由新这笔的镜像提交一并收齐;旧文件内容早已随
    // 数据面落地,个别仍在途的由接收方内容对齐闸 + 漂移台账自愈兜底。
    const stale = folder.gitBroadcast;
    let changedFiles = info.changedFiles;
    let commitSubjects = info.commitSubjects;
    if (stale && stale.msg.commitHash !== info.hash) {
      changedFiles = [...new Set([...stale.msg.changedFiles, ...info.changedFiles])];
      commitSubjects = [
        ...new Set([...(stale.msg.commitSubjects ?? []), ...(info.commitSubjects ?? [])]),
      ];
    }
    const msg: GitCommitNotifyMsg = {
      kind: 'git-commit-notify',
      fromDeviceId: this.identity.deviceId,
      folderId: folder.id,
      commitHash: info.hash,
      commitMessage: info.fullMessage,
      changedFiles,
      diffStat: info.diffStat,
      commitSubjects,
      parentHash: info.parentHash,
    };
    const attempts = new Map<string, number>();
    const pending = devices.length ? this.pushGitNotifyTargets(msg, devices, attempts).pending : [];
    // 未回执者重新起账(attempts 归零),但欠账清单已并入新通知,不随覆盖丢失
    this.setGitBroadcast(folder, pending.length ? { msg, targets: pending, attempts } : null);
    this.logger.info(
      `git commit broadcast: ${folder.id} ${info.hash.slice(0, 8)} "${info.message.split('\n')[0]}" (${info.changedFiles.length} 个文件: ${info.changedFiles.slice(0, 10).join(', ')}${info.changedFiles.length > 10 ? ` …等 ${info.changedFiles.length} 个` : ''})`,
    );
    if (pending.length) {
      this.logger.info(`git commit awaiting ack: ${folder.id} ${info.hash.slice(0, 8)} (${pending.join(', ')})`);
    }
  }

  /**
   * 处理对端发来的 git 提交通知:**只入队,不立即提交**。
   * 通知来自控制面,而本次提交的内容还要经数据面把块拉齐才落盘 —— 立刻
   * git add -A 定格的是半套文件,且基线一推进就永远不会再有通知来纠正。
   * 实际提交由 flushPendingGitNotify 在扫描末尾等接收台账排空后执行,
   * 提交成功后这条通知还会被中继给本机该目录的其余对端(见 relayGitCommitNotify)。
   *
   * `hopDeviceId` 是送达这条通知的那一跳(会话)设备 id,随队入账;结算闸门用它
   * 对账「承载它的会话是否还在」——中继场景下消息署名的来源设备未必与本机直连。
   */
  private onGitCommitNotify(msg: Extract<ControlMessage, { kind: 'git-commit-notify' }>, hopDeviceId?: string): void {
    // 对端可能未升级、仍发 git 引号转义的中文名路径("docs/\346\265\201...")。
    // 在入口一次性解码成真实路径:后续内容对齐(localIndex.get)、镜像 stage、
    // 台账落盘、向第三跳广播全都拿到真路径,一处收口全链路生效。
    if (msg.changedFiles.some((p) => p.startsWith('"'))) {
      msg = { ...msg, changedFiles: msg.changedFiles.map(decodeGitPath) };
    }
    const { fromDeviceId, folderId, commitHash } = msg;

    const folder = this.folderStates.find((f) => f.id === folderId);
    if (!folder) return;

    // 只处理启用了接收的模式('receive' 或 'full')
    const mode = folder.config.gitSync;
    if (!mode || mode === 'off' || mode === 'send') return;

    // 去重:已处理过的提交跳过。在入队时登记 —— 结算前同一通知重达(重连补发)
    // 不应排队两次
    if (folder.processedRemoteCommits.has(commitHash)) return;
    folder.processedRemoteCommits.add(commitHash);

    // 限制去重集合大小,防止无限膨胀(保留最新的一半)
    if (folder.processedRemoteCommits.size > 1000) {
      const toRemove = [...folder.processedRemoteCommits].slice(0, 500);
      for (const h of toRemove) folder.processedRemoteCommits.delete(h);
    }

    if (!isGitRepo(folder.path)) {
      this.logger.info(`git-commit-notify ignored: ${folderId} is not a git repo`);
      return;
    }

    // 覆盖旧槽时合并旧清单:结算改成范围收敛后,只出现在旧 changedFiles 里的
    // 文件若随覆盖丢弃,就再也不进任何镜像提交(与发送方台账合并同因同果,
    // 见 broadcastGitCommit)。镜像提交锚定新通知的哈希与消息,清单取并集。
    let merged = msg;
    const stale = folder.pendingGitNotify;
    if (stale && stale.msg.commitHash !== msg.commitHash) {
      merged = {
        ...msg,
        changedFiles: [...new Set([...stale.msg.changedFiles, ...msg.changedFiles])],
        commitSubjects: [
          ...new Set([...(stale.msg.commitSubjects ?? []), ...(msg.commitSubjects ?? [])]),
        ],
      };
    }
    folder.pendingGitNotify = { msg: merged, viaDeviceId: hopDeviceId };
    // 新消息覆盖旧槽:上一笔的失败次数、退避与干净观察计时一起归零,让新消息立刻试一次
    folder.gitAutoCommitAttempts = 0;
    folder.gitAutoCommitRetryAt = undefined;
    folder.gitCleanSince = undefined;
    this.logger.info(
      `git-commit-notify queued: ${folderId} (from ${fromDeviceId}) "${msg.commitMessage.split('\n')[0]}"`,
    );
  }

  /**
   * 收到投递回执:从对应台账里摘掉这台设备。
   *
   * 两个槽(本机出站广播 `gitBroadcast`、替别人转发 `gitRelay`)都按 (folderId,
   * commitHash) 认领台账,而同一目录的同一哈希只可能出自一处 —— 自己提交的不会
   * 出现在转发槽里,转发的哈希属于最初那台提交设备。所以逐个槽匹配、命中即摘。
   * 哈希与台账不符 = 陈旧回执(新的一笔已覆盖旧的那笔),忽略。
   */
  private onGitCommitAck(msg: GitCommitAckMsg): void {
    const folder = this.folderStates.find((f) => f.id === msg.folderId);
    if (!folder) return;
    const hash8 = msg.commitHash.slice(0, 8);
    for (const which of ['broadcast', 'relay'] as const) {
      const ledger = which === 'broadcast' ? folder.gitBroadcast : folder.gitRelay;
      if (!ledger || ledger.msg.commitHash !== msg.commitHash) continue;
      const pending = ledger.targets.filter((d) => d !== msg.fromDeviceId);
      if (pending.length === ledger.targets.length) continue; // 这台设备不在该槽名单里
      ledger.attempts.delete(msg.fromDeviceId);
      const next: GitCommitLedger | null = pending.length
        ? { msg: ledger.msg, targets: pending, attempts: ledger.attempts }
        : null;
      if (which === 'broadcast') this.setGitBroadcast(folder, next);
      else this.setGitRelay(folder, next);
      this.logger.info(
        `git commit ${which} acked by ${msg.fromDeviceId}: ${folder.id} ${hash8}${
          pending.length ? ` (awaiting ack: ${pending.join(', ')})` : ''
        }`,
      );
    }
  }

  /* ==================== 连接与会话 ==================== */

  /**
   * 入站连接授权:握手阶段已用 Ed25519 签名校验对端身份(verifyKxMessage),
   * 此处不再因「未互相信任」而拒连。否则一方添加另一方时,对方收不到配对请求
   * (连接被拒 → 控制面消息到不了 → 不弹「待确认」)。未确认前的会话仅开放控制面,
   * 不交换文件索引(见 startSyncSession 对 allowed 的判断),信任在「待确认」弹窗确认后建立。
   */
  private acceptPeer(): boolean {
    return true;
  }

  /** 与某对端的当前会话是否存在且 socket 仍处于 OPEN 状态。 */
  isPeerConnected(deviceId: string): boolean {
    const session = this.peerSessions.get(deviceId);
    return !!session && session.socket.readyState === WebSocket.OPEN;
  }

  /** 会话是否仍然可用:socket 处于 OPEN 状态。 */
  private sessionAlive(session: ActiveSession): boolean {
    return session.socket.readyState === WebSocket.OPEN;
  }

  private registerPeer(deviceId: string, url?: string): void {
    if (url) {
      this.outboundPeerUrls.set(deviceId, url);
    }
    // 连接已建立:作废挂起的重连定时器与退避计数
    const timer = this.reconnectTimers.get(deviceId);
    if (timer) {
      clearTimeout(timer);
      this.reconnectTimers.delete(deviceId);
    }
    this.reconnectAttempts.delete(deviceId);
  }

  /**
   * 连接到指定对端并建立同步会话;失败时按调用方策略处理(默认记日志)。
   * 注意:不要在这里「发现已有会话就关闭新拨号」——对端可能已把这条连接
   * 登记为书签(它视角里没有存活会话),单方面关闭会杀掉对端唯一的活连接,
   * 双向同时拨号时会形成互相杀连接的重连风暴。重复连接一律照常注册为
   * 备份会话(startSyncSession 的书签策略保证书签永远指向存活连接)。
   */
  connectTo(
    url: string,
    opts: {
      onConnected?: (remoteDeviceId: string) => void;
      onRejected?: (error: unknown) => void;
    } = {},
  ): void {
    // 关闭中不再发起新连接(forceReconnect 也走这里):否则退出路径上会多出一条
    // 在途拨号,与正在关闭的进程竞争。
    if (this.closed) return;
    void connectPeer(this.identity, url, this.peerPort)
      .then(({ socket, remoteDeviceId, key, peerCaps, takePendingFrames }) => {
        opts.onConnected?.(remoteDeviceId);
        if (this.acceptPeer()) {
          this.startSyncSession(socket, remoteDeviceId, key, url, takePendingFrames, peerCaps);
        }
      })
      .catch((error) => {
        if (opts.onRejected) {
          opts.onRejected(error);
        } else {
          this.logger.error(`connect to ${url} failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      });
  }

  /**
   * 重连原因:日志必须区分「链路断开」与「拨号失败」。后者(ECONNREFUSED /
   * ENETUNREACH / 超时)是对端离线(手机关 WiFi / 换网)或本机记录的地址已失效的
   * **常态**,不是事故;以前两者都记成「disconnected」,且失败原因被整个吞掉,
   * 排查流量问题时完全无法定性(2026-10 排查移动端耗电时实测:某对端 30k 条
   * 重连日志里七成是拨号失败)。
   */
  private scheduleReconnect(deviceId: string, cause: ReconnectCause): void {
    if (this.closed) return;
    const url = this.outboundPeerUrls.get(deviceId);
    if (!url) return;
    // attempts = 已连续失败次数:首连失败(0)立即重试,之后指数退避
    const attempts = this.reconnectAttempts.get(deviceId) ?? 0;
    this.reconnectAttempts.set(deviceId, attempts + 1);
    const delay = reconnectDelayMs(attempts);
    // 无网时把退避抬到 5 分钟下限:拨号必败,重试节奏交给「网络恢复事件」驱动
    // (refreshNetworkStateAndApply 会清掉这些定时器立即补拨),拉长不影响重连速度
    const effectiveDelay = offlineAwareReconnectDelay(delay, this.networkOnline);
    if (cause.kind === 'dial-failed') {
      this.logger.info(`dial to ${deviceId} via ${url} failed: ${cause.error}; retrying in ${effectiveDelay}ms (attempt ${attempts + 1})`);
    } else {
      this.logger.info(`peer ${deviceId} session closed; reconnecting in ${effectiveDelay}ms (attempt ${attempts + 1})`);
    }
    const timer = setTimeout(() => {
      this.reconnectTimers.delete(deviceId);
      this.connectTo(url, {
        onRejected: (error) =>
          this.scheduleReconnect(deviceId, {
            kind: 'dial-failed',
            error: error instanceof Error ? error.message : String(error),
          }),
      });
    }, effectiveDelay);
    this.reconnectTimers.set(deviceId, timer);
  }

  /** 手动强制重连:立即尝试连接,不走指数退避;失败后回退到正常重连调度。 */
  forceReconnect(deviceId: string): void {
    if (this.isPeerConnected(deviceId)) return;
    const url = this.outboundPeerUrls.get(deviceId);
    if (!url) return;
    const timer = this.reconnectTimers.get(deviceId);
    if (timer) {
      clearTimeout(timer);
      this.reconnectTimers.delete(deviceId);
    }
    this.reconnectAttempts.delete(deviceId);
    this.logger.info(`manually reconnecting to peer ${deviceId}`);
    this.connectTo(url, {
      onRejected: (error) =>
        this.scheduleReconnect(deviceId, {
          kind: 'dial-failed',
          error: error instanceof Error ? error.message : String(error),
        }),
    });
  }

  /** 本机记录的某对端可达地址(手动填写或反向发现学习)。 */
  getLearnedUrl(deviceId: string): string | undefined {
    return this.outboundPeerUrls.get(deviceId);
  }

  /**
   * 设备卡「编辑」改地址后同步运行期状态:换掉 outbound 地址映射,
   * 离线时立即按新地址拨号(在线会话保持不动,下次恢复/重连会用新地址)。
   * 本机经反向发现写入 peers 的记录一并换掉,避免遗忘设备时删错旧条目。
   */
  updatePeerAddress(deviceId: string, url: string): void {
    this.outboundPeerUrls.set(deviceId, url);
    if (this.writtenPeerUrls.has(deviceId)) this.writtenPeerUrls.set(deviceId, url);
    if (this.isPeerConnected(deviceId)) return;
    const timer = this.reconnectTimers.get(deviceId);
    if (timer) {
      clearTimeout(timer);
      this.reconnectTimers.delete(deviceId);
    }
    this.reconnectAttempts.delete(deviceId);
    this.connectTo(url, {
      onRejected: (error) =>
        this.scheduleReconnect(deviceId, {
          kind: 'dial-failed',
          error: error instanceof Error ? error.message : String(error),
        }),
    });
  }

  /** 忘记某对端的地址并断开其所有会话;返回关闭的会话数。 */
  forgetAndCloseSessions(deviceId: string): number {
    this.outboundPeerUrls.delete(deviceId);
    this.peerInfo.delete(deviceId); // 忘记对端时一并清除其版本 / 主机名 / 平台缓存
    // 本机为这台设备写进 peers 的那条地址一并摘掉(用户手填的不动):否则遗忘之后
    // 学习地址还留在配置里,重启又会去拨一个已经不存在的对端。
    const written = this.writtenPeerUrls.get(deviceId);
    if (written) {
      removePeer(this.configPath, written);
      this.writtenPeerUrls.delete(deviceId);
    }
    // 断开与该设备的所有会话连接(遍历 activeSessions 而非只取 peerSessions 里的
    // 当前一条)。close 回调会拆掉目录 peer;当前会话的 close 会清书签并尝试排定
    // 重连,但此时 outboundPeerUrls 已清空,scheduleReconnect 直接返回,不会重连。
    const sessions = this.activeSessions.filter((s) => s.remoteDeviceId === deviceId);
    for (const s of sessions) s.socket.close();
    return sessions.length;
  }

  /** 在一个存活会话上为指定目录补建 transport/peer,并发送该目录的索引。 */
  private attachFolderToSession(session: ActiveSession, folder: FolderState): void {
    // 限速取目录级配置,未配置落到全局 maxSendKbps 兜底(设置页可调)
    const kbps = folder.config.maxBandwidthKbps ?? this.maxSendKbps;
    const rateLimiter = kbps ? new RateLimiter(kbps) : undefined;
    // 数据面编码按**对端能力**现读(kx 协商来的 caps,挂在会话上):宣告 CAP_BINARY1 的
    // 对端走二进制信封(块与索引不再套两层 base64,1 MB 块 ≈1 MB 上线),旧版对端保持
    // 逐字节不变的文本 JSON。同目录挂多条连接时各自的谓词只认自己那条会话。
    const rawTransport = makePeerTransport(session.socket, session.key, folder.id, rateLimiter, {
      canSendBinary: () => session.peerCaps?.includes(CAP_BINARY1) === true,
      // 大索引分片(ADR-0027):对端宣告才分。旧版对端会把每一片当成完整索引
      // 反复规划,所以这项能力必须两端都宣告,不能单方面开。
      canChunkIndex: () => session.peerCaps?.includes(CAP_INDEX_CHUNK1) === true,
    });
    // 端到端加密(不可信对端):把 transport 包成密文视图壳 —— 本目录×该对端的**所有**索引
    // 宣告出口(挂接全量 / 扫描增量 / 中转转发)统一经它换路径换哈希;SyncPeer 拿同一份
    // 密钥,负责忽略盲区回推与「读明文→现场加密→密文供块」(见 e2e.ts)。
    const e2eKey = e2eKeyForPeer(folder.config, session.remoteDeviceId);
    const transport = e2eKey ? wrapTransportBlind(rawTransport, e2eKey, folder.path) : rawTransport;
    folder.transports.push(transport);
    folder.transportDevice.set(transport, session.remoteDeviceId);
    session.transports.push({ folder, transport });
    const peer = createSyncPeer({
      transport,
      localIndex: folder.localIndex,
      executor: folder.executor,
      readLocalBlock: (path, blockIndex) => {
        // 与写入侧同一守卫:拒绝经符号链接/../ 越过共享目录的读取。
        // 读取必须是「按偏移只读一块」:这里是对端拉块的最热路径,整读文件再切片
        // 会让每个 1MB 块请求都付出整个文件的 IO(大文件同步时事件循环被饿死,
        // 控制面网页假死),见 readBlockAt 的注释。
        return readBlockAt(resolveSharePath(folder.path, path), blockIndex);
      },
      // CDC 口径的本地读块(预填/供块共用,见 peer.ts):按 (偏移, 块长) 只读那一块
      readLocalChunk: (path, offset, length) =>
        readChunkAt(resolveSharePath(folder.path, path), offset, length),
      deviceId: this.identity.deviceId,
      remoteDeviceId: session.remoteDeviceId,
      // 块请求服务侧路径校验(经符号链接逃逸的路径不响应)
      root: folder.path,
      // 忽略规则取**函数而非快照**:scanOnce 每轮重读并整体回写 folder.ignoreLines,
      // 快照一份的话「刚写进 .gitignore 的路径」要等重连才被入向闸门挡住(见 ADR 0012)
      readIgnoreLines: () => folder.ignoreLines,
      // 对端推来 .git 之类硬忽略内容时留痕:这是保护在生效,不是错误,所以只记 info。
      // 触发通常意味着对端版本旧(内置忽略早于本次改动)或对端把忽略规则负向覆盖了
      onHardIgnoredDropped: (paths, remoteDeviceId) =>
        this.logger.info(
          `folder ${folder.id}: dropped ${paths.length} hard-ignored entr${paths.length === 1 ? 'y' : 'ies'} from ${remoteDeviceId || 'peer'} (e.g. ${paths[0]})`,
        ),
      // 远端推送的变更(新增/修改/删除/冲突)落盘为同步记录(此处补全 folderId)
      onEvent: (ev) => {
        recordSyncEvent(this.configPath, { ...ev, folderId: folder.id });
        // 冲突无人值守也要能出得去:收件箱在界面上,但 NAS 场景没人盯界面
        if (ev.action === 'conflict') {
          this.emitWebhook({
            kind: 'conflict',
            ts: Date.now(),
            folderId: folder.id,
            folder: folder.path,
            path: ev.path,
            ...(ev.deviceId ? { deviceId: ev.deviceId } : {}),
          });
        }
        // 远端变更落地即改变了索引统计,立即刷新(这是「对端在同步」最直观的反馈)
        this.notifyStatus();
      },
      // 网络字节喂进全局流量账本(累计 + 采样环,供流量面板)。纯内存计数,不触发推送
      // (速率刷新已随 notifyStatus/进度轮询带走,这里再加推是每块一次的风暴)。
      onTraffic: (sent, received) => {
        if (sent > 0) this.traffic.add('send', sent);
        if (received > 0) this.traffic.add('receive', received);
      },
      // 接收模式:本机只收不推(对端索引规划时跳过 send / 本地墓碑外推,
      // 冲突以对端版本覆盖本地)
      receiveOnly: folder.config.receiveOnly ?? false,
      // 冲突自动策略:取函数是刻意的 —— 设置弹窗改完即生效,无需重连目录通道
      getConflictPolicy: () => folder.config.conflictPolicy ?? 'keep-both',
      // 按需同步:同样取函数(弹窗改完下一轮索引即到占位)。e2e 通道优先 ——
      // 盲区端本来就不收明文条目,对它的 peer 不存在「接收落地」,无需占位逻辑。
      // 选择性同步:整目录开关之外,路径命中 onDemandDirs 前缀的子树同样按占位接收。
      getOnDemand: (p) =>
        (folder.config.onDemand === true || isUnderDirPrefix(p, folder.config.onDemandDirs)) && e2eKey === undefined,
      // 单文件暂停:命中路径在本连接上双向冻结(send/receive/conflict/delete
      // 全部跳过)。取函数 = 文件管理器点「暂停」后下一轮索引交换即生效,无需重连
      isPausedPath: (p) => folder.config.pausedFiles?.includes(p) === true,
      // 磁盘空间守卫:本轮入向体积预估不足则整轮拦下接收(目录卡挂错误横幅),
      // 空间恢复由扫描心跳复检触发,重放各 peer 积压(见 checkFolderDiskSpace)
      checkDiskSpace: (needed) => this.checkFolderDiskSpace(folder, needed),
      // 端到端加密视图(不可信对端):同一份密钥,peer 内忽略盲区回推 + 密文供块
      e2eKey,
      // 接收认领台账:本目录全部 SyncPeer 共用一份,挡住双向连接重复落地(见 FolderState)
      receiveLedger: folder.receiveLedger,
      // drift 哨兵的节流状态:同一目录的全部 SyncPeer 共用一份(见 FolderState.driftState),
      // 否则同一次检出按连接各报一遍、且轮次每次重连归零使抽样永远验同一个槽。
      driftState: folder.driftState,
      // drift 哨兵(抽样审计):每轮抽几条路径验「索引 vs 对端宣告 vs 盘上字节」,只落日志。
      onDriftAudit: (report) => this.reportDrift(folder.id, report),
      // 中转(ADR-0014):收到并落地远程条目后,转发给同目录其它 transport(排除来源端本身)。
      // 仅增量接收触发(peer.ts 内 gate),full 交换已收敛整网,不中转。
      onLanded: (entries) => {
        // 先原样执行中转,绝不被遥测记录影响(记录失败也必须照常中转)
        relayToSiblings(folder.transports, transport, entries, folder.transportDevice);
        // 遥测:把「本机作为枢纽,把 from 的变更中转给同目录其它设备」记录下来供拓扑视图展示。
        // 完全旁路、独立 try/catch,任何异常都不允许冒泡到中转路径。
        try {
          const from = session.remoteDeviceId;
          const at = Date.now();
          for (const t of folder.transports) {
            if (t === transport) continue;
            const to = folder.transportDevice.get(t);
            if (to) this.recordRelay(folder.id, from, to, at);
          }
        } catch {
          // 遥测失败不影响同步:仅记日志,不抛
          this.logger.warn(`relay telemetry recording failed for folder ${folder.id}`);
        }
      },
      // 块请求长期无响应而放弃一条待接收(对端索引声明有、内容却供不出 —— 典型是
      // 对端编辑器 tmp 中间文件进索引后随即被改名)。放弃即进度归零,必须 notifyStatus
      // 把「接收中消失」推给 UI,否则用户对着一条永不消停的传输卡;WARN 留痕便于回溯。
      onStallDrop: (path, missingBlocks) => {
        this.logger.warn(
          `folder ${folder.id}: gave up receiving ${path} from ${session.remoteDeviceId} after block retries exhausted (${missingBlocks} block(s) never arrived); waiting for peer's next index update`,
        );
        this.notifyStatus();
      },
      // 初始索引交换的观测点(见 peer.beginInitialIndexExchange):指纹一致时全量
      // 互换被省掉,这正是本条优化的收益点,info 留痕;等不到回应退回全量(旧对端 /
      // attach 竞态)与旧行为等价,也留痕便于日后区分「真省了」和「没走到」。
      // 初始索引交换的观测点(见 peer.beginInitialIndexExchange):指纹一致时全量
      // 互换被省掉,这正是本条优化的收益点,info 留痕;等不到回应退回全量(旧对端 /
      // attach 竞态)与旧行为等价,也留痕便于日后区分「真省了」和「没走到」。
      // fallback-suppressed 由抑制闸自己留痕,这里不再重复;request-served 附带
      // 指纹,入账台账供后续窗口内的兜底抑制。
      onInitialIndexOutcome: (outcome, fingerprint) => {
        if (outcome === 'skipped') {
          this.logger.info(
            `initial index exchange skipped (fingerprint match): folder ${folder.id} peer ${session.remoteDeviceId}`,
          );
        } else if (outcome === 'fallback') {
          this.logger.info(
            `index fingerprint unanswered (old peer or attach race); sending full index: folder ${folder.id} peer ${session.remoteDeviceId}`,
          );
        } else if (outcome === 'request-served' && fingerprint) {
          this.fullIndexSent.set(`${folder.id}:${session.remoteDeviceId}`, {
            at: Date.now(),
            fingerprint,
          });
        }
      },
      // 兜底全量的抑制闸(见 gateFullIndexResend):链路抖动 + 旧版对端时,
      // 每次重连都把全目录的全量重发一遍 —— 同指纹的重复字节不出第二遍。
      initialFallbackGate: (fingerprint) =>
        this.gateFullIndexResend(folder.id, session.remoteDeviceId, fingerprint),
    });
    session.peers.set(folder.id, peer);
    folder.peers.set(session.remoteDeviceId, peer);
    // 会话建立时的初始索引交换挪进 peer(先发指纹,对端比对一致即跳过全量):
    // 链路抖动场景下每次重建都无条件互发数百 KB 全量索引,是移动端流量尖峰与
    // 编解码耗电的主因(实测 7 目录约 1.4MB/次 × 每天数十次)。不一致时对端回
    // index-request,本机照旧发全量;旧对端不认识指纹消息则由 2s 兜底发全量
    // —— 三条路都与旧的「无条件发全量」收敛等价。
    peer.beginInitialIndexExchange();
  }

  /**
   * 兜底全量重发的抑制闸(见 SyncPeerDeps.initialFallbackGate):同一 (目录,
   * 对端) 在窗口内已发过「指纹相同」的全量时返回 false 拦下重发 —— 对端手里
   * 的快照已是当前索引,重发的是一模一样的字节。台账锚在实际发出时刻:窗口内
   * 连续抑制不挪锚,窗口一过自然放行。指纹变化说明本机有新变更,立即放行。
   */
  private gateFullIndexResend(folderId: string, deviceId: string, fingerprint: string): boolean {
    const key = `${folderId}:${deviceId}`;
    const prev = this.fullIndexSent.get(key);
    const now = Date.now();
    if (prev && now - prev.at < FULL_INDEX_SUPPRESS_MS && prev.fingerprint === fingerprint) {
      this.logger.info(
        `suppress duplicate full index resend: folder ${folderId} peer ${deviceId} (sent ` +
          `${Math.round((now - prev.at) / 1000)}s ago, fingerprint unchanged)`,
      );
      return false;
    }
    this.fullIndexSent.set(key, { at: now, fingerprint });
    return true;
  }

  /** 从一个存活会话上摘除指定目录的 peer/transport(设备被移出目录的 devices 时)。 */
  private detachFolderFromSession(session: ActiveSession, folder: FolderState): void {
    const removed = session.transports.filter((t) => t.folder.id === folder.id).map((t) => t.transport);
    session.transports = session.transports.filter((t) => t.folder.id !== folder.id);
    for (const t of removed) {
      const i = folder.transports.indexOf(t);
      if (i !== -1) folder.transports.splice(i, 1);
      // 同步清理 transport → 设备 id 映射,避免悬挂引用
      folder.transportDevice.delete(t);
    }
    folder.peers.delete(session.remoteDeviceId);
    // 摘除即终局:撤掉初始交换兜底定时器(别向已死 socket 发),再交还该 peer 在
    // 台账里的全部接收认领,否则死仓会让同设备的另一条连接跳过这一版本,直到
    // 保鲜期过(见 peer.ts tryClaim)
    session.peers.get(folder.id)?.dispose();
    session.peers.get(folder.id)?.releaseClaims();
    session.peers.delete(folder.id);
  }

  /**
   * 会话目录对账:让「会话上挂了哪些目录的同步通道」与配置严格一致——
   *   - devices 包含对端但会话缺失该目录 → 补挂(attach 会互发索引,补挂即开始同步);
   *   - devices 不再包含对端但会话仍挂着 → 摘除(否则会继续向已无权接收的设备推变更)。
   * 幂等:双向都有 has 守卫,可随时对任意会话重复调用。
   * 调用时机:邀请确认回执(promoteSession)、配置热重载(reloadConfig)、会话建立。
   */
  private reconcileSessionFolders(session: ActiveSession): void {
    for (const folder of this.folderStates) {
      // 暂停的目录视为「不参与同步」:摘除数据通道(入站变更随之被忽略),
      // 恢复后这里会自动重挂并发送全量索引(attachFolderToSession)。
      const allowed =
        (folder.config.devices ?? []).includes(session.remoteDeviceId) && !this.folderPausedNow(folder);
      if (allowed && !session.peers.has(folder.id)) {
        this.attachFolderToSession(session, folder);
      } else if (!allowed && session.peers.has(folder.id)) {
        this.detachFolderFromSession(session, folder);
      }
    }
  }

  /** 向已连接对端推送一条 control 控制面消息;对端离线(无存活会话)则忽略。 */
  sendControlTo(deviceId: string, message: ControlMessage): boolean {
    const session = this.peerSessions.get(deviceId);
    if (!session) return false;
    try {
      // 每条控制消息都携带本机版本 / 主机名:即便一次性 hello 在双连接 / 重连抖动中
      // 丢失,只要任意一条控制消息(pairing / invitation / folder-sync-list 等)到达,
      // 对端即可学到本机版本,设备卡不再偶发「版本未知」。
      sendControlMessage(session.socket, session.key, this.withSelfInfo(message));
      return true;
    } catch (error) {
      this.logger.warn(`failed to send control to ${deviceId}: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  /**
   * 直发的可用性分类。与 directTransport 同一套判据,但把「为什么发不了」分开:
   * 离线 = 可以排队等它上线;不支持 = 立刻报错,别让用户的东西在队列里躺 24 小时;
   * blocked = 对端已不在互信列表(移除了设备/目录),发出去也不该被接收。
   */
  directAvailability(deviceId: string): 'ready' | 'offline' | 'unsupported' | 'blocked' {
    if (!this.direct) return 'unsupported';
    const session = this.peerSessions.get(deviceId);
    if (!session || !this.sessionAlive(session)) return 'offline';
    const caps = session.peerCaps ?? [];
    if (!caps.includes(CAP_DIRECT1) || !caps.includes(CAP_BINARY1)) return 'unsupported';
    const config = loadConfig(this.configPath);
    if (!isPeerAllowed(deviceId, config.sharedFolders, config.knownDevices)) return 'blocked';
    return 'ready';
  }

  /**
   * 构造一台设备的直发通道,不可用时返回 undefined。三道门:服务已启用、
   * 对端在 kx 里宣告 direct1 + binary1、本机与该设备已建立互信(在 knownDevices 或某目录 devices 中)。
   *
   * 最后一道常被忽略:未配对设备也能连上来发邀请,若不给这道门,它就能绕过共享关系
   * 直接往收件箱塞文件。其它功能走的是「目录 devices」闸门,直发不绑定目录,
   * 所以用 isPeerAllowed 的同一口径兜住。
   */
  directTransport(deviceId: string): DirectTransport | undefined {
    if (this.directAvailability(deviceId) !== 'ready') return undefined;
    const session = this.peerSessions.get(deviceId);
    if (!session) return undefined;
    return {
      control: (to, message) => this.sendControlTo(to, message as ControlMessage),
      chunk: (to, id, seq, data) => {
        const target = this.peerSessions.get(to);
        if (!target || !this.sessionAlive(target)) return false;
        try {
          sendBinaryFrame(target.socket, target.key, 'direct-file-chunk', { id, seq }, data);
          return true;
        } catch (error) {
          this.logger.warn(`failed to send direct chunk to ${to}: ${error instanceof Error ? error.message : String(error)}`);
          return false;
        }
      },
    };
  }

  /** 入站直发消息的总闸:与 directTransport 同一套判据(互信 + 对端能力 + 服务启用)。 */
  private canReceiveDirect(deviceId: string): boolean {
    if (!this.direct) return false;
    const config = loadConfig(this.configPath);
    if (!isPeerAllowed(deviceId, config.sharedFolders, config.knownDevices)) return false;
    return this.peerSessions.get(deviceId)?.peerCaps?.includes(CAP_DIRECT1) === true;
  }

  /**
   * 给一条出站控制消息注入本机运行版本、主机名、平台与后端形态
   * (供对端设备卡展示来源 / 计算可否升级 / 画系统与后端图标)。
   *
   * runtime 直接写死 'node':这是编译期事实(本实现就是 Node 后端),
   * 与 /api/status 里的 runtime 同源,不存在「某种 Node 运行时不报」的合法场景。
   */
  private withSelfInfo(message: ControlMessage): ControlMessage {
    return { ...message, version: runtimeVersion(), hostname: osHostname(), platform: process.platform, runtime: 'node' };
  }

  /**
   * 发送一条出站邀请(folder-invitation / pairing-request)并记入重发台账。
   * 首发自标:真发出去才 track(离线失败时由调用点决定补发时机——新会话建立
   * 本来就会重播);台账在 offer-receipt 到达前每 5s 重发、至多 5 次。
   */
  private sendOffer(targetDeviceId: string, message: TrackedOffer): boolean {
    const ok = this.sendControlTo(targetDeviceId, message);
    // 台账键从 offerId 推导(内嵌目标设备 id,与 targetDeviceId 恒等),重发时按它寻址
    if (ok) this.offerLedger.track(message);
    return ok;
  }

  /** 收到对端 control 消息:把配对 / 目录共享邀请落成待确认项;确认回执触发会话对账。 */
  private onControl(message: ControlMessage, hopDeviceId: string): void {
    // 直发消息不绑定目录,单独走 direct 服务;身份取这一跳的会话对端,不取消息体署名。
    if (message.kind.startsWith('direct-')) {
      if (this.canReceiveDirect(hopDeviceId)) {
        const tx = this.directTransport(hopDeviceId);
        if (tx) this.direct!.handleControl(message as DirectControlMessage, hopDeviceId, tx);
      }
      return;
    }
    // 邀请来源的网络信息(主机名 + 入站源 IP),供 UI 在配对 / 共享邀请卡上展示来源。
    // 旧版本对端未发 hello → remoteHostname 为 undefined;非入站(本机主动出站连接)
    // 收到的邀请则 socket 取不到对端源 IP → fromIp 为 undefined。两者缺省都不展示。
    const srcSession = this.peerSessions.get(message.fromDeviceId);
    const fromHostname = this.peerInfo.get(message.fromDeviceId)?.hostname;
    const fromIp = srcSession?.socket ? learnPeerIp(srcSession.socket) : undefined;
    const srcMeta = { fromIp, fromHostname };
    switch (message.kind) {
      case 'pairing-request':
        receiveOffer(this.configPath, {
          id: message.offerId,
          kind: 'pairing',
          fromDeviceId: message.fromDeviceId,
          ...srcMeta,
        });
        // 投递回执(无论新建/去重/互信跳过,处理到即回):发送方台账据此销账
        this.sendControlTo(message.fromDeviceId, {
          kind: 'offer-receipt',
          offerId: message.offerId,
          fromDeviceId: this.identity.deviceId,
        });
        this.logger.info(`pairing request received from ${message.fromDeviceId}${fromHostname ? ` (host ${fromHostname})` : ''}`);
        break;
      case 'folder-invitation': {
        const offer = receiveOffer(this.configPath, {
          id: message.offerId,
          kind: 'folder',
          fromDeviceId: message.fromDeviceId,
          folderId: message.folderId,
          folderName: message.folderName,
          ...srcMeta,
        });
        this.sendControlTo(message.fromDeviceId, {
          kind: 'offer-receipt',
          offerId: message.offerId,
          fromDeviceId: this.identity.deviceId,
        });
        // 新落成一个待确认项后立即向对方反推目录清单(带 pendingFolderIds),
        // 让对方设备标签马上从「已停止共享」切到「待对方确认」,不等下次会话事件
        if (offer) this.pushFolderSyncList(message.fromDeviceId);
        this.logger.info(`folder invitation received from ${message.fromDeviceId}: ${message.folderId}`);
        break;
      }
      case 'offer-receipt':
        // 投递层回执:邀请已到达并被处理,停止重发(与用户是否决策无关)
        if (this.offerLedger.confirm(message.offerId)) {
          this.logger.debug(`offer receipt from ${message.fromDeviceId}: ${message.offerId}`);
        }
        break;
      case 'pairing-ack':
        // 用户已表态 = 必然已送达,顺带销账(ack 可能晚于/代替 receipt 到达,如旧版本对端)
        this.offerLedger.confirm(message.offerId);
        this.logger.info(`pairing ${message.accepted ? 'accepted' : 'declined'} by ${message.fromDeviceId}`);
        break;
      case 'folder-invitation-ack':
        this.offerLedger.confirm(message.offerId);
        this.logger.info(`folder invitation ${message.accepted ? 'accepted' : 'declined'} by ${message.fromDeviceId}`);
        // 对端确认接受:立即对账本机会话,把 devices 含对端的目录补挂上去(互发索引,
        // 内容开始流动)。此前这里只打日志,导致「邀请发出后 A 侧会话一直没有该目录的
        // 同步通道」,B 建好了目录却收不到内容,直到重连才恢复。
        if (message.accepted) this.promoteSession(message.fromDeviceId);
        break;
      case 'self-binary-request': {
        // 对端请求本机安装包(它版本更低、想从本机升级)。会话已经握手签名校验,
        // 对端身份真实;dev 态无安装包(或打包失败),回 data:undefined。
        // 打包走系统 tar 有 IO 耗时,异步化避免阻塞控制消息循环。
        void (async () => {
          const tgz = await packSelfTgz();
          this.logger.info(`self-binary request from ${message.fromDeviceId}: ${tgz ? `serving ${tgz.length} bytes` : 'unavailable (dev runtime or pack failed)'}`);
          this.sendControlTo(message.fromDeviceId, {
            kind: 'self-binary-response',
            requestId: message.requestId,
            fromDeviceId: this.identity.deviceId,
            version: runtimeVersion(),
            // 内容指纹:接收方落地前重算比对(传输完整性由 GCM 保证,这层绑定
            // 「消息内容」与「发送方实际打包的内容」,挡序列化/重组类错位)
            sha256: tgz ? sha256Hex(tgz) : '',
            data: tgz?.toString('base64'),
          });
        })();
        break;
      }
      case 'folder-index-request':
        // 对端要做内容对比:回一份只读快照(不重扫、不改状态)
        this.serveIndexSnapshot(message.fromDeviceId, message.folderId, message.requestId);
        break;
      case 'folder-index-snapshot':
        // 我们发出的对比请求的回片
        this.onSnapshotChunk(message);
        break;
      case 'file-content-request':
        // 对端在做文件内容对比:回一份该文件的内容(只读)
        this.servePeerFile(message.fromDeviceId, message.folderId, message.path, message.requestId);
        break;
      case 'file-content-response':
        // 我们发出的文件内容请求的回包
        this.onPeerFileResponse(message);
        break;
      case 'file-content-write':
        // 对端要求本机按给定内容落盘并采纳给定版本(对比页的「推到对端」)
        void this.applyPeerFileWrite(message);
        break;
      case 'file-content-write-result':
        this.onPeerFileWriteResult(message);
        break;
      case 'git-commit-notify': {
        // 投递回执即刻回给**这一跳**的对端:中继出去的通知 fromDeviceId 仍是最初那台
        // 提交设备(两跳之外,本机对它没有会话),按 fromDeviceId 寻址会把回执发错地方。
        // 与 offer-receipt 同一口径:处理到即回,与随后有没有真的落成一笔提交无关。
        this.sendControlTo(hopDeviceId, {
          kind: 'git-commit-ack',
          fromDeviceId: this.identity.deviceId,
          folderId: message.folderId,
          commitHash: message.commitHash,
        });
        // 对端检测到新提交,通知本机也执行自动提交
        this.onGitCommitNotify(message, hopDeviceId);
        break;
      }
      case 'git-commit-ack':
        // 投递层回执:通知已到达并被处理,台账销账(出站广播与中继两处都按它匹配)
        this.onGitCommitAck(message);
        break;
    }
    // 控制面消息多会改动待确认项/共享关系(设备卡与邀请卡的内容),统一通知一次。
    // 未产生实际变化时推送端会自行比对丢弃,故不必在这里逐分支判断。
    this.notifyStatus();
  }

  /**
   * 从对端拉取其安装包(tgz)并自更新:发送请求 → 等回传(30s 超时)→
   * 指纹校验 → runSelfUpdate(temp 校验 + updater 接管换入 + 拉起新 daemon)。
   * 本进程在 API 路由响应完 HTTP 后优雅关闭,换入由独立 updater 进程完成。
   */
  async upgradeFromPeer(deviceId: string): Promise<{ version: string }> {
    const session = this.peerSessions.get(deviceId);
    if (!session || !this.sessionAlive(session)) throw new Error('设备离线,无法升级');
    const targetVersion = this.peerInfo.get(deviceId)?.version;
    if (!targetVersion) throw new Error('对方版本未知(对端 syncx 版本过旧),无法升级');
    if (targetVersion === 'dev') throw new Error('对方为 dev 运行态,没有可拉取的产物');
    if (!isBundledRuntime()) throw new Error('本机为 dev 运行态,不支持自更新');
    const mine = runtimeVersion();
    // 与 canUpgrade 同口径剥预发布后缀(见 upgrade.ts stripPrerelease):时间戳
    // 本地构建与同基数正式版互不为「新版」,拉取资格只由基数演进驱动
    if (
      compareVersions(stripPrerelease(mine), stripPrerelease(targetVersion)) >= 0
    )
      throw new Error(`本机 ${mine} 不低于对方 ${targetVersion},无需升级`);

    const requestId = randomBytes(8).toString('hex');
    const resp = await new Promise<Extract<ControlMessage, { kind: 'self-binary-response' }>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingBinary.delete(requestId);
        reject(new Error('对方响应超时(30s)'));
      }, 30_000);
      this.pendingBinary.set(requestId, (r) => {
        clearTimeout(timer);
        resolve(r);
      });
      if (!this.sendControlTo(deviceId, { kind: 'self-binary-request', requestId, fromDeviceId: this.identity.deviceId })) {
        clearTimeout(timer);
        this.pendingBinary.delete(requestId);
        reject(new Error('发送升级请求失败(设备可能刚离线)'));
      }
    });
    if (!resp.data) throw new Error(`对方 ${resp.version} 未能提供安装包(dev 运行态或打包失败)`);
    const tgz = Buffer.from(resp.data, 'base64');
    // 指纹校验:重算 sha256 必须与发送方宣告一致,不一致说明内容错位,拒绝升级
    const actual = sha256Hex(tgz);
    if (actual !== resp.sha256) {
      throw new Error(`安装包指纹校验失败(期望 ${resp.sha256.slice(0, 12)}…,实际 ${actual.slice(0, 12)}…),已放弃升级`);
    }
    // temp 校验 + 派发 updater:本进程响应完 HTTP 优雅关闭后,由 updater
    // 完成等退出 → 整目录换入 → 拉起新 daemon(失败自动回滚旧包)
    await runSelfUpdate(tgz, resp.version);
    this.logger.info(`self-update staged: ${mine} → ${resp.version} (from ${deviceId}), shutting down for swap`);
    return { version: resp.version };
  }

  /* ---------- 内容对比(诊断用,全程只读;见 docs/adr/0013) ---------- */

  /**
   * 向对端索取它某个共享目录的索引快照。失败一律抛错(离线 / 超时 / 旧版本不认这条
   * 消息),不拿会话建立时那份内存镜像糊弄 —— 那份只在 attach 时刻准确,对端之后改
   * 忽略规则或只发增量都会让它悄悄过期,而「给出过期结论」比「不给结论」更糟。
   */
  async fetchPeerSnapshot(deviceId: string, folderId: string): Promise<PeerSnapshot> {
    const session = this.peerSessions.get(deviceId);
    if (!session || !this.sessionAlive(session)) throw new Error('设备离线,无法对比');
    const requestId = randomBytes(8).toString('hex');
    return new Promise<PeerSnapshot>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingSnapshots.delete(requestId);
        reject(new Error('对端响应超时(20s):可能是旧版本,或对端目录过大'));
      }, SNAPSHOT_TIMEOUT_MS);
      this.pendingSnapshots.set(requestId, {
        folderId,
        total: 0,
        chunks: new Map(),
        resolve,
        reject,
        timer,
      });
      const sent = this.sendControlTo(deviceId, {
        kind: 'folder-index-request',
        requestId,
        fromDeviceId: this.identity.deviceId,
        folderId,
      });
      if (!sent) {
        clearTimeout(timer);
        this.pendingSnapshots.delete(requestId);
        reject(new Error('发送对比请求失败(设备可能刚离线)'));
      }
    });
  }

  /**
   * 客户端的对比请求打到对端时由对端执行:回传本机该目录的本地索引快照。
   * **只读** —— 取的是内存里那份索引,不重新扫描、不改版本向量、不落盘。
   */
  private serveIndexSnapshot(deviceId: string, folderId: string, requestId: string): void {
    // 与「未授权对端不附加目录 peer」同一道闸门:目录没有把对方列进 devices 就
    // 一条索引都不给,否则这条诊断通道会变成绕过共享关系的索引读取入口。
    const folder = this.folderStates.find(
      (f) => f.id === folderId && (f.config.devices ?? []).includes(deviceId),
    );
    if (!folder) {
      this.sendControlTo(deviceId, {
        kind: 'folder-index-snapshot',
        requestId,
        fromDeviceId: this.identity.deviceId,
        folderId,
        seq: 0,
        total: 1,
        error: '该目录未共享给请求方',
      });
      this.logger.info(`index snapshot denied: folder ${folderId} is not shared with ${deviceId}`);
      return;
    }
    // 端到端加密目录对不可信对端**不回索引快照**:那是明文路径/哈希清单,
    // 与「盲区只收密文」的承诺直接矛盾(诊断通道不得成为泄漏入口)。
    if (e2eKeyForPeer(folder.config, deviceId)) {
      this.sendControlTo(deviceId, {
        kind: 'folder-index-snapshot',
        requestId,
        fromDeviceId: this.identity.deviceId,
        folderId,
        seq: 0,
        total: 1,
        error: '该目录已启用端到端加密,不可信设备不提供索引快照',
      });
      this.logger.info(`index snapshot denied (e2e untrusted): folder ${folderId} → ${deviceId}`);
      return;
    }
    const entries = [...folder.localIndex.values()].map(toSnapshotEntry);
    const total = Math.max(1, Math.ceil(entries.length / SNAPSHOT_CHUNK_ENTRIES));
    const progress = this.folderProgress(folder);
    for (let seq = 0; seq < total; seq++) {
      const chunk = entries.slice(seq * SNAPSHOT_CHUNK_ENTRIES, (seq + 1) * SNAPSHOT_CHUNK_ENTRIES);
      this.sendControlTo(deviceId, {
        kind: 'folder-index-snapshot',
        requestId,
        fromDeviceId: this.identity.deviceId,
        folderId,
        seq,
        total,
        entries: encodeSnapshot(chunk).toString('base64'),
        // 忽略规则与该目录此刻的进度每片都带:体量远小于条目本身,换来「不必假设首片必达」
        ignoreLines: folder.ignoreLines,
        // 只有真的有传输在跑才带上(全 0 的进度不带,免得对端凭空多一句「此刻在传输」提示)
        ...(progress && isTransferring(progress) ? { progress } : {}),
      });
    }
    this.logger.info(
      `index snapshot served to ${deviceId} for ${folderId}: ${entries.length} entries in ${total} chunk(s)`,
    );
  }

  /** 收到一片快照:累积,集齐 total 片才放行等待方。 */
  private onSnapshotChunk(message: Extract<ControlMessage, { kind: 'folder-index-snapshot' }>): void {
    const pending = this.pendingSnapshots.get(message.requestId);
    if (!pending) return; // 超时之后迟到的片:直接丢弃
    if (message.error) {
      clearTimeout(pending.timer);
      this.pendingSnapshots.delete(message.requestId);
      pending.reject(new Error(message.error));
      return;
    }
    // 畸形/异常声明一律忽略(靠超时兜底),不因一条坏消息中断或撑爆内存
    const sane =
      Number.isInteger(message.seq) &&
      Number.isInteger(message.total) &&
      message.total >= 1 &&
      message.total <= MAX_SNAPSHOT_CHUNKS &&
      message.seq >= 0 &&
      message.seq < message.total;
    if (!sane) return;
    if (pending.total === 0) pending.total = message.total;
    if (pending.total !== message.total) return; // 片间声明不一致
    if (message.ignoreLines) pending.ignoreLines = message.ignoreLines;
    if (message.progress) pending.progress = message.progress;
    if (message.entries) {
      pending.chunks.set(message.seq, decodeSnapshot(Buffer.from(message.entries, 'base64')));
    }
    if (pending.chunks.size < pending.total) return;
    clearTimeout(pending.timer);
    this.pendingSnapshots.delete(message.requestId);
    const entries: SnapshotEntry[] = [];
    for (let seq = 0; seq < pending.total; seq++) {
      entries.push(...(pending.chunks.get(seq) ?? []));
    }
    pending.resolve({
      entries,
      ...(pending.ignoreLines ? { ignoreLines: pending.ignoreLines } : {}),
      ...(pending.progress ? { progress: pending.progress } : {}),
      at: Date.now(),
    });
  }

  /**
   * 对比本机某共享目录与指定对端的同一目录 id:取对端快照 → 分类差异 → 盘上复核。
   * 全程只读,不改变任何一端的状态(诊断工具不该扰动被观察的系统)。
   */
  async diffFolder(folderId: string, deviceId: string): Promise<FolderDiffResult> {
    const folder = this.folderStates.find((f) => f.id === folderId);
    if (!folder) throw new Error('共享目录不存在(可能刚被移除)');
    if (!(folder.config.devices ?? []).includes(deviceId)) {
      throw new Error('该目录未与这台设备共享,无法对比');
    }
    const snapshot = await this.fetchPeerSnapshot(deviceId, folderId);
    const diff = buildFolderDiff({
      local: folder.localIndex,
      remote: snapshot.entries,
      localRules: parseIgnoreRules(folder.ignoreLines),
      ...(snapshot.ignoreLines ? { remoteRules: parseIgnoreRules(snapshot.ignoreLines) } : {}),
    });
    checkDiffAgainstDisk(folder.path, diff.items);
    // 设备身份(版本 / 主机名 / 可达地址)直接取 describeDevice,与设备卡同源 ——
    // 两处显示的是同一份数据,不会出现「设备卡说在某地址、对比报告说在另一处」的困扰
    const link = this.describeDevice(deviceId);
    const localProgress = this.folderProgress(folder);
    const remoteProgress = snapshot.progress;
    return {
      folderId,
      folderPath: folder.path,
      deviceId,
      ...(link.version ? { deviceVersion: link.version } : {}),
      ...(link.hostname ? { deviceHostname: link.hostname } : {}),
      ...(link.url ? { deviceUrl: link.url } : {}),
      localHostname: osHostname(),
      localAddresses: getLanAddresses().map((a) => a.address),
      remoteAt: snapshot.at,
      diff,
      // 全为 0 的进度不带:那不是「此刻在传输」,带了会让报告凭空多一句
      // 「本机此刻在传输(发送 0 · 接收 0 · 待处理 0)」,把真正的提示淹掉
      ...(localProgress && isTransferring(localProgress) ? { localProgress } : {}),
      ...(remoteProgress && isTransferring(remoteProgress) ? { remoteProgress } : {}),
    };
  }

  /** 某目录此刻的传输进度(对该目录所有对端求和);全为 0 且无在传文件时返回 undefined。 */
  private folderProgress(folder: FolderState): PeerSnapshot['progress'] {
    const sum = { pending: 0, sending: 0, receiving: 0 };
    const files: TransferFile[] = [];
    for (const peer of folder.peers.values()) {
      const p = peer.getSyncProgress();
      sum.pending += p.pending;
      sum.sending += p.sending;
      sum.receiving += p.receiving;
      if (p.files) files.push(...p.files);
    }
    if (sum.pending > 0 || sum.sending > 0 || sum.receiving > 0 || files.length > 0) {
      return { ...sum, ...(files.length ? { files } : {}) };
    }
    return undefined;
  }

  /* ---------- 双栏对比:单文件读写(ADR-0013 只读原则的唯一例外) ---------- */

  /** 从对端读取它某个共享目录里单个文件的内容。离线 / 未共享 / 不存在 / 过大一律抛错。 */
  async fetchPeerFile(deviceId: string, folderId: string, path: string): Promise<PeerFileResult> {
    const session = this.peerSessions.get(deviceId);
    if (!session || !this.sessionAlive(session)) throw new Error('设备离线,无法读取对端文件');
    const requestId = randomBytes(8).toString('hex');
    return new Promise<PeerFileResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingPeerFiles.delete(requestId);
        reject(new Error('对端响应超时(20s)'));
      }, FILE_REQUEST_TIMEOUT_MS);
      this.pendingPeerFiles.set(requestId, { resolve, reject, timer });
      const sent = this.sendControlTo(deviceId, {
        kind: 'file-content-request',
        requestId,
        fromDeviceId: this.identity.deviceId,
        folderId,
        path,
      });
      if (!sent) {
        clearTimeout(timer);
        this.pendingPeerFiles.delete(requestId);
        reject(new Error('发送文件请求失败(设备可能刚离线)'));
      }
    });
  }

  /** 让对端按给定内容落盘并采纳给定版本。 */
  async writePeerFile(
    deviceId: string,
    folderId: string,
    path: string,
    data: Buffer,
    version: VersionVector,
  ): Promise<void> {
    const session = this.peerSessions.get(deviceId);
    if (!session || !this.sessionAlive(session)) throw new Error('设备离线,无法写入对端文件');
    const requestId = randomBytes(8).toString('hex');
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingPeerWrites.delete(requestId);
        reject(new Error('对端响应超时(20s):文件可能并未写入'));
      }, FILE_REQUEST_TIMEOUT_MS);
      this.pendingPeerWrites.set(requestId, { resolve, reject, timer });
      const sent = this.sendControlTo(deviceId, {
        kind: 'file-content-write',
        requestId,
        fromDeviceId: this.identity.deviceId,
        folderId,
        path,
        data: data.toString('base64'),
        entryVersion: [...version.entries()],
      });
      if (!sent) {
        clearTimeout(timer);
        this.pendingPeerWrites.delete(requestId);
        reject(new Error('发送写入请求失败(设备可能刚离线)'));
      }
    });
  }

  /**
   * 对端索取文件内容时由本机执行:回一份只读内容。
   *
   * 与索引快照共用同一道共享关系闸门 —— 目录没把对方列进 devices 就一个字节都不给,
   * 否则这条诊断通道会变成绕过共享关系的任意文件读取入口。
   */
  private servePeerFile(deviceId: string, folderId: string, path: string, requestId: string): void {
    const reply = (extra: { data?: string; size?: number; entryVersion?: Array<[string, number]>; error?: string }): void => {
      this.sendControlTo(deviceId, {
        kind: 'file-content-response',
        requestId,
        fromDeviceId: this.identity.deviceId,
        folderId,
        path,
        ...extra,
      });
    };
    const folder = this.folderStates.find(
      (f) => f.id === folderId && (f.config.devices ?? []).includes(deviceId),
    );
    if (!folder) {
      reply({ error: '该目录未共享给请求方' });
      return;
    }
    // 同上:e2e 目录不对不可信对端回明文内容
    if (e2eKeyForPeer(folder.config, deviceId)) {
      reply({ error: '该目录已启用端到端加密,不可信设备不提供文件内容' });
      return;
    }
    // 只认索引里登记在册的活条目:索引之外的文件(被忽略规则排除、或刚被删除)
    // 不该经这条通道被读走 —— 它反映的是「参与同步的内容」,不是磁盘全貌
    const entry = folder.localIndex.get(path);
    if (!entry || entry.deleted) {
      reply({ error: '该文件不存在(或已删除)' });
      return;
    }
    try {
      // resolveSharePath 同时挡掉硬忽略路径与符号链接越界
      const abs = resolveSharePath(folder.path, path);
      const st = statSync(abs);
      if (!st.isFile()) {
        reply({ error: '该路径不是文件' });
        return;
      }
      if (st.size > compareContentLimit(path)) {
        const limit = Math.round(compareContentLimit(path) / 1024);
        reply({
          error: `文件过大(${Math.round(st.size / 1024)}KB,上限 ${limit}KB),不支持内容对比`,
        });
        return;
      }
      const data = readFileSync(abs);
      reply({ data: data.toString('base64'), size: data.length, entryVersion: [...entry.version.entries()] });
    } catch (e) {
      reply({ error: e instanceof Error ? e.message : '读取失败' });
    }
  }

  private onPeerFileResponse(message: Extract<ControlMessage, { kind: 'file-content-response' }>): void {
    const pending = this.pendingPeerFiles.get(message.requestId);
    if (!pending) return; // 超时之后迟到的响应:直接丢弃
    clearTimeout(pending.timer);
    this.pendingPeerFiles.delete(message.requestId);
    if (message.error || message.data === undefined) {
      pending.reject(new Error(message.error ?? '对端未提供文件内容'));
      return;
    }
    pending.resolve({
      data: Buffer.from(message.data, 'base64'),
      size: message.size ?? message.data.length,
      ...(message.entryVersion ? { version: message.entryVersion } : {}),
    });
  }

  private onPeerFileWriteResult(message: Extract<ControlMessage, { kind: 'file-content-write-result' }>): void {
    const pending = this.pendingPeerWrites.get(message.requestId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingPeerWrites.delete(message.requestId);
    if (message.ok) pending.resolve();
    else pending.reject(new Error(message.error ?? '对端写入失败'));
  }

  /**
   * 对端要求本机按给定内容落盘(对比页的「推到对端」):校验共享关系与路径,
   * 写盘后**采纳对端给定的版本**而不是自增本机计数器 —— 自增会把这次写入判成
   * 「本机新编辑」再推回对端,一次点击变成两轮无意义传输。
   */
  private async applyPeerFileWrite(message: Extract<ControlMessage, { kind: 'file-content-write' }>): Promise<void> {
    const { fromDeviceId, folderId, path, requestId } = message;
    const fail = (error: string): void => {
      this.sendControlTo(fromDeviceId, {
        kind: 'file-content-write-result',
        requestId,
        fromDeviceId: this.identity.deviceId,
        folderId,
        path,
        ok: false,
        error,
      });
    };
    const folder = this.folderStates.find(
      (f) => f.id === folderId && (f.config.devices ?? []).includes(fromDeviceId),
    );
    if (!folder) {
      fail('该目录未共享给请求方');
      return;
    }
    try {
      const data = Buffer.from(message.data, 'base64');
      if (data.length > FILE_COMPARE_MAX_BYTES) {
        fail('内容超过体积上限');
        return;
      }
      this.writeLocalFile(folder, path, data, new Map(message.entryVersion));
      this.sendControlTo(fromDeviceId, {
        kind: 'file-content-write-result',
        requestId,
        fromDeviceId: this.identity.deviceId,
        folderId,
        path,
        ok: true,
      });
      this.logger.info(`compare sync: wrote ${folderId}/${path} (${data.length}B) requested by ${fromDeviceId}`);
      this.notifyStatus();
    } catch (e) {
      fail(e instanceof Error ? e.message : '写入失败');
    }
  }

  /**
   * 原子写文件并以**给定版本**登记索引(写临时文件 + rename,与执行器同一套落地方式)。
   * 版本由调用方给:这是「按指定内容对齐」,不是本机新编辑。
   */
  private writeLocalFile(folder: FolderState, path: string, data: Buffer, version: VersionVector): IndexEntry {
    const abs = resolveSharePath(folder.path, path);
    mkdirSync(dirname(abs), { recursive: true });
    // 临时名带时间戳,不复用 `<abs>.syncx-tmp`:那个名字现在是**断点续传的在途文件**
    // (见 partial-store.ts),一次强制写入把它截断就等于删掉别人正在收的内容,随后
    // rename 还会把它的落地目标搬走 —— 那边的接收只会剩一个「找不到 tmp」的错。
    // 后缀保持 .syncx-tmp:扫描器照旧跳过它,崩溃残留也归进同一条 TTL 回收。
    const tmp = `${abs}.${Date.now().toString(36)}.syncx-tmp`;
    writeFileSync(tmp, data);
    renameSync(tmp, abs);
    const { hashes: cdh, lengths: clens } = chunkHashes(data);
    const entry: IndexEntry = {
      path,
      version,
      size: data.length,
      deleted: false,
      blocks: splitIntoBlocks(data).map(hashBlock),
      mtime: statSync(abs).mtimeMs,
      ...(cdh.length > 0 ? { cdh, clens } : {}),
    };
    folder.index.saveEntry(entry);
    folder.localIndex.set(path, entry);
    return entry;
  }

  /** 双栏对比:差异分类之外再给出两侧条目清单(见 FolderCompareResult)。全程只读。 */
  async compareFolder(folderId: string, deviceId: string): Promise<FolderCompareResult> {
    const folder = this.folderStates.find((f) => f.id === folderId);
    if (!folder) throw new Error('共享目录不存在(可能刚被移除)');
    if (!(folder.config.devices ?? []).includes(deviceId)) {
      throw new Error('该目录未与这台设备共享,无法对比');
    }
    const snapshot = await this.fetchPeerSnapshot(deviceId, folderId);
    const diff = buildFolderDiff({
      local: folder.localIndex,
      remote: snapshot.entries,
      localRules: parseIgnoreRules(folder.ignoreLines),
      ...(snapshot.ignoreLines ? { remoteRules: parseIgnoreRules(snapshot.ignoreLines) } : {}),
    });
    checkDiffAgainstDisk(folder.path, diff.items);
    const link = this.describeDevice(deviceId);
    const localProgress = this.folderProgress(folder);
    const remoteProgress = snapshot.progress;
    return {
      folderId,
      folderPath: folder.path,
      deviceId,
      ...(link.version ? { deviceVersion: link.version } : {}),
      ...(link.hostname ? { deviceHostname: link.hostname } : {}),
      ...(link.url ? { deviceUrl: link.url } : {}),
      localHostname: osHostname(),
      localAddresses: getLanAddresses().map((a) => a.address),
      remoteAt: snapshot.at,
      diff,
      local: [...folder.localIndex.values()].map(toSnapshotEntry),
      remote: snapshot.entries,
      ...(localProgress && isTransferring(localProgress) ? { localProgress } : {}),
      ...(remoteProgress && isTransferring(remoteProgress) ? { remoteProgress } : {}),
    };
  }

  /**
   * 字节 → 一侧的内容状态(本机读取与对端回传共用同一条判据,避免两侧对「能不能预览」
   * 各有一套说法)。图片给预览、文本给内容,**两者可以同时成立**:`.svg` 既是图片又是
   * 可读文本,前端在两种视图间切换;raster 图片只给 image(同时 binary=true,那是事实)。
   *
   * 文本只在文本上限内附上:一张 5 MiB 的图不该顺带跑一次 UTF-8 往返校验、再让浏览器
   * 拿它去逐行差异。空文件不给 image —— `data:` 空串只会渲染成一个坏图标。
   */
  private describeBytes(
    path: string,
    bytes: Buffer,
  ): { text?: string; binary?: boolean; image?: { mime: string; data: string } } {
    const out: { text?: string; binary?: boolean; image?: { mime: string; data: string } } = {};
    const mime = imageMimeOf(path);
    if (mime && bytes.length > 0) out.image = { mime, data: bytes.toString('base64') };
    const text = bytes.length <= TEXT_COMPARE_MAX_BYTES ? decodeText(bytes) : undefined;
    if (text === undefined) out.binary = true;
    else out.text = text;
    return out;
  }

  /**
   * 读本机某文件在对比弹窗里的一侧状态(缺失 / 二进制 / 过大都如实标记)。
   *
   * `allowHardIgnored` 只为冲突副本而开:副本命名本身就是硬忽略对象(见 ignore.ts 的
   * CONFLICT_COPY_RE),不透传这道口子时 `resolveSharePath` 直接抛错,而下面的 catch
   * 会把它压成「文件不存在」—— 冲突「查看对比」因此永远说「副本没有这个文件」,连带把
   * 弹窗里两个整文件动作锁死(2026-10-08)。原文件侧继续走默认闸门:那条路传的都是参与
   * 同步的普通路径,真被闸门挡住说明调用方错了,不该由读盘函数替它兜着。
   */
  private readLocalFileForCompare(
    folder: FolderState,
    path: string,
    opts?: { allowHardIgnored?: boolean },
  ): FileSideState {
    const v = folder.localIndex.get(path);
    const version = v ? [...v.version.entries()] : undefined;
    const withVersion = (state: FileSideState): FileSideState =>
      version ? { ...state, version } : state;
    try {
      const abs = resolveSharePath(folder.path, path, opts);
      const st = statSync(abs);
      if (!st.isFile()) return withVersion({ exists: false });
      if (st.size > compareContentLimit(path)) {
        return withVersion({ exists: true, size: st.size, tooLarge: true });
      }
      return withVersion({
        exists: true,
        size: st.size,
        ...this.describeBytes(path, readFileSync(abs)),
      });
    } catch (e) {
      // 「没有这个文件」与「有,但读不到」是两回事,糊成一种就会把人支去修一个不存在
      // 的问题 —— 与 matchIgnoreRule 特意「能说出是哪一行挡住了」同一个理由。真缺失
      // (ENOENT / 路径中的目录段不是目录)留空 error,闸门拒绝 / 越界 / IO 错误一律
      // 把原因带上,由弹窗如实说。
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return withVersion({ exists: false });
      return withVersion({ exists: false, error: e instanceof Error ? e.message : String(e) });
    }
  }

  /** 本机文件字节;不存在 / 越界 / 非文件 / 超过(按类型的)上限时返回 undefined。 */
  private tryReadLocalBytes(folder: FolderState, path: string): Buffer | undefined {
    try {
      const abs = resolveSharePath(folder.path, path);
      const st = statSync(abs);
      if (!st.isFile() || st.size > compareContentLimit(path)) return undefined;
      return readFileSync(abs);
    } catch {
      return undefined;
    }
  }

  /**
   * 冲突收件箱「查看对比」的数据源:本机侧的两个文件(原文件 vs 冲突副本)。
   * 形状与 readFilePair 完全一致(local=原文件当前内容即对端版,remote=被让位的本机旧版),
   * 前端复用同一个对比弹窗;deviceId 从副本命名反解,标出冲突来源。
   *
   * 只有副本那一侧需要 `allowHardIgnored` —— 副本命名是硬忽略对象,而这一条链路正是
   * 硬忽略闸门自己豁免的「冲突处理链路」(见 resolveSharePath 的说明);原文件走默认闸门。
   */
  readConflictPair(folderId: string, copyPath: string): FileCompareResult {
    const folder = this.folderStates.find((f) => f.id === folderId);
    if (!folder) throw new Error('共享目录不存在(可能刚被移除)');
    const cut = copyPath.lastIndexOf('/') + 1;
    const parsed = parseConflictCopy(copyPath.slice(cut));
    if (!parsed) throw new Error('不是冲突副本命名');
    const originalRel = copyPath.slice(0, cut) + parsed.originalPath;
    return {
      folderId,
      folderPath: folder.path,
      deviceId: parsed.deviceId,
      path: originalRel,
      local: this.readLocalFileForCompare(folder, originalRel),
      remote: this.readLocalFileForCompare(folder, copyPath, { allowHardIgnored: true }),
    };
  }

  /** 同一个文件在本机与对端的两侧状态(内容对比弹窗的数据源)。只读。 */
  async readFilePair(folderId: string, deviceId: string, path: string): Promise<FileCompareResult> {
    const folder = this.folderStates.find((f) => f.id === folderId);
    if (!folder) throw new Error('共享目录不存在(可能刚被移除)');
    if (!(folder.config.devices ?? []).includes(deviceId)) {
      throw new Error('该目录未与这台设备共享,无法对比');
    }
    const local = this.readLocalFileForCompare(folder, path);
    let remote: FileSideState;
    try {
      const r = await this.fetchPeerFile(deviceId, folderId, path);
      remote = {
        exists: true,
        size: r.size,
        ...this.describeBytes(path, r.data),
        ...(r.version ? { version: r.version } : {}),
      };
    } catch (e) {
      // 对端离线 / 文件不存在 / 过大:都要如实交给弹窗,由它决定怎么提示
      remote = { exists: false, error: e instanceof Error ? e.message : '读取对端文件失败' };
    }
    return { folderId, folderPath: folder.path, deviceId, path, local, remote };
  }

  /**
   * 把一侧文件的内容同步到另一侧(对比页的「逐块应用 / 整文件覆盖」)。
   *
   * 唯一需要小心的是**版本怎么给**:
   *  - 写入后两侧内容完全一致 → 两侧都置为 merge(本地,对端):立刻收敛,不再互推;
   *  - 只应用了部分差异块(两侧仍不同) → 目标侧置为 merge 后再自增**目标设备**的
   *    计数器,即把它当作目标侧的一次真实编辑,由正常同步把它传播过去收敛。
   *
   * 第二种情况下绝不能把两侧版本设成相等 —— 那就是 ADR-0013 里最强的异常信号
   * 「版本相同但内容不同」:两端都以为一致,这份差异会永远沉下去。
   */
  async applyFileSync(opts: {
    folderId: string;
    deviceId: string;
    path: string;
    direction: 'pull' | 'push';
    /** 目标侧最终内容;省略表示「照抄来源侧整文件」。 */
    content?: string;
  }): Promise<void> {
    const { folderId, deviceId, path, direction, content } = opts;
    // 手动覆盖是**同步跑完整个文件**的(取对端 → 落盘),所以起止都在这个函数里,
    // 耗时真实可测 —— 与扫描出来的 local 事件不同,那些记录时字节还没开始动。
    const t0 = Date.now();
    const folder = this.folderStates.find((f) => f.id === folderId);
    if (!folder) throw new Error('共享目录不存在(可能刚被移除)');
    if (!(folder.config.devices ?? []).includes(deviceId)) {
      throw new Error('该目录未与这台设备共享,无法同步');
    }
    const localEntry = folder.localIndex.get(path);
    const localBytes = this.tryReadLocalBytes(folder, path);

    // 即便内容由前端给定,也要读一次对端:版本向量必须来自对端索引,不能用前端传的
    let remoteData: Buffer | undefined;
    let remoteVersion: VersionVector = createVersionVector();
    try {
      const r = await this.fetchPeerFile(deviceId, folderId, path);
      remoteData = r.data;
      remoteVersion = new Map(r.version ?? []);
    } catch (e) {
      if (direction === 'pull') {
        throw new Error(`读取对端文件失败:${e instanceof Error ? e.message : String(e)}`);
      }
    }
    const merged = mergeVersions(localEntry?.version ?? createVersionVector(), remoteVersion);

    if (direction === 'pull') {
      const target = content !== undefined ? Buffer.from(content, 'utf8') : remoteData;
      if (!target) throw new Error('对端文件内容不可用,无法拉取');
      const identical = !!remoteData && Buffer.compare(target, remoteData) === 0;
      const version = identical ? merged : incrementVersion(merged, this.identity.deviceId);
      this.writeLocalFile(folder, path, target, version);
      recordSyncEvent(this.configPath, {
        ts: Date.now(), path, action: 'update', direction: 'remote', deviceId, folderId,
        durationMs: Date.now() - t0,
      });
    } else {
      const target = content !== undefined ? Buffer.from(content, 'utf8') : localBytes;
      if (!target) throw new Error('本机文件不存在或过大,无法推送');
      const identical = !!localBytes && Buffer.compare(target, localBytes) === 0;
      const remoteTarget = identical ? merged : incrementVersion(merged, deviceId);
      await this.writePeerFile(deviceId, folderId, path, target, remoteTarget);
      // 本机内容没动,但版本要跟到 merge:否则本机仍以旧版本自居,下一轮会把
      // 同一份内容当作「本机较新」再推一次
      if (localEntry) {
        const updated: IndexEntry = { ...localEntry, version: merged };
        folder.index.saveEntry(updated);
        folder.localIndex.set(path, updated);
      }
      recordSyncEvent(this.configPath, {
        ts: Date.now(), path, action: 'update', direction: 'local', deviceId, folderId,
        durationMs: Date.now() - t0,
      });
    }
    this.notifyStatus();
  }

  /**
   * 连接建立后,把本机「共享意图」推送给对端:
   * - 每个把对端列入 devices 的共享目录 → 发目录共享邀请(对端去重,已 mutual 则跳过)
   * - 对端在 knownDevices → 发配对请求
   * 这样无论谁先上线,对方上线并互连后都会收到待确认项;离线期间累积的意图在重连时自动补发。
   */
  private pushSharesTo(session: ActiveSession): void {
    const current = loadConfig(this.configPath);
    for (const f of current.sharedFolders) {
      if ((f.devices ?? []).includes(session.remoteDeviceId)) {
        this.sendOffer(session.remoteDeviceId, {
          kind: 'folder-invitation',
          offerId: makeOfferId('folder', session.remoteDeviceId, folderIdFor(f)),
          fromDeviceId: this.identity.deviceId,
          folderId: folderIdFor(f),
          folderName: folderIdFor(f),
        });
      }
    }
    if (current.knownDevices.some((d) => d.id === session.remoteDeviceId)) {
      this.sendOffer(session.remoteDeviceId, {
        kind: 'pairing-request',
        offerId: makeOfferId('pair', session.remoteDeviceId),
        fromDeviceId: this.identity.deviceId,
      });
    }
  }

  /** 对端已在线时立即补发配对请求与既有目录邀请(addDevice 等信任动作后调用)。 */
  notifyPairingIntent(deviceId: string): void {
    if (!this.isPeerConnected(deviceId)) return;
    this.sendOffer(deviceId, {
      kind: 'pairing-request',
      offerId: makeOfferId('pair', deviceId),
      fromDeviceId: this.identity.deviceId,
    });
    const session = this.peerSessions.get(deviceId);
    if (session) this.pushSharesTo(session);
  }

  /**
   * 确认配对 / 目录共享后,本机已信任该对端:在其已有会话上补建目录 peer 并推送本机共享意图,
   * 使离线期间建立的「仅控制面」会话升级为可同步。无存活会话(对端尚未连)时静默跳过,
   * 连接建立时 startSyncSession 会按 allowed 自动附加目录。
   */
  promoteSession(remoteDeviceId: string): void {
    const session = this.peerSessions.get(remoteDeviceId);
    if (!session) return;
    this.reconcileSessionFolders(session);
    this.pushSharesTo(session);
    // 共享意图变化(如刚接受邀请新建目录)后,同步重推目录清单
    this.pushFolderSyncList(session.remoteDeviceId);
  }

  /** 在一个 socket 上建立同步会话:为每个共享目录建 peer,按 folder 路由;并推送本机共享意图。
   * takePendingFrames 仅客户端出站连接传入:握手帧与分发器挂载间隙里抢先到达的帧经此回放(见 wire.ts)。 */
  private startSyncSession(
    socket: WebSocket,
    remoteDeviceId: string,
    key: Buffer,
    url?: string,
    takePendingFrames?: () => Buffer[],
    peerCaps?: string[],
  ): void {
    // 同 deviceId 拒绝:两份安装共用了同一把 device.key(整目录拷贝配置是最常见成因),
    // 或本机在拨自己。这样的"对端"无法作为独立设备参与同步(索引永远与自身相等、配对与
    // 邀请自指),而留成控制面会话只会刷出「在线却不同步」的迷惑状态(实测某台机因此
    // 攒下 2354 条自己的 folder-sync-list 日志)。明确拒掉并说清原因,便于发现误拷贝的 key。
    if (remoteDeviceId === this.identity.deviceId) {
      this.logger.warn(
        `refusing connection from ${remoteDeviceId}: same device id as this install (two syncx instances sharing one device.key, or dialing ourselves); data plane blocked`,
      );
      // 在 registerPeer/挂 close 监听之前直接拆:不留书签、不排重连,自指连接不会滚成风暴
      socket.close();
      return;
    }
    this.registerPeer(remoteDeviceId, url);
    this.peerSockets.add(socket);
    // 心跳探活:初始视为存活,收到 pong 刷新为存活;心跳 tick 会先置 false 再 ping,
    // 若此后无 pong 则在下一轮被 terminate(见 startHeartbeat)。
    this.peerLiveness.set(socket, true);
    socket.on('pong', () => {
      this.peerLiveness.set(socket, true);
    });
    const session: ActiveSession = {
      socket,
      key,
      remoteDeviceId,
      peers: new Map<string, SyncPeer>(),
      transports: [],
      peerCaps,
    };
    this.activeSessions.push(session);
    // 版本握手:双方各发一次 hello,设备卡显示对端版本、主机名、操作系统与后端标识,
    // 并据此计算「可否从对方升级」
    sendControlMessage(socket, key, {
      kind: 'hello',
      fromDeviceId: this.identity.deviceId,
      version: runtimeVersion(),
      hostname: osHostname(),
      platform: process.platform,
      runtime: 'node',
    });
    // 书签策略:仅当当前书签缺失或其 socket 已死时才移交给新会话。
    // 健康的当前会话保持不动(重复连接照常注册为备份,handlers 可收消息);
    // 若此处覆盖了健康书签,而这条新连接随即被对端关闭,书签就会孤儿化。
    const current = this.peerSessions.get(remoteDeviceId);
    if (!current || !this.sessionAlive(current)) {
      this.peerSessions.set(remoteDeviceId, session);
    }
    // 仅对「已互相信任」(在 knownDevices 或某共享目录 devices 中)的对端附加目录 peer 并交换索引;
    // 未确认的对端此时仅建立控制面会话,用于接收配对 / 目录共享邀请并弹「待确认」,不泄漏文件索引。
    const allowed = isPeerAllowed(remoteDeviceId, loadConfig(this.configPath).sharedFolders, loadConfig(this.configPath).knownDevices);
    if (allowed) {
      this.reconcileSessionFolders(session);
      // 连接就绪后把本机当前的配对 / 目录共享意图推送给对端(对方会弹「待确认」)
      this.pushSharesTo(session);
    } else {
      // 设计:未授权对端不断连(否则对方收不到配对请求、弹不出「待确认」),
      // 但文件同步被上面 allowed 闸门挡住,不会泄漏任何目录内容。这里仅记录一条
      // 日志,便于排查「对方在线却不同步」而非「被拒」。
      this.logger.info(`peer ${remoteDeviceId} connected but not authorized for any shared folder; control-only session until trusted`);
    }
    // 无条件宣告目录清单(不再受 allowed 约束):
    // - 已授权:对端 UI 据此区分 同步中 / 已停止共享
    // - 未授权:syncFolderIdsFor 会过滤掉未指派给该对端的目录 → 列表为空,不泄漏任何目录信息;
    //   但对端若曾持有一张来自本机的目录邀请,空清单即「本机已撤销」的信号,可据此清理残留卡片
    //   (否则删掉唯一一个共享目录后,allowed 变 false,清单永远不发,对方的卡片不会消失)
    this.pushFolderSyncList(remoteDeviceId);
    attachPeerMessages(session.peers, socket, key, (message) => {
      // 已关闭:不再处理任何入站控制消息。close() 用 terminate() 硬断 socket,
      // 但已排入事件循环的消息仍会到达 —— 那时索引库已关、配置锁已释放,继续
      // 处理会去碰已关闭的资源(folder-sync-list 会触发 mutateConfig 重写配置,
      // 在测试里表现为对已删除目录重试 5s 后抛 config lock timeout)。
      if (this.closed) return;
      // 版本 / 主机名 / 平台随每条控制消息携带(hello 必然带,其余控制消息也在发送侧注入)。
      // 即便一次性 hello 在双连接 / 重连抖动中丢失,只要任意一条控制消息到达,
      // 对端版本即可被学到 —— 设备卡不再偶发「版本未知」。用消息里的 fromDeviceId
      // 而非会话 remoteDeviceId,确保严格按照对端身份缓存(与书签会话解耦)。
      // 直发消息的署名恒为空串(身份取 ws 一跳的 hopDeviceId,不信消息体),不能拿它
      // 当 peerInfo 的键 —— 否则缓存里冒出 `peerInfo.get('')`,日志还会打出「peer  runs …」。
      if (!message.kind.startsWith('direct-') && (message.version || message.hostname || message.platform || message.runtime)) {
        const prev = this.peerInfo.get(message.fromDeviceId);
        this.peerInfo.set(message.fromDeviceId, {
          version: message.version ?? prev?.version,
          hostname: message.hostname ?? prev?.hostname,
          platform: message.platform ?? prev?.platform,
          runtime: message.runtime ?? prev?.runtime,
        });
        // 仅当版本首次学到或发生变化时记录,避免每条控制消息都刷日志
        // (现在 pairing / invitation / folder-sync-list 都带版本)
        const versionChanged = !!message.version && message.version !== prev?.version;
        if (versionChanged) {
          this.logger.info(`peer ${message.fromDeviceId} runs syncx ${message.version}${message.hostname ? ` (host ${message.hostname})` : ''}`);
        }
        // 设备卡上的对端版本 / 主机名 / 系统图标 / 后端标识 / 可否升级都读这份缓存,任一字段
        // 首次学到都要立刻刷快照:否则 platform / runtime 迟到(version 未变)会让图标停在旧帧,
        // 用户看到的是一台永远显示字母头像、也不带后端标识的设备。
        if (versionChanged || (message.platform && !prev?.platform) || (message.runtime && !prev?.runtime)) {
          this.notifyStatus();
        }
      }
      if (message.kind === 'hello') return;
      if (message.kind === 'self-binary-response') {
        this.pendingBinary.get(message.requestId)?.(message);
        this.pendingBinary.delete(message.requestId);
        return;
      }
      if (message.kind === 'folder-sync-list') {
        session.remoteFolders = new Set(message.folderIds);
        // 新字段可选:旧版本对端不发送 → 记为空集,UI 退回「已停止共享」旧判断
        session.remotePendingFolders = new Set(message.pendingFolderIds ?? []);
        // 对端宣告的 folderIds 即「它当前仍共享给本机的目录集合」:据此清理本机上
        // 来源为该对端、已被对方撤销的待确认目录邀请(对方删除共享后不再残留卡片)。
        const pruned = pruneRevokedOffers(this.configPath, remoteDeviceId, message.folderIds);
        if (pruned > 0) {
          this.logger.info(`pruned ${pruned} revoked folder invitation(s) from ${remoteDeviceId}`);
        }
        // 同秒重复宣告降噪:内容与上一条 info 相同且间隔 <1s → 降 debug;
        // 内容变了(目录集合或待确认集合变化)才回到 info。时刻锚点只在实际打
        // info 时更新,持续重播下大约每秒最多一条 info,不会永久静默。
        const syncListSig = `${message.folderIds.join(',')}|${(message.pendingFolderIds ?? []).join(',')}`;
        const prevSyncListSig = this.lastFolderSyncListSig.get(remoteDeviceId);
        const nowMs = Date.now();
        if (prevSyncListSig && prevSyncListSig.sig === syncListSig && nowMs - prevSyncListSig.atMs < 1000) {
          this.logger.debug(
            `folder sync list from ${remoteDeviceId}: ${message.folderIds.length} folder(s)(同秒重复宣告,降噪)`,
          );
        } else {
          this.logger.info(`folder sync list from ${remoteDeviceId}: ${message.folderIds.length} folder(s)`);
          this.lastFolderSyncListSig.set(remoteDeviceId, { sig: syncListSig, atMs: nowMs });
        }
        // 设备卡上的「已停止共享 / 待对方确认」判定完全依赖这份清单,且对方可能在
        // 本端重连后立刻重播 —— 立即通知,避免界面停留在过期的共享状态
        this.notifyStatus();
        return;
      }
      // hopDeviceId = 这条连接的实际对端(握手已验签):投递回执要回给它,而不是消息里
      // 署名的最初提交者(中继场景下那是两跳之外的设备,本机对它未必有会话)。
      this.onControl(message, remoteDeviceId);
    }, takePendingFrames, (frame) => {
      // 直发分片同样按会话身份归属,不读帧头里的署名;未知 id / 未确认的文件会被服务静默丢弃。
      if (this.closed || !this.canReceiveDirect(remoteDeviceId)) return;
      const tx = this.directTransport(remoteDeviceId);
      if (tx) this.direct!.handleChunk(frame, remoteDeviceId, tx);
    });
    // 新会话就绪:此前因掉线暂停的直发在这里续上;离线期间排队的内容也在这里补发。
    // 放在 attachPeerMessages 之后 —— 对端的 accept 要能从这条连接回来。
    const directTx = this.directTransport(remoteDeviceId);
    if (directTx) {
      this.direct?.onPeerOnline(remoteDeviceId, directTx);
    } else if (this.direct) {
      // 上来了但发不了(版本过旧 / 已不在互信列表):把排队项立刻判失败,
      // 别让用户的东西在队列里躺满 24 小时才收到一句「设备未上线」。
      const why = this.directAvailability(remoteDeviceId);
      if (why === 'unsupported') this.direct.failQueued(remoteDeviceId, '对方版本不支持直发(请升级到支持 direct1 的版本)');
      else if (why === 'blocked') this.direct.failQueued(remoteDeviceId, '对方已不在互信设备列表里,已取消排队发送');
    }
    // 会话建立即改变了在线状态与各目录的同步通道(进度会随之从 0 变成非 0)
    this.notifyStatus();
    socket.on('error', (error) => this.logger.debug(`socket error for peer ${remoteDeviceId}: ${error.message}`));
    socket.on('close', (code, reason) => {
      this.logger.debug(`socket closed for peer ${remoteDeviceId}, code=${code}, reason=${reason?.toString('utf8') ?? '(empty)'}`);
      // 直发在途传输:链路一断就转入暂停(保留半截字节),重连后由 direct 服务重新提议续传;
      // 10 分钟窗口内没有重连才放弃并清理(见 direct.ts 的 DIRECT_RESUME_TTL_MS)。
      this.direct?.onPeerOffline(remoteDeviceId);
      this.peerSockets.delete(socket);
      this.peerLiveness.delete(socket);
      this.peerOutboundBytes.delete(socket);
      const sessionIdx = this.activeSessions.indexOf(session);
      if (sessionIdx >= 0) this.activeSessions.splice(sessionIdx, 1);
      for (const { folder, transport } of session.transports) {
        const idx = folder.transports.indexOf(transport);
        if (idx >= 0) folder.transports.splice(idx, 1);
        // 会话已死:它持有的接收认领全部交还台账,让同设备另一条活连接(或重连后的
        // 新会话)能立即接手,而不是等保鲜期(见 peer.ts receiveLedger)
        session.peers.get(folder.id)?.dispose();
        session.peers.get(folder.id)?.releaseClaims();
        // 仅当 folder.peers 里登记的仍是本会话的 peer 时才删除:
        // 会话被新连接接管后,新会话可能已登记了自己的 peer,不能误删
        const myPeer = session.peers.get(folder.id);
        if (myPeer && folder.peers.get(remoteDeviceId) === myPeer) {
          folder.peers.delete(remoteDeviceId);
        }
      }
      // 书签会话断开:先把书签移交给该设备其余存活会话(备份连接,若有),
      // 没有才清书签并排定重连。被关掉的只是非书签备份会话时不做任何事。
      if (this.peerSessions.get(remoteDeviceId) === session) {
        const backup = this.activeSessions.find(
          (s) => s.remoteDeviceId === remoteDeviceId && this.sessionAlive(s),
        );
        if (backup) {
          this.peerSessions.set(remoteDeviceId, backup);
        } else {
          this.peerSessions.delete(remoteDeviceId);
          this.scheduleReconnect(remoteDeviceId, { kind: 'session-closed' });
        }
      }
      // 掉线会同时改变设备卡的在线标记与各目录的传输进度
      this.notifyStatus();
    });
  }

  /**
   * 入站连接入口(peer server 回调):授权恒通过;学习对端可达地址并持久化
   * (反向发现,重启后本机也能主动重连),然后建立同步会话。
   */
  onInboundPeer(
    socket: WebSocket,
    remoteDeviceId: string,
    key: Buffer,
    listenPort?: number,
    caps?: string[],
  ): void {
    this.logger.debug(`inbound peer connected: ${remoteDeviceId}`);
    if (!this.acceptPeer()) return;
    // 连接方在握手 kx 中广播了监听端口:结合源 IP 拼出反向地址并交给 startSyncSession
    // 记录到 outboundPeerUrls,使本机也能主动重连对端(只填一方地址即可双向重连)
    const learnedUrl = learnPeerUrl(socket, listenPort);
    // 用户在 knownDevices 里配的地址是唯一可信的可达地址:kx 宣告的只是对端**自己的**
    // 监听端口,NAT/端口转发后的对端宣告的是内部端口(2026-11-27 fedora 虚拟机实测:
    // 局域网只能经宿主 12222 转发到达,对端宣告的 22000 外面不通)。拿它覆盖配置地址
    // 会让重连拨向不可达端口,还会把这条不可达地址写进 config.peers。
    const configuredAddress =
      remoteDeviceId === this.identity.deviceId
        ? undefined
        : loadConfig(this.configPath).knownDevices.find((d) => d.id === remoteDeviceId)?.address;
    let sessionUrl = learnedUrl;
    if (configuredAddress) {
      sessionUrl = configuredAddress;
      if (learnedUrl && learnedUrl !== configuredAddress) {
        this.logger.info(
          `keep configured address ${configuredAddress} for ${remoteDeviceId}; ignored announced ${learnedUrl} (reverse discovery)`,
        );
      }
    } else if (learnedUrl && remoteDeviceId !== this.identity.deviceId) {
      // 自拨防护:对端报的可达地址其实就是本机自己的 peer 端口(同一台机同一实例 —— 例如
      // 上一版把自拨学到的地址写进了 peers,之后每次启动都自己连自己)。这种地址不写配置,
      // 免得 peers 里多一条永远自指的条目。同机**不同端口**的另一实例不受影响(见 isSelfPeerUrl)。
      if (isSelfPeerUrl(learnedUrl, localInterfaceAddresses(), this.peerPort)) {
        this.logger.debug(`skip persisting self-referential peer address ${learnedUrl}`);
      } else {
        // 换地址即替换:摘掉本机先前为这台设备写过的那条,再写新地址。
        // 只清「本机写过的」—— 用户手填的地址一律不动。
        // 落盘在前、日志在后:外部观察者(测试/运维)等到日志行时,config 必然
        // 已经写好 —— 两行之间若有窗口,CI 慢机上就会出现「日志说学到了,
        // 读配置却没有」的假阴性(2026-11-10 实测)。
        const written = this.writtenPeerUrls.get(remoteDeviceId);
        if (written && written !== learnedUrl) {
          removePeer(this.configPath, written);
          this.logger.info(`peer ${remoteDeviceId} address changed: dropped stale ${written}`);
        }
        try {
          addPeer(this.configPath, learnedUrl);
          this.writtenPeerUrls.set(remoteDeviceId, learnedUrl);
        } catch {
          // learnedUrl 必为 ws://,正常情况下不会抛
        }
        this.logger.info(`learned peer ${remoteDeviceId} reachable at ${learnedUrl} (reverse discovery)`);
      }
    }
    this.startSyncSession(socket, remoteDeviceId, key, sessionUrl, undefined, caps);
  }

  /* ==================== 目录清单宣告与状态查询 ==================== */

  /**
   * 本机当前与某对端同步的目录 id 列表(folderIdFor 口径,与 invitations 一致)。
   * 会话建立与共享关系变更时经 folder-sync-list 宣告给对端。
   */
  private syncFolderIdsFor(deviceId: string): string[] {
    return loadConfig(this.configPath)
      .sharedFolders.filter((f) => (f.devices ?? []).includes(deviceId))
      .map((f) => folderIdFor(f));
  }

  /** 本机仍待确认的、来自某对端的目录邀请 id 列表(pendingOffers 口径)。
   *  宣告给对端后,对方据此把设备标签显示为「待对方确认」而非「已停止共享」。 */
  private pendingFolderIdsFor(deviceId: string): string[] {
    return loadConfig(this.configPath)
      .pendingOffers.filter((o) => o.status === 'pending' && o.kind === 'folder' && o.fromDeviceId === deviceId)
      .map((o) => o.folderId)
      .filter((id): id is string => id !== undefined);
  }

  /** 向对端宣告本机当前与其同步的目录清单;对端离线则忽略(重连时会话建立时重发)。 */
  pushFolderSyncList(deviceId: string): void {
    this.sendControlTo(deviceId, {
      kind: 'folder-sync-list',
      fromDeviceId: this.identity.deviceId,
      folderIds: this.syncFolderIdsFor(deviceId),
      pendingFolderIds: this.pendingFolderIdsFor(deviceId),
    });
  }

  /**
   * 向指定对端推送目录共享邀请(控制面 folder-invitation)。
   * 仅对当前在线的对端推送;离线对端由 pushSharesTo 在重连时补推,
   * 接收侧按 (from, kind, folderId) 去重,幂等安全。
   */
  pushFolderInvitation(deviceId: string, folderId: string, folderName: string): void {
    if (!this.isPeerConnected(deviceId)) {
      this.logger.info(`folder invitation deferred: ${deviceId} offline (will push on reconnect)`);
      return;
    }
    const ok = this.sendOffer(deviceId, {
      kind: 'folder-invitation',
      offerId: makeOfferId('folder', deviceId, folderId),
      fromDeviceId: this.identity.deviceId,
      folderId,
      folderName,
    });
    if (!ok) this.logger.warn(`folder invitation to ${deviceId} could not be delivered (no live session)`);
  }

  /** 某对端的连接信息(在线/地址/对端宣告的目录清单/对端版本/对端主机名/对端平台),供 status 组装。 */
  describeDevice(deviceId: string): DeviceLinkInfo {
    const session = this.peerSessions.get(deviceId);
    return {
      online: this.isPeerConnected(deviceId),
      url: this.outboundPeerUrls.get(deviceId),
      remoteFolders: session?.remoteFolders ? [...session.remoteFolders] : undefined,
      remotePendingFolders: session?.remotePendingFolders ? [...session.remotePendingFolders] : [],
      version: this.peerInfo.get(deviceId)?.version,
      hostname: this.peerInfo.get(deviceId)?.hostname,
      platform: this.peerInfo.get(deviceId)?.platform,
      runtime: this.peerInfo.get(deviceId)?.runtime,
      caps: session?.peerCaps ? [...session.peerCaps] : undefined,
    };
  }

  /** 各目录进行中的同步进度(仅非零项),供 status 下发。 */
  getSyncProgress(): Array<{ folder: string } & ReturnType<SyncPeer['getSyncProgress']>> {
    const result: Array<{ folder: string } & ReturnType<SyncPeer['getSyncProgress']>> = [];
    // 本轮哪些目录仍有活跃传输(给 completed 事件的边沿检测用)
    const active = new Set<string>();
    for (const folder of this.folderStates) {
      for (const peer of folder.peers.values()) {
        const progress = peer.getSyncProgress();
        if (progress.pending > 0 || progress.sending > 0 || progress.receiving > 0) {
          active.add(folder.id);
          result.push({ folder: folder.id, ...progress });
        }
      }
    }
    // 「传输完成」= 上一轮还在传、这一轮全零的落沿。这个函数是状态快照的必经口
    // (推送兜底 tick 每几秒重算),完成检测寄生在这里就不用另立定时器;
    // 从未活跃过的目录不发事件(首次观察不是「完成」)。
    for (const folder of this.folderStates) {
      const was = this.folderWasTransferring.get(folder.id) === true;
      const now = active.has(folder.id);
      this.folderWasTransferring.set(folder.id, now);
      if (was && !now) {
        this.emitWebhook({ kind: 'completed', ts: Date.now(), folderId: folder.id, folder: folder.path });
      }
    }
    return result;
  }

  /** 记录一次中转活动(本机把 from 的目录变更中转给了同目录的 to);环形缓冲,溢出丢弃最旧。 */
  private recordRelay(folder: string, from: string, to: string, at: number): void {
    this.relayActivity.push({ folder, from, to, at });
    if (this.relayActivity.length > SyncSessionManager.RELAY_ACTIVITY_CAP) {
      this.relayActivity.splice(0, this.relayActivity.length - SyncSessionManager.RELAY_ACTIVITY_CAP);
    }
  }

  /** 返回最近的中转活动副本(拓扑视图用);空数组表示尚无中转。 */
  getRelayActivity(): RelayActivity[] {
    return this.relayActivity.slice();
  }

  /** 全部目录的索引统计(条目/墓碑数)。 */
  getIndexStats(): { entries: number; tombstones: number } {
    let entries = 0;
    let tombstones = 0;
    for (const folder of this.folderStates) {
      // 走 COUNT(*) 聚合而非 listEntries():后者要全表 SELECT 并逐行反序列化
      // version/blocks,而本方法被状态接口与每一帧推送调用(高频)。
      const counts = folder.index.countEntries();
      entries += counts.entries;
      tombstones += counts.tombstones;
    }
    return { entries, tombstones };
  }

  /**
   * 每目录的冲突副本残留数(目录卡「冲突 N」徽标)。
   * 冲突副本已列为硬忽略、不进索引,计数来自每轮扫描顺带盘点的 folder.conflictCount
   * (status 高频推送,不能在这里现扫磁盘)。键为 wire 目录 id,与前端 folderKey 对齐。
   */
  folderConflictCounts(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const folder of this.folderStates) {
      if (folder.conflictCount > 0) out[folder.id] = folder.conflictCount;
    }
    return out;
  }

  /** 传输统计累计 + 采样序列(buildStatus extras.traffic;重启清零)。 */
  getTrafficStats(): TrafficStats {
    return this.traffic.snapshot();
  }

  /**
   * 每目录工作区未提交变更数(目录卡「Git 改动 N」徽标)。
   * 计数来自每轮扫描顺带的盘点(folder.gitChangeCount,status 高频推送,
   * 不能在这里现跑 git)。键为 wire 目录 id,与前端 folderKey 对齐。
   */
  folderGitChangeCounts(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const folder of this.folderStates) {
      if (folder.gitChangeCount > 0) out[folder.id] = folder.gitChangeCount;
    }
    return out;
  }

  /**
   * 每目录尚未推送到上游的提交数(目录卡「未推送 N」徽标)。
   * 计数来自每轮扫描顺带的盘点(folder.gitUnpushedCount,status 高频推送,
   * 不能在这里现跑 git)。未设置上游的目录不入表(与计数 0 同款:徽标不出现)。
   * 键为 wire 目录 id,与前端 folderKey 对齐。
   */
  folderGitUnpushedCounts(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const folder of this.folderStates) {
      if (folder.gitUnpushedCount > 0) out[folder.id] = folder.gitUnpushedCount;
    }
    return out;
  }

  /**
   * 工作区未提交变更清单(「Git 改动」弹窗数据源):现查 git status,保证
   * 打开弹窗那一刻的清单是准的(徽标计数有最多一轮扫描的滞后)。
   * 返回 null = 目录不是 git 仓库。
   */
  async listGitChanges(folderId: string): Promise<{ entries: GitChangeEntry[]; truncated: boolean } | null> {
    const folder = this.folderStates.find((f) => f.id === folderId);
    if (!folder) throw new Error('共享目录不存在(可能刚被移除)');
    return getUncommittedChanges(folder.path);
  }

  /**
   * 「Git 自动提交失败」弹窗的数据源:挂起通知、重试进度、失败原因与残留锁现况。
   *
   * 锁是**现查**的(打开弹窗 / 每次操作后都要反映盘上事实),不使用错误文案里
   * 那一刻的路径快照;错误只认 kind = git-auto-commit,别的目录错误不混进来。
   */
  async getGitAutoCommitStatus(folderId: string): Promise<GitAutoCommitStatus> {
    const folder = this.folderStates.find((f) => f.id === folderId);
    if (!folder) throw new Error('共享目录不存在(可能刚被移除)');
    const pending = folder.pendingGitNotify;
    const err = this.folderErrorsState.get(folderId);
    return {
      pending: pending !== null,
      ...(pending
        ? { commitMessage: pending.msg.commitMessage.split('\n')[0] ?? '', changedFiles: pending.msg.changedFiles }
        : { changedFiles: [] }),
      attempts: folder.gitAutoCommitAttempts,
      maxAttempts: GIT_AUTO_COMMIT_MAX_ATTEMPTS,
      ...(folder.gitAutoCommitRetryAt !== undefined ? { retryAt: folder.gitAutoCommitRetryAt } : {}),
      givenUp:
        folder.gitAutoCommitAttempts >= GIT_AUTO_COMMIT_MAX_ATTEMPTS && folder.gitAutoCommitRetryAt === undefined,
      ...(err?.kind === 'git-auto-commit' ? { error: { message: err.message, ts: err.ts } } : {}),
      lock: await findGitIndexLock(folder.path),
    };
  }

  /**
   * 删除残留的 index.lock(用户确认「没有其它 git 进程在操作」后从弹窗触发)。
   * 只删 git 指认的那一个文件,不接收调用方路径;删完不清错误横幅 ——
   * 这一笔仍未提交,等手动提交成功或下一条通知结算后再自清。
   */
  async deleteGitIndexLock(folderId: string): Promise<GitIndexLockRemoveResult> {
    const folder = this.folderStates.find((f) => f.id === folderId);
    if (!folder) throw new Error('共享目录不存在(可能刚被移除)');
    const r = await removeGitIndexLock(folder.path);
    if (r.ok) {
      this.logger.info(`git index.lock ${r.removed === false ? 'already gone' : 'removed'}: ${folder.id} (${r.path})`);
    } else {
      this.logger.warn(`git index.lock removal failed: ${folder.id}: ${r.error}`);
    }
    this.notifyStatus();
    return r;
  }

  /**
   * 手动重试自动提交:清零计数与退避后立即跑一遍结算,返回提交结果。
   *
   * 仍走完整结算闸门(在途接收 / 索引交换 / 暂停),不因为「用户点的」就跳过 ——
   * 半套文件被定格正是这些闸门要防的事;被挡时如实回报「仍被延后」。
   */
  async retryGitAutoCommit(folderId: string): Promise<GitAutoCommitRetryResult> {
    const folder = this.folderStates.find((f) => f.id === folderId);
    if (!folder) throw new Error('共享目录不存在(可能刚被移除)');
    if (!folder.pendingGitNotify) return { ok: false, error: '没有待提交的通知', attempts: folder.gitAutoCommitAttempts };
    folder.gitAutoCommitAttempts = 0;
    folder.gitAutoCommitRetryAt = undefined;
    await this.flushPendingGitNotify();
    if (folder.pendingGitNotify) {
      const err = this.folderErrorsState.get(folderId);
      return {
        ok: false,
        error:
          err?.kind === 'git-auto-commit'
            ? err.message
            : '提交被延后:仍在等待在途内容收齐或对端索引交换',
        attempts: folder.gitAutoCommitAttempts,
      };
    }
    return {
      ok: true,
      ...(folder.lastCommitHash ? { hash: folder.lastCommitHash } : {}),
      attempts: folder.gitAutoCommitAttempts,
    };
  }

  /**
   * rev 读取结果(任意提交/HEAD)→ 对比弹窗单侧状态:缺失、读取失败、超限、
   * 正常(文本/二进制/图片),四态口径与 readLocalFileForCompare 对齐。
   */
  private sideFromRevRead(read: HeadReadResult, relPath: string): FileSideState {
    if (read.kind === 'absent') {
      return { exists: false };
    }
    if (read.kind === 'error') {
      // 读取失败(对象损坏 / 超时等):不能谎报缺失,带上原因。
      return { exists: false, error: read.error };
    }
    if (read.bytes.length > compareContentLimit(relPath)) {
      return { exists: true, size: read.bytes.length, tooLarge: true };
    }
    return { exists: true, size: read.bytes.length, ...this.describeBytes(relPath, read.bytes) };
  }

  /** 仓库相对路径的安全闸:拒绝绝对路径、目录穿越与盘符样式的输入。 */
  private assertSafeRelPath(relPath: string): void {
    if (
      relPath === '' ||
      relPath.startsWith('/') ||
      relPath.includes('\\') ||
      relPath.split('/').includes('..')
    ) {
      throw new Error('非法的文件路径');
    }
  }

  /**
   * 把 rev-list / rev-parse 的「找不到对象」类失败翻译成弹窗能懂的口径:
   * 哈希曾被列出但此刻查不到,几乎总是历史被重写(rebase/amend)或提交被回收。
   * 其余失败(对象损坏、超时)原样抛出,不冒充「提交不存在」。
   */
  private commitLookupError(e: unknown): Error {
    const msg = e instanceof Error ? e.message : String(e);
    if (/bad object|unknown revision|ambiguous argument|invalid object name/i.test(msg)) {
      return new Error('提交不存在(可能已被重写或回收)');
    }
    return e instanceof Error ? e : new Error(msg);
  }

  /**
   * 工作区某文件的「改动前 → 现在」两侧状态(双击文件看变更对比)。
   * head 侧来自 git show HEAD(新文件不在 HEAD → exists:false),worktree 侧
   * 复用对比弹窗的读盘口径(缺失/过大/二进制/图片都如实标记)。
   * 只读,不碰索引、不碰暂存区。
   */
  async readGitDiff(folderId: string, relPath: string): Promise<{ path: string; head: FileSideState; worktree: FileSideState }> {
    const folder = this.folderStates.find((f) => f.id === folderId);
    if (!folder) throw new Error('共享目录不存在(可能刚被移除)');
    // `git show` 不经 resolveSharePath,这里必须自己把好这道门。
    this.assertSafeRelPath(relPath);
    const headRead = await readFileAtHead(folder.path, relPath);
    return { path: relPath, head: this.sideFromRevRead(headRead, relPath), worktree: this.readLocalFileForCompare(folder, relPath) };
  }

  /**
   * 最近提交历史(「Git 提交历史」弹窗数据源)。返回 null = 目录不是 git 仓库。
   *
   * limit/skip 是「查看更多」的分页参数(默认第一页 20 条):由 git log 自己截取,
   * 不在这里读全量再切。范围校验交给调用方(路由),非法值转 400 而不是静默当全量。
   */
  async listGitLog(folderId: string, limit?: number, skip?: number): Promise<GitCommitEntry[] | null> {
    const folder = this.folderStates.find((f) => f.id === folderId);
    if (!folder) throw new Error('共享目录不存在(可能刚被移除)');
    return listRecentCommits(folder.path, limit, skip);
  }

  /**
   * 某笔提交动了哪些文件(提交展开的文件清单)。返回 null = 目录不是 git 仓库
   * (与 listGitLog 同款);哈希非法/不存在抛错,路由转 400。
   */
  async listGitCommitFiles(folderId: string, hash: string): Promise<GitCommitFileEntry[] | null> {
    const folder = this.folderStates.find((f) => f.id === folderId);
    if (!folder) throw new Error('共享目录不存在(可能刚被移除)');
    if (!isCommitHash(hash)) throw new Error('非法的提交哈希');
    if (!isGitRepo(folder.path)) return null;
    try {
      return await listCommitFiles(folder.path, hash);
    } catch (e) {
      throw this.commitLookupError(e);
    }
  }

  /**
   * 某笔提交里某文件的「上一版 → 该提交」两侧状态(提交展开双击文件看对比)。
   * 左侧 = 首父提交(「上一版」取主干侧;根提交没有父 → exists:false);右侧 = 该提交本身。
   * 新增文件:父里没有 → 左侧 exists:false;删除:提交里已不在 → 右侧 exists:false。
   * 改名文件传 origPath:父提交里是旧路径,直读新路径会谎报「上一版没有」。
   */
  async readGitCommitDiff(
    folderId: string,
    hash: string,
    relPath: string,
    origPath?: string,
  ): Promise<{ path: string; parent: FileSideState; commit: FileSideState }> {
    const folder = this.folderStates.find((f) => f.id === folderId);
    if (!folder) throw new Error('共享目录不存在(可能刚被移除)');
    if (!isCommitHash(hash)) throw new Error('非法的提交哈希');
    if (!isGitRepo(folder.path)) throw new Error('该目录不是 git 仓库');
    this.assertSafeRelPath(relPath);
    if (origPath !== undefined) this.assertSafeRelPath(origPath);

    let parents: string[];
    try {
      parents = await getCommitParents(folder.path, hash);
    } catch (e) {
      throw this.commitLookupError(e);
    }
    const parentRev = parents[0] ?? null;
    const leftPath = origPath ?? relPath;
    const parentRead =
      parentRev === null ? ({ kind: 'absent' } as const) : await readFileAt(folder.path, parentRev, leftPath);
    const commitRead = await readFileAt(folder.path, hash, relPath);
    return {
      path: relPath,
      parent: this.sideFromRevRead(parentRead, leftPath),
      commit: this.sideFromRevRead(commitRead, relPath),
    };
  }

  /**
   * 「推送弹窗」数据源:现查尚未推送到上游的提交(folderId 给了就只查那一个,否则全部目录)。
   *
   * 只列「此刻确实有未推送提交」的目录:非仓库 / 未设置上游 / 上游已同步(0 条)都不进
   * 列表 —— 与「未推送 N」徽标同一个口径,不进列表的目录本来也没有徽标可点。开弹窗即
   * 现跑 git(不清缓存、不 fetch):弹窗里的清单必须就是此刻盘上的事实。
   *
   * 现查的同时把扫描缓存的计数对齐到现查值(含归零):弹窗所列与徽标当场一致,不必等
   * 下一轮扫描(有差异才 notifyStatus —— 它是高频通道)。
   */
  async listUnpushedByFolder(folderId?: string): Promise<UnpushedFolderEntry[]> {
    let folders = this.folderStates;
    if (folderId !== undefined) {
      const folder = this.folderStates.find((f) => f.id === folderId);
      if (!folder) throw new Error('共享目录不存在(可能刚被移除)');
      folders = [folder];
    }
    const out: UnpushedFolderEntry[] = [];
    let cacheChanged = false;
    for (const folder of folders) {
      const total = await countUnpushedCommits(folder.path);
      const next = total ?? 0;
      if (folder.gitUnpushedCount !== next) {
        folder.gitUnpushedCount = next;
        cacheChanged = true;
      }
      if (total === null || total === 0) continue;
      // 列表读取失败(理论上与 count 同生共死,留个兜底)时仍列目录:total 准确、列表空
      const commits = (await listUnpushedCommits(folder.path)) ?? [];
      out.push({ folderId: folder.id, path: folder.path, total, commits, truncated: total > GIT_UNPUSHED_LIMIT });
    }
    if (cacheChanged) this.notifyStatus();
    return out;
  }

  /**
   * 推送单个目录:推当前分支到它配置的上游(异步、不带 -u、不 fetch,见 git-monitor.gitPush)。
   * 推完(无论成败)立即重算该目录的未推送计数并 notifyStatus:徽标当场与盘上事实对齐
   * (成功归零),不必等下一轮扫描。失败原样回报给路由(错误为 git 的 stderr 首行),
   * **不**记录到目录卡错误横幅 —— 那种横幅留给同步错误,推送失败属于用户手动操作的即时反馈。
   *
   * 重入闸:已有推送进行中时直接拒绝(见 gitPushRunning)。前端按目录顺序循环调用,
   * 每次调用单目录持闸;两个页面同时点推送时,后到者收到「已有推送正在进行」。
   */
  async pushGitFolder(folderId: string): Promise<GitPushResult> {
    if (this.gitPushRunning) throw new Error('已有推送正在进行,请稍候');
    if (this.gitRewriteRunning || this.gitRewriteStarting) throw new Error('已有提交信息剔除正在进行,请稍候');
    const folder = this.folderStates.find((f) => f.id === folderId);
    if (!folder) throw new Error('共享目录不存在(可能刚被移除)');
    if (!isGitRepo(folder.path)) throw new Error('该目录不是 git 仓库');
    this.gitPushRunning = true;
    try {
      const r = await gitPush(folder.path);
      if (r.ok) {
        this.logger.info(`git push ok: ${folder.id} (${folder.path})`);
      } else {
        this.logger.warn(`git push failed: ${folder.id} (${folder.path}): ${r.error}`);
      }
      folder.gitUnpushedCount = (await countUnpushedCommits(folder.path)) ?? 0;
      this.notifyStatus();
      return r;
    } finally {
      this.gitPushRunning = false;
    }
  }

  /**
   * 剔除某目录未推送提交信息里的 Co-Authored-By 行(「Git 推送」弹窗检测到尾注后的一键剔除)。
   *
   * 剔除 = 用 `git filter-branch --msg-filter` **重写未推送区间的提交消息**(见
   * git-monitor.rewriteCommitMessages):未推送提交尚未出现在上游,可安全重写 ——
   * 代价是哈希全变,响应里只有计数,前端刷新后以弹窗新列表为准。剔除规则与 daemon 侧
   * 镜像提交的 stripCoAuthoredBy 完全同一条(命中统计跑的就是它,重写过滤器是它的
   * shell 等价形态),两边不会各剔各的口径。
   *
   * 未推送区间的口径与「未推送 N」徽标 / git-unpushed 路由完全同一套:`@{upstream}..HEAD`
   * (本地远程跟踪引用,绝不 fetch)。区间为空(没有未推送提交)直接回 ok 且 0/0,
   * 不执行任何重写命令 —— 弹窗列表为空时按钮本就不该出现,这里是手写请求的兜底。
   *
   * 重入闸与 git-push 互斥(gitRewriteRunning ⇄ gitPushRunning 双向检查):重写期间
   * 推送被拒、推送期间重写被拒,并发调用手感与「已有推送正在进行」一致。自动提交结算
   * 也暂缓(见 flushPendingGitNotify 的 gitRewriteRunning 闸)—— filter-branch 结束时
   * 把分支指到新链,期间叠加的自动提交会悬在被替换的旧链上、随重写一并孤儿化。
   *
   * 执行前要求工作区干净:filter-branch 重写期间叠加未提交改动,会把中间态一起写进
   * 重写后的历史。成功后把 git 基线推进到新 HEAD(含落盘,见 setGitBaseline)——
   * 旧基线哈希已不在分支上,不推进的话下一轮扫描会把整个重写区间误判成「新提交」
   * 再广播一遍给对端。
   */
  async stripGitCoAuthoredUnpushed(folderId: string): Promise<GitStripCoAuthoredUnpushedResult> {
    if (this.gitPushRunning) throw new Error('已有推送正在进行,请稍候');
    if (this.gitRewriteRunning || this.gitRewriteStarting) throw new Error('已有提交信息剔除正在进行,请稍候');
    const folder = this.folderStates.find((f) => f.id === folderId);
    if (!folder) throw new Error('共享目录不存在(可能刚被移除)');
    if (!isGitRepo(folder.path)) throw new Error('该目录不是 git 仓库');
    // 入场闸先于一切 await 置位(见 gitRewriteStarting):预检虽是异步的,
    // 重入判定必须仍发生在调用返回之前的同步段里 —— 否则并发第二发会跟着跑重写。
    this.gitRewriteStarting = true;
    try {
      // 先单独确认上游存在:区分「未设置上游」(结构性不可用,400 带原因)与区间为空(正常态)
      if ((await getUpstreamCommitHash(folder.path)) === null) {
        throw new Error('未设置上游分支(远程未配置或从未推送),没有可剔除的未推送区间');
      }
      // 预统计:区间内哪些提交的消息会被剔除规则改写(stripped 的口径,与重写过滤器同一条规则)
      const messages = await listRawCommitMessages(folder.path, '@{upstream}..HEAD');
      if (messages === null) throw new Error('读取未推送提交失败');
      if (messages.length === 0) return { ok: true, stripped: 0, rewritten: 0 };
      const stripped = messages.filter((m) => stripCoAuthoredBy(m) !== m).length;
      // 工作区必须干净(syncx 在途中间态照旧豁免,见 hasUncommittedChanges)才动历史
      if (await hasUncommittedChanges(folder.path)) {
        throw new Error('工作区有未提交的变更,请先提交或暂存后再剔除');
      }
      this.gitRewriteRunning = true;
      try {
        const r = await rewriteCommitMessages(folder.path, '@{upstream}..HEAD');
        if (!r.ok) throw new Error(r.error || 'git 历史重写失败');
        this.logger.info(`git strip co-authored ok: ${folder.id} (${folder.path}): ${stripped}/${messages.length} 提交被剔除尾注`);
        // 重写只改消息,提交个数不变;计数照常重算(与 pushGitFolder 收尾同一套)
        folder.gitUnpushedCount = (await countUnpushedCommits(folder.path)) ?? 0;
        // 基线推进到重写后的 HEAD 并落盘:旧哈希已不在分支上,滞留会让下一轮扫描误判广播
        this.setGitBaseline(folder, (await getLastCommitHash(folder.path)) ?? folder.lastCommitHash);
        this.notifyStatus();
        return { ok: true, stripped, rewritten: messages.length };
      } finally {
        this.gitRewriteRunning = false;
      }
    } finally {
      this.gitRewriteStarting = false;
    }
  }

  /* ==================== 空文件夹检查 ==================== */

  /** 空目录工具用的忽略规则:现读磁盘的 .gitignore(按配置)+ .syncxignore,与扫描同源。 */
  private emptyDirRulesFor(folder: FolderState): ReturnType<typeof parseIgnoreRules> {
    return parseIgnoreRules(readFolderIgnoreLines(folder.path, folder.config.useGitignore !== false, this.syncNodeModules));
  }

  /** 其它共享根的归一化路径集合(嵌套屏障;语义与扫描器的 nestedRoots 一致)。 */
  private nestedRootsFor(folderId: string): string[] {
    return this.folderStates.filter((f) => f.id !== folderId).map((f) => resolve(f.path));
  }

  /**
   * 盘点某共享目录里的空文件夹。只读,不触发扫描、不碰索引。
   */
  listEmptyDirs(folderId: string): EmptyDirScanResult {
    const folder = this.folderStates.find((f) => f.id === folderId);
    if (!folder) throw new Error('共享目录不存在(可能刚被移除)');
    return scanEmptyDirs(folder.path, this.emptyDirRulesFor(folder), this.nestedRootsFor(folderId));
  }

  /**
   * 删除勾选的空文件夹。逐条独立处理、结果带原因;只 rmdir 绝不删文件。
   *
   * 刻意**不触发 runScan**:目录不是同步实体,扫描器只对文件产生条目/墓碑,
   * 删掉空目录没有任何东西需要广播给对端(两侧本来就没有它的痕迹)。
   */
  deleteEmptyDirs(folderId: string, paths: string[]): EmptyDirDeleteResult[] {
    const folder = this.folderStates.find((f) => f.id === folderId);
    if (!folder) throw new Error('共享目录不存在(可能刚被移除)');
    const results = removeEmptyDirs(folder.path, paths, this.emptyDirRulesFor(folder), this.nestedRootsFor(folderId));
    const removed = results.filter((r) => r.ok).length;
    if (removed > 0) this.logger.info(`empty dirs removed: ${folderId} (${removed}/${results.length})`);
    return results;
  }

  /* ==================== 暂停同步 ==================== */

  /**
   * 某目录此刻是否处于「数据面停摆」:目录自己的 paused、全局 paused 或
   * 不在同步时段内(全局 ∩ 目录,见 scheduleVerdictFor),任一命中即停摆。
   */
  private folderPausedNow(folder: FolderState): boolean {
    // 时段是「全局 ∩ 目录」的交集判定,临时放行期间一律视为窗口内(见 scheduleVerdictFor)
    return (
      this.globalPaused ||
      this.powerGuardReason !== null ||
      folder.config.paused === true ||
      !this.scheduleVerdictFor(folder).inside
    );
  }

  /**
   * 暂停状态变化的统一生效点:对所有存活会话重新对账目录通道 ——
   * 暂停即摘除数据通道(出站不再广播、入站被忽略),恢复即重挂并发送全量索引。
   * 控制面不受影响:连接保持在线,配对 / 邀请 / 版本宣告照常。
   */
  private applyPausedState(): void {
    for (const session of this.activeSessions) {
      this.reconcileSessionFolders(session);
    }
    // 暂停集合变了,watcher 只跟着改静音态(不拆建,见 syncWatchers);会话通道照常对账
    this.syncWatchers();
    this.notifyStatus();
  }

  /** 设置某目录的暂停状态:落盘 + 立即生效(对存活会话对账)。 */
  setFolderPaused(folderId: string, paused: boolean): void {
    setFolderPaused(this.configPath, folderId, paused);
    const folder = this.folderStates.find((f) => f.id === folderId);
    if (folder) folder.config.paused = paused;
    this.applyPausedState();
    this.logger.info(`folder sync ${paused ? 'paused' : 'resumed'}: ${folderId}`);
    // 恢复时立即补一轮:watch 架构下停摆期间没有短周期定时心跳兜底(兜底间隔是
    // 分钟级),停摆期间的本机改动要在恢复这一刻尽快扫出来 —— 此前由 5s 定时
    // 扫描顺带完成,现在必须显式触发(watcher 也是恢复这一刻才重建的)
    if (!paused) void this.runScan();
  }

  /**
   * 「目录不可信」时的轻量恢复:重新采集并写回 folderIdentity,索引与实例完全不动。
   * 比「移除并重新添加」(会开新空索引库重建基线)安全得多,替代原先只能手改
   * config.json 的自救路径。防护:
   *  - 目录当前读不到身份(不存在/未挂载/无权限)时**拒绝采集** —— 不能把空挂载点
   *    确认成合法身份,这正是本守卫要拦的事;
   *  - 是否「同一块盘/同一份数据」由前端二次确认交用户判断(重挂场景文案更明确)。
   * 写回后清错误、立即补一轮扫描让目录恢复同步。
   */
  reAdoptFolderIdentity(folderId: string): void {
    const folder = this.folderStates.find((f) => f.id === folderId);
    if (!folder) throw new Error('共享目录不存在(可能刚被移除)');
    const identity = readFolderIdentity(folder.path);
    if (identity === null) throw new Error('目录当前不可读(不存在 / 未挂载?),拒绝采集身份');
    // 只有**人工确认**才扩大可接受设备号集合:这个值从此被视为「本机确认过是同一个
    // 文件系统」,下次 A/B 摆动回来时不再打扰(见 adoptKnownDev)。
    const next: FolderIdentity = { ...identity, devs: withAcceptedDev(folder.config.folderIdentity, identity.dev) };
    mutateConfig(this.configPath, (config) => {
      const f = config.sharedFolders.find((x) => folderIdFor(x) === folderId);
      if (!f) throw new Error('共享目录不存在');
      f.folderIdentity = next;
    });
    folder.config.folderIdentity = next;
    this.clearFolderError(folder.id);
    this.logger.info(`folder identity re-adopted: ${folderId} dev=${next.dev} ino=${next.ino} 可接受dev=[${next.devs?.join(', ')}]`);
    void this.runScan();
  }

  /**
   * 批量重新采集身份:把**此刻**校验为 changed / remounted 的目录全部按
   * reAdoptFolderIdentity 的单条逻辑走一遍(多个目录逐个确认太繁琐)。
   *
   * 只碰正在报「目录不可信」的目录 —— 身份正常的目录一个字节都不动;
   * missing(目录读不到)不在此列:空挂载点不能被批量确认成合法身份,
   * 那种目录只能等接回正确的盘自动恢复。逐条收集结果,单条失败不连累其余。
   */
  reAdoptAllIdentities(): { adopted: string[]; skipped: Array<{ id: string; reason: string }> } {
    const adopted: string[] = [];
    const skipped: Array<{ id: string; reason: string }> = [];
    for (const folder of this.folderStates) {
      const verdict = checkFolderIdentity(folder.path, folder.config.folderIdentity);
      if (verdict !== 'changed' && verdict !== 'remounted') continue;
      try {
        this.reAdoptFolderIdentity(folder.id);
        adopted.push(folder.id);
      } catch (e) {
        skipped.push({ id: folder.id, reason: e instanceof Error ? e.message : String(e) });
      }
    }
    if (adopted.length > 0) {
      this.logger.info(`folder identity re-adopted (batch): ${adopted.length} 个目录`);
    }
    return { adopted, skipped };
  }

  /**
   * 静默采回一个**已在可接受集合里**的设备号(扫描门禁的 'remounted-known' 分支)。
   *
   * 与 reAdoptFolderIdentity 的差别只有一条,而且是关键的那条:这里**不扩大集合**。
   * 扩大集合必须经过人的手 —— 否则一次没看清就点下去的确认,会被永久记成信任。
   */
  private adoptKnownDev(folder: FolderState): void {
    const recorded = folder.config.folderIdentity;
    const identity = readFolderIdentity(folder.path);
    if (!recorded || !identity) return;
    const next: FolderIdentity = { ...identity, devs: acceptedDevs(recorded) };
    mutateConfig(this.configPath, (config) => {
      const f = config.sharedFolders.find((x) => folderIdFor(x) === folder.id);
      if (f) f.folderIdentity = next;
    });
    folder.config.folderIdentity = next;
    this.logger.info(
      `folder identity re-adopted (设备号曾确认过): ${folder.id} dev=${recorded.dev}→${next.dev},inode 未变`,
    );
  }

  /** 设置全局暂停:所有目录一起停摆;各目录自己的 paused 独立保留,恢复全局后仍生效。 */
  setGlobalPaused(paused: boolean): void {
    setGlobalPaused(this.configPath, paused);
    this.globalPaused = paused;
    this.applyPausedState();
    this.logger.info(`global sync ${paused ? 'paused' : 'resumed'}`);
    // 恢复时立即补一轮,理由同 setFolderPaused(watch 架构下停摆期没有短周期兜底)
    if (!paused) void this.runScan();
  }

  /**
   * 电源守卫挂起原因注入(powerguard.onStateChange):仅变化时生效,
   * 不落盘(是运行期状态,重启后由守卫重新探测)。挂起/恢复走 applyPausedState
   * 统一对账,控制面(连接/配对/邀请)不受影响。
   */
  setPowerGuardReason(reason: string | null): void {
    if (reason === this.powerGuardReason) return;
    const prev = this.powerGuardReason;
    this.powerGuardReason = reason;
    this.applyPausedState();
    // 解除挂起后立即补扫,理由同 setFolderPaused(停摆期间没有短周期兜底心跳)
    if (prev !== null && reason === null) void this.runScan();
  }

  /** 当前电源守卫挂起原因(buildStatus 徽标用;未启用恒为 null)。 */
  getPowerGuardReason(): string | null {
    return this.powerGuardReason;
  }

  /**
   * 设置某目录的同步时段(目录设置弹窗):落盘 + 立即对账。
   * 空串 = 清除(全天同步);非法格式由 devices.setFolderSchedule 拒绝(400)。
   * 出窗口立即摘通道,进窗口重挂并补扫 —— 与 paused 的生效路径完全一致。
   */
  setFolderSchedule(folderId: string, schedule: Schedule | null): void {
    persistFolderSchedule(this.configPath, folderId, schedule);
    const folder = this.folderStates.find((f) => f.id === folderId);
    if (folder) {
      folder.config.schedule = schedule ?? undefined;
    }
    this.applyPausedState();
    // 设置变了立刻重算(下一分钟节拍也会兜住,但用户在界面上等的就是这一刻)
    this.checkScheduleTransitions();
    this.logger.info(`folder schedule updated: ${folderId} -> ${formatScheduleSummary(folder?.config.schedule)}`);
  }

  /**
   * 临时放行时段约束(横幅上的「开 1 小时」):同时解开全局与目录两层,
   * **不解**手动暂停与电源守卫。落的是到期时刻,所以重启后仍按同一时刻收回。
   * minutes ≤ 0 = 取消放行。
   */
  setScheduleOverride(minutes: number): number | undefined {
    const until = persistScheduleOverride(this.configPath, minutes);
    this.scheduleOverrideUntil = until;
    this.applyPausedState();
    this.checkScheduleTransitions();
    this.logger.info(
      until === undefined
        ? 'schedule override cleared; sync windows enforced again'
        : `schedule override active until ${new Date(until).toLocaleString()} (${Math.round((until - Date.now()) / 60_000)} min)`,
    );
    return until;
  }

  /** 手动覆盖某天的日历身份(workday/holiday/null 撤销);覆盖优先于自动拉取的数据。 */
  setCalendarOverride(date: string, type: 'workday' | 'holiday' | null): void {
    persistCalendarOverride(this.configPath, date, type);
    // 覆盖只影响「工作日」判定,重算一次即可让边界/挂起状态立即跟上
    this.checkScheduleTransitions();
    this.notifyStatus();
  }

  /**
   * 设置某目录的 git 提交同步模式(目录设置弹窗):落盘 + 同步内存 config。
   *
   * 刻意不把 lastCommitHash 重置为 null:重置会让下一轮扫描重新「建基线」,
   * 而这次扫描与上次之间产生的提交就被静默吞掉了。保留既有基线,首次启用时
   * lastCommitHash 本来就是 null,第一扫只记基线、不重放历史提交(两种情形都已覆盖)。
   */
  setFolderGitSync(folderId: string, mode: GitSyncMode): void {
    persistFolderGitSync(this.configPath, folderId, mode);
    const folder = this.folderStates.find((f) => f.id === folderId);
    if (folder) {
      folder.config.gitSync = mode === 'off' ? undefined : mode;
      // 落盘函数已清空磁盘上的两份待投递台账;内存这两处必须跟着清,否则下一轮补投会把
      // 用户刚取消的那一笔重新写回配置 —— 「改模式按重新启用处理」的承诺就此失效。
      folder.gitRelay = null;
      folder.gitBroadcast = null;
    }
    this.logger.info(`git sync mode updated: ${folderId} -> ${mode}`);
    this.notifyStatus();
  }

  /**
   * 设置某目录的冲突自动处理策略(目录设置弹窗):落盘 + 同步内存 config。
   * 无需重连即生效:peer 侧经 getConflictPolicy 闭包读的是 folder.config 本体,
   * 下一轮冲突规划就会用新策略(keep-both 存 undefined,与缺省同形)。
   */
  setFolderConflictPolicy(folderId: string, policy: ConflictPolicy): void {
    persistFolderConflictPolicy(this.configPath, folderId, policy);
    const folder = this.folderStates.find((f) => f.id === folderId);
    if (folder) folder.config.conflictPolicy = policy === 'keep-both' ? undefined : policy;
    this.logger.info(`conflict policy updated: ${folderId} -> ${policy}`);
    this.notifyStatus();
  }

  /**
   * 设置某目录镜像提交时是否剔除 Co-Authored-By 尾注(目录设置弹窗):落盘 + 同步内存
   * config,无需重连即生效 —— 自动提交结算(readGitDrain)经 folder.config 现读开关,
   * 下一笔镜像提交起按新值组装提交信息。
   */
  setFolderGitStripCoAuthored(folderId: string, on: boolean): void {
    persistFolderGitStripCoAuthored(this.configPath, folderId, on);
    const folder = this.folderStates.find((f) => f.id === folderId);
    if (folder) folder.config.gitStripCoAuthored = on ? true : undefined;
    this.logger.info(`git strip co-authored updated: ${folderId} -> ${on ? 'on' : 'off'}`);
    this.notifyStatus();
  }

  /**
   * 设置某目录的按需同步开关(稀疏文件;目录设置弹窗)。落盘 + 同步内存 config,
   * 无需重连即生效:peer 侧经 getOnDemand 闭包读 folder.config 本体,下一轮索引规划
   * 起对端非空文件即改记占位条目。**关闭时不主动落地既有占位**(尊重用户此前的选择,
   * 已省的盘继续省着;需要实体就点下载)。
   */
  setFolderOnDemand(folderId: string, on: boolean): void {
    persistFolderOnDemand(this.configPath, folderId, on);
    const folder = this.folderStates.find((f) => f.id === folderId);
    if (folder) folder.config.onDemand = on ? true : undefined;
    this.logger.info(`on-demand sync updated: ${folderId} -> ${on ? 'on' : 'off'}`);
    this.notifyStatus();
  }

  /**
   * 单文件暂停(文件管理器行内开关):落盘 + 同步内存 config,即时生效 ——
   * peer 经 isPausedPath 闭包、扫描经 folder.config 现读,解冻后下一轮交换自然收敛。
   * 只冻结该路径本身;同名前后缀路径不受牵连(精确匹配,非前缀)。
   */
  setFolderFilePaused(folderId: string, relPath: string, paused: boolean): void {
    const norm = relPath.replace(/\\/g, '/');
    if (!norm) throw new Error('path is required');
    persistFolderPausedFile(this.configPath, folderId, norm, paused);
    const folder = this.folderStates.find((f) => f.id === folderId);
    if (folder) {
      const current = folder.config.pausedFiles ?? [];
      const next = paused
        ? Array.from(new Set([...current, norm]))
        : current.filter((p) => p !== norm);
      folder.config.pausedFiles = next.length > 0 ? next : undefined;
    }
    this.logger.info(`file paused updated: ${folderId} ${norm} -> ${paused ? 'paused' : 'resumed'}`);
    // 恢复同步时立刻补一轮扫描:本机侧积压的改动不必等 5 秒心跳
    if (!paused) void this.runScan();
    this.notifyStatus();
  }

  /**
   * 选择性同步(文件管理器目录行「不同步此目录」):落盘 + 同步内存 config,即时生效 ——
   * peer 经 getOnDemand 闭包按路径现读,下一轮索引起该子树的对端非空文件即改记占位。
   * 与目录级 onDemand 同款惰性语义:开不删除既有实体,关不落地既有占位。
   */
  setFolderOnDemandDir(folderId: string, relPath: string, on: boolean): void {
    const norm = relPath.replace(/\\/g, '/').replace(/\/+$/, '');
    if (!norm) throw new Error('不能对整个共享目录设置子目录按需(请用目录级开关)');
    persistFolderOnDemandDir(this.configPath, folderId, norm, on);
    const folder = this.folderStates.find((f) => f.id === folderId);
    if (folder) {
      const current = folder.config.onDemandDirs ?? [];
      const next = on
        ? Array.from(new Set([...current, norm]))
        : current.filter((p) => p !== norm);
      folder.config.onDemandDirs = next.length > 0 ? next : undefined;
    }
    this.logger.info(`on-demand dir updated: ${folderId} ${norm} -> ${on ? 'on' : 'off'}`);
    this.notifyStatus();
  }

  /** 列出某目录当前以占位形态存在(未落地)的文件(供文件管理器把「未下载」并入列目录视图)。 */
  listPlaceholders(folderId: string): Array<{ path: string; size: number }> {
    const folder = this.folderStates.find((f) => f.id === folderId);
    if (!folder) throw new Error('共享目录不存在(可能刚被移除)');
    const out: Array<{ path: string; size: number }> = [];
    for (const [path, entry] of folder.localIndex) {
      if (entry.placeholder && !entry.deleted) out.push({ path, size: entry.size });
    }
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  /**
   * 按需同步:把一个占位文件真正拉回本地落盘(文件管理器/对比页点「下载」触发)。
   * 遍历该目录在线对端 peer,任一 peer 持有该路径的完整块即可 materialize;
   * 落地后经既有块管线写盘并清占位标志。无在线对端能供这块时抛错(交路由转 400)。
   */
  async materializePlaceholder(folderId: string, path: string): Promise<void> {
    const folder = this.folderStates.find((f) => f.id === folderId);
    if (!folder) throw new Error('共享目录不存在(可能刚被移除)');
    if (!path) throw new Error('path is required');
    const entry = folder.localIndex.get(path);
    if (!entry) throw new Error('索引里没有这个文件');
    if (!entry.placeholder) return; // 已是实体:无需拉取(幂等)
    let started = false;
    for (const peer of folder.peers.values()) {
      if (peer.materialize(path)) {
        started = true;
        break;
      }
    }
    if (!started) {
      throw new Error('当前没有在线对端能提供该文件(等对端上线后重试)');
    }
    this.notifyStatus();
  }

  /**
   * 设置某目录的端到端口令 / 不可信节点名单(目录设置弹窗):落盘校验通过后为**所有
   * 正挂载该目录的对端重建数据通道** —— 密文 transport 壳与 peer 的 e2eKey 都在挂接时
   * 绑定,开/关/换口令只能靠摘挂生效;重挂即互发全量索引,新列入名单的盲区端由此
   * 完成首轮密文铺底。校验失败(persistFolderE2E 抛错)时不动任何会话。
   */
  setFolderE2E(folderId: string, patch: FolderE2EPatch): void {
    persistFolderE2E(this.configPath, folderId, patch);
    const folder = this.folderStates.find((f) => f.id === folderId);
    if (!folder) return; // 目录恰在此刻被移除:配置已落盘,没有活通道要重建
    const next = loadConfig(this.configPath).sharedFolders.find((f) => folderIdFor(f) === folderId);
    folder.config.e2eKey = next?.e2eKey;
    folder.config.e2eUntrusted = next?.e2eUntrusted;
    for (const session of [...this.activeSessions]) {
      if (!session.peers.has(folder.id)) continue;
      this.detachFolderFromSession(session, folder);
      // 只给仍在 devices 白名单的对端重挂(与 reconcile 同一判定,暂停目录不挂)
      const allowed =
        (folder.config.devices ?? []).includes(session.remoteDeviceId) && !this.folderPausedNow(folder);
      if (allowed) this.attachFolderToSession(session, folder);
    }
    this.logger.info(
      `e2e settings updated: folder ${folderId}, key=${folder.config.e2eKey ? 'set' : 'cleared'}, untrusted=${(folder.config.e2eUntrusted ?? []).length}`,
    );
    this.notifyStatus();
  }

  /**
   * 「优先同步」(传输优先级):用户点名该目录某个在传文件插队。
   *
   * 逐个在线对端 peer 调 markPriority:接收方向为自己重发带标记的块请求,
   * 供块方向…本端只是应答者,提队由**发起方**标记块请求完成,所以这里覆盖
   * 的正是「本机在收」的文件;对没有该文件在传的对端是空操作,天然幂等。
   */
  prioritizeTransfer(folderId: string, path: string): void {
    const folder = this.folderStates.find((f) => f.id === folderId);
    if (!folder) throw new Error('共享目录不存在(可能刚被移除)');
    if (!path) throw new Error('path is required');
    let marked = 0;
    for (const peer of folder.peers.values()) {
      peer.markPriority(path);
      marked += 1;
    }
    this.logger.info(`transfer prioritized: ${folderId} ${path} (${marked} peers)`);
    // 下一帧状态快照会把 priority 标记带上(files 行),无需在此额外推送
  }

  /* ==================== 忽略规则可视化编辑 ==================== */

  /**
   * 忽略规则编辑器的打开数据:`.syncxignore` 原始行(用户可编辑)+ 内置默认行
   * (只读展示,可被负向规则在文本层面覆盖但硬闸门仍在)+ 是否并入 .gitignore。
   */
  getFolderIgnoreInfo(folderId: string): { lines: string[]; builtin: string[]; useGitignore: boolean } {
    const folder = this.folderStates.find((f) => f.id === folderId);
    if (!folder) throw new Error('共享目录不存在(可能刚被移除)');
    return {
      lines: readSyncxIgnoreLines(folder.path),
      // 内置默认随全局开关变:缺省多一条 node_modules(编辑器能看到同步为何被忽略)
      builtin: builtinIgnoreLines(this.syncNodeModules),
      useGitignore: folder.config.useGitignore !== false,
    };
  }

  /**
   * 保存 `.syncxignore` 并**立即生效**(不重读配置文件,而是直接刷新该目录的
   * 规则文本与内存索引 —— 与 refreshFolderIgnoreRules 同语义,按 id 定位更准)。
   * 被新规则忽略的存量条目从内存索引剔除后会在下一轮扫描里生成墓碑广播出去,
   * 这正是「加一条规则 = 让对端也停同步它」的预期行为。
   */
  setFolderIgnoreLines(folderId: string, lines: string[]): void {
    const folder = this.folderStates.find((f) => f.id === folderId);
    if (!folder) throw new Error('共享目录不存在(可能刚被移除)');
    if (
      !Array.isArray(lines) ||
      lines.length > 500 ||
      lines.some((l) => typeof l !== 'string' || l.length > 1024)
    ) {
      throw new Error('忽略规则需为字符串数组:最多 500 行,每行最长 1024 字符');
    }
    writeSyncxIgnoreLines(folder.path, lines);
    folder.ignoreLines = readFolderIgnoreLines(folder.path, folder.config.useGitignore !== false, this.syncNodeModules);
    folder.localIndex = new Map(
      filterIndexedEntries(parseIgnoreRules(folder.ignoreLines), folder.index.listEntries()).map((e) => [
        e.path,
        e,
      ]),
    );
    this.logger.info(`ignore rules updated: ${folderId} (${lines.length} lines)`);
    // 规则变了,watch 事件的过滤谓词也要跟着换(syncWatchers 每次对账重建谓词、
    // hub 侧换表项热替换,见 fs-watcher.syncFolders)
    if (this.watchHub) this.syncWatchers();
    this.notifyStatus();
  }

  /**
   * 实时测试器:路径会不会被忽略、由哪条规则决定。传 draftLines(编辑器里未保存
   * 的草稿)按「保存后会发生什么」预测,否则按磁盘当前 `.syncxignore` 判定。
   * 路径以 `/` 结尾按目录语义测试(目录规则 `foo/` 只挡目录不挡同名文件)。
   */
  testFolderIgnore(folderId: string, testPath: string, draftLines?: string[]): IgnoreVerdict {
    const folder = this.folderStates.find((f) => f.id === folderId);
    if (!folder) throw new Error('共享目录不存在(可能刚被移除)');
    const normalized = String(testPath ?? '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
    if (!normalized) throw new Error('path is required');
    const isDir = normalized.endsWith('/');
    const rel = isDir ? normalized.slice(0, -1) : normalized;
    if (!rel) throw new Error('path is required');
    const lines = composeIgnoreLines(
      folder.path,
      folder.config.useGitignore !== false,
      draftLines ?? readSyncxIgnoreLines(folder.path),
      this.syncNodeModules,
    );
    return explainIgnore(parseIgnoreRules(lines), rel, isDir);
  }

  /**
   * 全局设置(设置弹窗提交):落盘后按需热生效 ——
   *  - maxSendKbps 变化:重建「未单独限速」目录的传输通道(令牌桶挂在 transport 上);
   *  - versionsPerPath 变化:重建全部执行器(版本上限是 executor 闭包常量);
   *  - historyMaxEvents 变化:setHistoryMaxEvents 即时生效(轮转按当前值裁剪)。
   */
  setGlobalSettings(patch: GlobalSettingsPatch): void {
    persistGlobalSettings(this.configPath, patch);
    const prevMaxSendKbps = this.maxSendKbps;
    const prevVersionsPerPath = this.versionsPerPath;
    const prevFallbackInterval = this.fallbackScanIntervalMs();
    const next = loadConfig(this.configPath);
    this.maxSendKbps = next.maxSendKbps;
    this.versionsPerPath = next.versionsPerPath;
    this.syncSchedule = next.syncSchedule;
    this.scheduleOverrideUntil = next.scheduleOverrideUntil;
    setHistoryMaxEvents(next.historyMaxEvents);
    // fs-watch 镜像同步:开关关 = 摘除全部监听退回纯定时;间隔变化 = 兜底节奏跟着变
    this.fsWatchEnabled = next.fsWatchEnabled !== false;
    this.fsWatchFallbackScanSecs = next.fsWatchFallbackScanSecs ?? DEFAULT_FS_WATCH_FALLBACK_SCAN_SECS;
    // 是否同步 node_modules:镜像同频。变化时立刻重读各目录规则文本+内存索引
    // (被放开的要扫回索引,被收回的要摘掉),下面 syncWatchers 跟着重挂剪枝,
    // 再补一轮扫描让它真的生效。
    const prevSyncNodeModules = this.syncNodeModules;
    this.syncNodeModules = next.syncNodeModules === true;
    if (prevSyncNodeModules !== this.syncNodeModules) this.refreshAllFolderIgnoreRules();
    if (this.watchHub) this.syncWatchers();
    if (prevSyncNodeModules !== this.syncNodeModules) void this.runScan();
    if (prevMaxSendKbps !== this.maxSendKbps) this.rebuildRateLimitedTransports();
    if (prevVersionsPerPath !== this.versionsPerPath) this.rebuildExecutors();
    // 全局时段改了要立刻重算:改了设置的人期待的是「现在就生效」,不是下一分钟
    this.checkScheduleTransitions();
    // 兜底扫描间隔变了就通知装配方重挂定时器(设置弹窗改完即刻生效)
    if (this.fallbackScanIntervalMs() !== prevFallbackInterval) this.notifyFallbackIntervalChanged();
    this.notifyStatus();
    this.logger.info(`global settings updated: ${JSON.stringify(patch)}`);
  }

  /**
   * 重建所有「目录未单独限速」的传输通道:全局 maxSendKbps 变化后让新令牌桶生效。
   * 摘除后统一走 reconcile 重挂(重新 attach 会以新限速建 transport 并互发全量索引)。
   */
  private rebuildRateLimitedTransports(): void {
    const affected = this.folderStates.filter((f) => !f.config.maxBandwidthKbps);
    if (affected.length === 0) return;
    for (const session of this.activeSessions) {
      for (const folder of affected) {
        if (session.peers.has(folder.id)) this.detachFolderFromSession(session, folder);
      }
    }
    for (const session of this.activeSessions) {
      this.reconcileSessionFolders(session);
    }
  }

  /** 以当前配置的每路径版本份数重建全部执行器(索引/回收站/版本目录一律复用)。 */
  private rebuildExecutors(): void {
    for (const folder of this.folderStates) {
      folder.executor = createLocalExecutor(
        folder.path,
        folder.index,
        folderTrashPath(this.configDir, folder.indexKey),
        folderVersionsPath(this.configDir, folder.indexKey),
        { versionsPerPath: this.versionsPerPath },
      );
    }
  }

  /* ==================== 配置热重载与关闭 ==================== */

  /**
   * 配置热重载:增量应用共享目录与对端列表变更,无需重启 daemon。
   * 返回重新加载后的 config(调用方据此更新内存副本);解析失败返回 undefined(已记日志)。
   */
  reloadConfig(): ReturnType<typeof loadConfig> | undefined {
    try {
      const newConfig = loadConfig(this.configPath);
      // 全局暂停随重载同步:手改 config.json 的 paused 也能实时生效(下方 reconcile 统一摘挂)
      this.globalPaused = newConfig.paused === true;
      // 全局设置镜像随重载同步(手改 config.json 的路径):生效方式与 setGlobalSettings 一致
      const prevMaxSendKbps = this.maxSendKbps;
      const prevVersionsPerPath = this.versionsPerPath;
      const prevFallbackInterval = this.fallbackScanIntervalMs();
      this.maxSendKbps = newConfig.maxSendKbps;
      this.versionsPerPath = newConfig.versionsPerPath;
      this.fsWatchEnabled = newConfig.fsWatchEnabled !== false;
      this.fsWatchFallbackScanSecs = newConfig.fsWatchFallbackScanSecs ?? DEFAULT_FS_WATCH_FALLBACK_SCAN_SECS;
      // 手改 config.json 的 syncNodeModules 也走同一路径生效(与 setGlobalSettings 一致)
      const prevSyncNodeModules = this.syncNodeModules;
      this.syncNodeModules = newConfig.syncNodeModules === true;
      if (prevSyncNodeModules !== this.syncNodeModules) {
        this.refreshAllFolderIgnoreRules();
        void this.runScan();
      }
      this.syncSchedule = newConfig.syncSchedule;
      this.scheduleOverrideUntil = newConfig.scheduleOverrideUntil;
      setHistoryMaxEvents(newConfig.historyMaxEvents);
      if (prevMaxSendKbps !== this.maxSendKbps) this.rebuildRateLimitedTransports();
      if (prevVersionsPerPath !== this.versionsPerPath) this.rebuildExecutors();

      // 共享目录变更:新增/移除/更新
      const newFolderById = new Map(newConfig.sharedFolders.map((f) => [folderIdFor(f), f]));
      // 路径 → 新 folderId:用于识别「同一路径被重新指派了 id」(接下邀请时的 id 对齐 / 手改配置)
      const newIdByPath = new Map(newConfig.sharedFolders.map((f) => [resolve(f.path), folderIdFor(f)]));
      // 移除已删除的目录:关闭索引库,并从所有存活会话的路由表中摘除该目录
      for (const folder of this.folderStates) {
        if (!newFolderById.has(folder.id)) {
          this.logger.info(`config updated: removing shared folder ${folder.path}`);
          for (const session of this.activeSessions) {
            session.peers.delete(folder.id);
            session.transports = session.transports.filter((t) => t.folder.id !== folder.id);
          }
          folder.peers.clear();
          folder.index.close();
          // 关闭连接后再删索引库:此时文件已无持有者,Windows 下也能安全 unlink。
          // 两种情形都要删掉旧库:
          //  1) 用户移除目录并勾选「同时删除索引库」→ pendingIndexPurge 已登记;
          //  2) 同一路径的 folderId 被重新指派(id 对齐 / 手改配置)→ 旧 id 的索引库再无人
          //     引用,属于不可达垃圾;留着会在 id 兜回来时复用旧条目与旧墓碑,成批误删对端。
          const rekeyed =
            newIdByPath.has(resolve(folder.path)) && newIdByPath.get(resolve(folder.path)) !== folder.id;
          if (this.pendingIndexPurge.has(folder.indexKey) || rekeyed) {
            const purged = purgeFolderIndex(this.configDir, folder.indexKey);
            if (purged) {
              this.pendingIndexPurge.delete(folder.indexKey);
              this.logger.info(
                `index purged${rekeyed ? ' (folder re-keyed)' : ''}: ${folderIndexPath(this.configDir, folder.indexKey)}`,
              );
            } else if (!existsSync(folderIndexPath(this.configDir, folder.indexKey))) {
              // 文件本就不存在(此前已删):视为清理完成,不再反复重试
              this.pendingIndexPurge.delete(folder.indexKey);
            } else {
              // 仍被占用:保留登记,下次 reload / 重启后重试,避免静默残留
              this.logger.warn(`index purge failed, will retry: ${folderIndexPath(this.configDir, folder.indexKey)}`);
            }
          }
        }
      }
      this.folderStates = this.folderStates.filter((f) => newFolderById.has(f.id));
      // 新增目录:创建运行期状态;已存在目录则应用最新配置(路径变更重建执行器)
      for (const f of newConfig.sharedFolders) {
        const id = folderIdFor(f);
        const existing = this.folderStates.find((s) => s.id === id);
        if (!existing) {
          this.logger.info(`config updated: adding shared folder ${f.path}`);
          let folder: FolderState;
          try {
            folder = this.createFolderState(f);
          } catch (error) {
            // 热重载建状态失败(索引库打开失败等):归到该目录的错误提示,不影响其它目录
            this.recordFolderError(folderIdFor(f), error, '加载目录失败');
            continue;
          }
          // 新目录实例的索引必然为空 → 扫描只可能「发送」、绝不可能产生墓碑(墓碑只来自
          // 索引里已有的条目),此时采集身份指纹是安全的(见 adoptFolderIdentityIfSafe)。
          this.adoptFolderIdentityIfSafe(f, folder.index);
          this.folderStates.push(folder);
        } else {
          const nextIndexKey = folderIndexKey(f);
          if (existing.indexKey !== nextIndexKey) {
            // 目录实例变化(同 id 移除后重加 / 接受邀请重新指派):必须换用新实例的索引库。
            // 若继续沿用旧库,「目录实例化」就形同虚设 —— 旧条目/旧墓碑仍会参与对账,
            // 把磁盘上已不存在的旧条目当「本地删除」广播出去,成批删掉对端文件。
            // 先建新状态(失败则保留旧状态继续运行),再关旧库并替换,避免中途失败留下空档。
            let replacement: FolderState;
            try {
              replacement = this.createFolderState(f);
            } catch (error) {
              this.recordFolderError(id, error, '加载目录失败');
              continue;
            }
            this.logger.info(`config updated: folder instance changed, reloading ${f.path}`);
            for (const session of this.activeSessions) {
              if (session.peers.has(id)) this.detachFolderFromSession(session, existing);
            }
            existing.peers.clear();
            existing.index.close();
            if (purgeFolderIndex(this.configDir, existing.indexKey)) {
              this.logger.info(
                `index purged (folder instance changed): ${folderIndexPath(this.configDir, existing.indexKey)}`,
              );
            }
            const idx = this.folderStates.indexOf(existing);
            if (idx !== -1) this.folderStates[idx] = replacement;
            // 新实例的同步通道由下方 reconcile 统一挂到所有存活会话上
            continue;
          }
          if (existing.path !== f.path) {
            // 路径变更:以新路径重建执行器与本地索引(索引库按目录实例 key 复用)。
            // 注意身份指纹**不随之更新**:换了指向的目录就是换了身份,下一次扫描必然
            // 校验失败并暂停该目录(与旧的「新路径没有标记文件」等价),等用户显式
            // 「移除并重新添加」再建立新身份 —— 否则新目录里的文件会被当成「本机新增」
            // 全量推给对端,而索引里的旧路径全部变成墓碑。
            existing.path = f.path;
            existing.executor = createLocalExecutor(
              f.path,
              existing.index,
              folderTrashPath(this.configDir, existing.indexKey),
              folderVersionsPath(this.configDir, existing.indexKey),
              { versionsPerPath: this.versionsPerPath },
            );
            existing.localIndex = new Map(
              filterIndexedEntries(parseIgnoreRules(existing.ignoreLines), existing.index.listEntries()).map((e) => [e.path, e]),
            );
          }
          // 接收模式变更:旧 peer 仍以旧模式运行,需从所有会话摘除后由下方 reconcile 重建
          const prevReceiveOnly = existing.config.receiveOnly ?? false;
          const nextReceiveOnly = f.receiveOnly ?? false;
          existing.config = f;
          // 两份待投递台账与漂移台账以磁盘为准:内存里这几份只由 setGitRelay/
          // setGitBroadcast/setGitDeferredMirror 写入、两处必然同值,此刻有出入只可能
          // 是手改配置或改模式清空所致,故只跟随、不回写。
          existing.gitRelay = readGitPending(id, f.gitRelayPending);
          existing.gitBroadcast = readGitPending(id, f.gitBroadcastPending);
          existing.gitDeferredMirror = readGitDeferredMirror(f.gitDeferredMirror);
          if (prevReceiveOnly !== nextReceiveOnly) {
            for (const session of this.activeSessions) {
              if (session.peers.has(id)) this.detachFolderFromSession(session, existing);
            }
          }
        }
      }

      // 目录集合/设备指派变更后,对所有存活会话统一对账:
      // 新目录补挂、devices 新增设备补挂(修「邀请确认前通道未建」)、
      // devices 移除设备摘除通道(不再向无权接收的对端推变更)。
      for (const session of this.activeSessions) {
        this.reconcileSessionFolders(session);
      }

      // 共享关系可能变化(手动改配置文件):向所有存活会话重推目录清单
      for (const session of this.activeSessions) {
        this.pushFolderSyncList(session.remoteDeviceId);
      }
      // 目录增删/改路径/暂停状态随配置变化后,watcher 集合跟着对账
      if (this.watchHub) this.syncWatchers();
      // 兜底扫描间隔变了就通知装配方重挂定时器(手改 config.json 也能即刻生效)
      if (this.fallbackScanIntervalMs() !== prevFallbackInterval) this.notifyFallbackIntervalChanged();
      // 目录增删/改路径/改接收模式都会改变状态接口的下发内容
      this.notifyStatus();
      return newConfig;
    } catch (error) {
      this.logger.error(`config reload failed: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  /**
   * 标记某目录的索引库需在下次热重载关闭连接后删除(跨平台安全清理,规避 Windows EBUSY)。
   * @param indexKey 目录实例 key(instanceId ?? folderId),与索引库文件命名口径一致。
   */
  markIndexForPurge(indexKey: string): void {
    this.pendingIndexPurge.add(indexKey);
  }

  /** daemon 优雅关闭:清重连定时器、停心跳、断开所有 peer socket、关闭索引库。 */
  close(): void {
    // 先置位再拆连接:terminate 触发的 socket 'close' 是异步的,会在 close() 返回
    // 之后才跑,届时必须已被标记为「关闭中」,否则又会排定重连(见 closed 的注释)。
    this.closed = true;
    if (this.scheduleTimer) {
      clearInterval(this.scheduleTimer);
      this.scheduleTimer = undefined;
    }
    if (this.scheduleWake) {
      clearTimeout(this.scheduleWake);
      this.scheduleWake = undefined;
    }
    for (const timer of this.reconnectTimers.values()) clearTimeout(timer);
    this.reconnectTimers.clear();
    // 邀请重发台账:清掉全部定时器(daemon 退出路径上不能再留挂起重发)
    this.offerLedger.destroy();
    // 挂起的对比请求:拒绝掉,别让调用方(HTTP 路由)空等到超时
    for (const pending of this.pendingSnapshots.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('daemon 正在关闭,对比已取消'));
    }
    this.pendingSnapshots.clear();
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    if (this.gitCheckTimer) {
      clearInterval(this.gitCheckTimer);
      this.gitCheckTimer = undefined;
    }
    if (this.gitBadgeTimer) {
      clearInterval(this.gitBadgeTimer);
      this.gitBadgeTimer = undefined;
    }
    this.peerLiveness.clear();
    this.peerOutboundBytes.clear();
    // 关闭所有 peer socket(入站 + 出站),否则客户端 socket 保持事件循环活跃
    // 导致进程收到 SIGTERM 后无法退出。用 terminate() 强制断开 TCP 连接,
    // 避免 close 握手在对端同时关闭时挂起。
    for (const socket of this.peerSockets) {
      try {
        socket.terminate();
      } catch {
        // socket 可能已关闭
      }
    }
    this.peerSockets.clear();
    // 文件系统监听:关定时器与全部 watcher,不留悬挂句柄
    this.watchHub?.close();
    for (const folder of this.folderStates) {
      folder.index.close();
    }
  }
}
