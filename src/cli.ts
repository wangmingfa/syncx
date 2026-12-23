import type { ParsedArgs } from './args.js';
import { basename, dirname, join, resolve } from 'node:path';
import { homedir, hostname as osHostname } from 'node:os';
import { loadOrCreateIdentity } from './identity.js';
import { loadConfig, saveConfig, mutateConfig, normalizePeerUrl, folderTrashPath, folderVersionsPath, assertFormatVersion, FormatVersionError } from './config.js';
import { packageVersion } from './usage.js';
import { readFolderIdentity, removeLegacyFolderMarker } from './folder-identity.js';
import { migrateLegacyTrash } from './trash.js';
import { openIndexStore } from './indexstore.js';

import { getSyncHistory, getGlobalSyncHistory, clearSyncHistory, getHistoryMaxEvents, flushSyncHistory } from './history.js';
import { collectWeeklyReport } from './report.js';
import {
  applyRollback,
  listTrashRefs,
  listVersionRefs,
  parseTrashName,
  planRollback,
  walkCurrentFiles,
  type RollbackInputs,
} from './rollback.js';
import { listConflictCopies, resolveConflictCopy, applyConflictMerge } from './conflicts.js';
import { readFileSync, readdirSync, existsSync, statSync, writeFileSync, watch, unlinkSync, copyFileSync, mkdirSync, rmSync, renameSync } from 'node:fs';
import { relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startPeerServer } from './net/server.js';

import { startDiscovery } from './net/discovery.js';
import { getLanAddresses, formatHost } from './net/addresses.js';
import { isSelfPeerUrl, localInterfaceAddresses } from './net/peer-address.js';
import { createControlServer, type ControlServerDeps } from './api.js';
import { createStatusHub } from './status-hub.js';
import { createDirectService, type DirectTransport } from './direct.js';
import { resolveDirectSaveDir } from './direct-save-path.js';
import { createWebhookNotifier } from './webhook.js';
import { createPowerGuard } from './powerguard.js';
import { execFile } from 'node:child_process';
import { createTerminalHub } from './api/terminal.js';
import { startLoopLagSampler, setProcessPerfSink } from './api/perf.js';
import { listDirectory, resolveFolderSubpath, deleteFolderEntry } from './filebrowser.js';
import { createShare, listShares, noteShareDownload, revokeShare, verifyShare } from './share.js';
import { buildStatus, type DeviceStatus, type SyncProgress, type FolderErrorStatus } from './status.js';
import { addSharedFolder, removeSharedFolder, isPeerAllowed, addKnownDevice, setKnownDeviceAddress, removeKnownDevice, addPeer, removePeer, setFolderDevices, setFolderGitignore, setGlobalSettings, acceptFolderInvitation, effectiveHolidaySource } from './devices.js';
import { createHolidayStore, DEFAULT_HOLIDAY_SOURCE } from './holidays.js';
import type { Schedule } from './schedule.js';
import { markOfferAccepted, markOfferDeclined, restoreDeclinedOffer, listOpenOffers, findPendingOffer } from './offers.js';
import { createInviteCode, parseInviteCode, revokeInviteCode } from './invite.js';
import { folderIdFor, folderIndexKey, folderIndexPath, purgeOrphanIndexFiles, type SharedFolderConfig } from './config.js';
import { resolveSharePath } from './executor.js';
import { renderSystemdUnit, renderLaunchdPlist, renderWindowsService } from './install.js';
import { createLogger } from './logger.js';
import { runUpgrade } from './upgrade.js';
import { compareVersions, stripPrerelease } from './upgrade.js';
import { consumeUpdateDoneFile, inspectPackage, isBundledRuntime, runSelfUpdate, runtimeVersion } from './selfupdate.js';
import { extractBackendPackage, localTargetTriple, runBackendSwap, sniffBackendPackage } from './backend-swap.js';
import { createUpdateChecker, downloadTarball } from './update-check.js';
import { loadOrCreateToken, daemonStatusLines, stopDaemon, listenControl, pauseDaemon, pidFilePath, describePidHolder, type PidRecord } from './daemon.js';
import { SyncSessionManager, type FolderDiffResult } from './session-manager.js';
import { formatFolderDiff } from './diff-text.js';
import { supportsWatchIgnore } from './fs-watcher.js';

/**
 * 直发不可用时的用户可见原因。离线不走这里(离线会进排队),所以这几条都是
 * 「等下去也没用」的硬原因,要说得能直接照着修。
 */
function directUnavailableText(why: 'ready' | 'offline' | 'unsupported' | 'blocked'): string {
  if (why === 'unsupported') return '对方版本不支持直发(请升级到支持 direct1 的版本)';
  if (why === 'blocked') return '对方已不在互信设备列表里,请先重新配对';
  return '设备当前离线';
}

/**
 * 目录索引里是否存在「活条目」(非墓碑)。用于启动收养标记前判断该目录是否曾同步过真实文件:
 * 有活条目 + 目录顶层为空,是「盘未挂载 / 目录被整体清空」的典型形态,此时不能贸然补标记。
 * 任何读取异常都按 false(无活条目)处理,不因诊断失败阻塞启动。
 */
function indexHasLiveEntries(configDir: string, folder: SharedFolderConfig): boolean {
  try {
    const store = openIndexStore(folderIndexPath(configDir, folderIndexKey(folder)));
    try {
      return store.listEntries().some((e) => !e.deleted);
    } finally {
      store.close();
    }
  } catch {
    return false;
  }
}

/**
 * 文件版本控制(控制 API 侧):版本目录由 executor 写入(见 snapshotVersion),
 * 这里提供列表 / 恢复 / 删除。版本文件命名 `<relPath>.syncx-v-<stamp>[.<n>]`,
 * 后缀是显式标记,恢复时据此无歧义反推原始相对路径。
 */

/** 版本文件名 → 原始共享目录内相对路径。 */
function versionOriginalPath(versionFile: string): string {
  return versionFile.replace(/\.syncx-v-[0-9a-z]+(\.[0-9]+)?$/, '');
}

/** 按 folderId 在配置里找目录条目;找不到抛错(路由层转 400)。 */
function findConfigFolder(configPath: string, folderId: string): SharedFolderConfig {
  const folder = loadConfig(configPath).sharedFolders.find((f) => folderIdFor(f) === folderId);
  if (!folder) throw new Error('folder not found');
  return folder;
}

/**
 * 递归列出版本目录下的全部版本文件(相对 versionsDir,协议 '/' 分隔)。
 * 版本文件保留了原相对路径的目录结构,所以必须递归;目录不存在视为无版本。
 */
function listVersionFiles(dir: string, prefix = ''): string[] {
  const out: string[] = [];
  try {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const e of entries) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) out.push(...listVersionFiles(join(dir, e.name), rel));
      else if (e.isFile()) out.push(rel);
    }
  } catch {
    // 目录不存在(尚无任何版本留档):视为空列表
  }
  return out;
}

/** 版本文件的定位与越界校验(join 后必须仍在 versionsDir 内)。返回绝对路径。 */
function locateVersionFile(versionsDir: string, versionFile: string): string {
  if (typeof versionFile !== 'string' || versionFile === '' || !versionFile.includes('.syncx-v-')) {
    throw new Error('invalid version file');
  }
  const abs = join(versionsDir, versionFile);
  const rel = relative(versionsDir, abs);
  if (rel.startsWith('..') || isAbsolute(rel)) throw new Error('unsafe version file');
  return abs;
}

/**
 * diff 命令:对比本机某共享目录与对端**同一个目录 id** 的内容(诊断用)。
 *
 * 走控制 API 而不是直接读本机索引库:对比需要的是**对端的**索引,只有活着的
 * daemon 才持有那条已建立的会话,索引库只说明本机自己。
 *
 * 不指定 --device 时对比该目录指派的全部设备(逐个一段报告)。
 */
async function runDiffCommand(
  args: ParsedArgs,
  configDir: string,
  config: { sharedFolders: SharedFolderConfig[] },
  selfDeviceId: string,
): Promise<void> {
  const target = args.positionals[0];
  if (!target) throw new Error('usage: syncx diff <folder-path> [--device <id>]');
  const folder = config.sharedFolders.find((f) => resolve(f.path) === resolve(target));
  if (!folder) throw new Error(`不是已配置的共享目录: ${target}`);
  const devices = args.device ? [args.device] : (folder.devices ?? []);
  if (devices.length === 0) throw new Error('该目录还没有指派任何设备,无从对比');

  // 令牌只读不建:诊断命令不该在没有 daemon 的机器上凭空创建文件
  const tokenFile = join(configDir, 'control.token');
  if (!existsSync(tokenFile)) {
    throw new Error('找不到控制令牌,syncx 似乎从未在这台机器上启动过');
  }
  const token = readFileSync(tokenFile, 'utf8').trim();
  let record: PidRecord = {};
  try {
    record = JSON.parse(readFileSync(pidFilePath(configDir), 'utf8')) as PidRecord;
  } catch {
    // pid 文件缺失/损坏:仍按默认端口试一次,连不上时下面给出可操作的提示
  }
  const port = args.controlPort ?? record.controlPort ?? 8384;

  for (const device of devices) {
    if (devices.length > 1) console.log(`===== 对端 ${device} =====`);
    const url =
      `http://127.0.0.1:${port}/api/folders/diff` +
      `?folderId=${encodeURIComponent(folderIdFor(folder))}&device=${encodeURIComponent(device)}`;
    let res: Response;
    try {
      res = await fetch(url, {
        headers: { Authorization: `Bearer ${token}` },
        // 比 daemon 等对端快照的 20s 上限再宽一点,让 daemon 自己的超时先报出来
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new Error(`连不上本机 daemon(控制端口 ${port});先执行 syncx status 确认它在运行`);
    }
    const body = (await res.json()) as FolderDiffResult | { error?: string };
    if (!res.ok) {
      throw new Error(('error' in body && body.error) || `对比失败(HTTP ${res.status})`);
    }
    for (const line of formatFolderDiff(body as FolderDiffResult, { localDeviceId: selfDeviceId })) {
      console.log(line);
    }
  }
}

/**
 * Run a command against the daemon's data directory. The lifecycle is kept
 * thin on purpose: real daemon integration tests are a later batch.
 */
export async function run(args: ParsedArgs): Promise<void> {
  // --config 指向完整配置文件路径;--config-dir 指向数据目录(取 <dir>/config.json),
  // 两者同时给出时 --config 优先;都不给则默认 ~/.syncx/config.json。
  // 身份/索引/token/回收站/版本等数据一律存放在配置文件所在目录,因此指定独立的
  // --config-dir 即可与生产实例完全隔离(dev 与生产并行跑两套,见 package.json dev 脚本)。
  const configPath =
    args.configPath ??
    (args.configDir ? join(args.configDir, 'config.json') : join(homedir(), '.syncx', 'config.json'));
  const configDir = dirname(configPath);
  // 日志实例在身份/配置加载后初始化,CLI 一次性命令(status/install/invite/join)
  // 仍用 console.log 直接打印给用户;仅 daemon 运行期用 logger 持久化。
  const logger = createLogger(args.logFile);

  // stop 必须在身份/配置初始化之前处理:对一台没跑过 syncx 的机器执行 stop
  // 不应该凭空创建身份文件、默认配置等任何东西。
  if (args.command === 'stop') {
    await stopDaemon(configDir, args.controlPort);
    return;
  }

  // pause/resume 与 stop 同理:操作运行中的 daemon,不在没跑过 syncx 的机器上创建任何文件
  if (args.command === 'pause' || args.command === 'resume') {
    await pauseDaemon(configDir, args.controlPort, args.command === 'pause');
    return;
  }

  // upgrade 不读写身份/配置数据,但「daemon 是否在跑」的探测要看 pid 文件 ——
  // 路径必须跟着 --config-dir/--config 走,数据目录隔离时提示才不会漏判。
  if (args.command === 'upgrade') {
    await runUpgrade(args.positionals[0], { log: console.log, error: console.error }, { pidFile: pidFilePath(configDir) });
    return;
  }

  const identity = loadOrCreateIdentity(configDir);
  const config = loadConfig(configPath);
  // 落盘格式闸门:必须在打开任何 index-*.db、写任何数据文件**之前**(见 docs/adr/0025)。
  // Node 与 Rust 共用同一数据目录,库里的代数高于本端支持 = 旧代码要读新结构,
  // 降级读取会静默读坏,所以宁可拒绝启动并让用户升级。
  try {
    assertFormatVersion(config);
  } catch (error) {
    if (error instanceof FormatVersionError) {
      console.error(`[fatal] ${error.message}`);
      process.exit(1);
    }
    throw error;
  }
  // 首次运行(如 dev 未指定 --config,默认 ~/.syncx/config.json):若配置文件不存在,
  // 先写出默认配置,否则下方 fs.watch 在 Windows 上对不存在的路径会同步抛出 ENOENT,
  // 未捕获将导致 daemon 进程崩溃(control server 无法监听,Web UI 代理 502/ECONNREFUSED)。
  if (!existsSync(configPath)) {
    saveConfig(configPath, config);
  }
  if (args.command === 'status') {
    for (const line of await daemonStatusLines(configDir, args.controlPort)) {
      console.log(line);
    }
    console.log(`device: ${identity.deviceId}`);
    console.log(`shared folders: ${config.sharedFolders.length}`);
    for (const f of config.sharedFolders) {
      const idx = openIndexStore(folderIndexPath(configDir, folderIdFor(f)));
      const all = idx.listEntries();
      console.log(
        `  ${f.path}: ${all.filter((e) => !e.deleted).length} files, ${all.filter((e) => e.deleted).length} tombstones`,
      );
      idx.close();
    }
    return;
  }

  // 内容对比:诊断两个设备同一目录 id 的内容差异(只读,走控制 API)
  if (args.command === 'diff') {
    await runDiffCommand(args, configDir, config, identity.deviceId);
    return;
  }

  if (args.command === 'install') {
    // 生成系统服务模板:systemd(linux)/launchd(macOS)/sc(Windows)
    const mainPath = fileURLToPath(new URL('./syncx.js', import.meta.url));
    const target = {
      executable: `${process.execPath} ${mainPath}`,
      configPath,
    };
    const template =
      process.platform === 'darwin'
        ? renderLaunchdPlist(target)
        : process.platform === 'win32'
          ? renderWindowsService(target)
          : renderSystemdUnit(target);
    console.log(template);
    return;
  }

  if (args.command === 'invite') {
    // 为已配置的共享目录生成一次性配对邀请码(对端 syncx join 使用)
    const folderPath = args.positionals[0];
    if (!folderPath) {
      throw new Error('usage: syncx invite <folder-path>');
    }
    if (!config.sharedFolders.some((f) => resolve(f.path) === resolve(folderPath))) {
      throw new Error(`该目录尚未配置为共享目录:「${folderPath}」`);
    }
    console.log(createInviteCode(identity, folderPath));
    return;
  }

  if (args.command === 'join') {
    // 接受邀请:验签 + 有效期,然后把邀请方加入共享目录白名单
    const [code, localPath] = args.positionals;
    if (!code || !localPath) {
      throw new Error('usage: syncx join <invite-code> <local-path>');
    }
    const invite = parseInviteCode(code, configDir);
    // join 是接受对端邀请的接收映射,标记 remote=true 以启用接收映射间的嵌套约束
    addSharedFolder(configPath, localPath, [invite.deviceId], undefined, true);
    console.log(`paired with device ${invite.deviceId} (invited folder ${invite.folder})`);
    console.log(`shared folder added: ${localPath}`);
    // 关系是双向的:本机已信任对方,但对方尚未把本机加入白名单,
    // 必须也让对方 join 本机生成的邀请码,否则对方会拒绝本机连接。
    const reciprocal = createInviteCode(identity, localPath);
    console.log('');
    console.log(`share this code with ${invite.deviceId} so they can whitelist you:`);
    console.log(reciprocal);
    return;
  }

  if (args.command === 'revoke') {
    // 吊销一个邀请码:加入吊销列表,已吊销的邀请码在 parseInviteCode 时会被拒绝
    const code = args.positionals[0];
    if (!code) {
      throw new Error('usage: syncx revoke <invite-code>');
    }
    revokeInviteCode(configDir, code);
    console.log(`invitation code revoked: ${code}`);
    return;
  }

  // 本地控制 API 先启动(无论是否有共享目录),让用户能在 Web UI 里添加第一个目录
  const token = loadOrCreateToken(configDir);
  const controlPort = args.controlPort ?? 8384;
  const controlHost = args.host ?? '127.0.0.1';
  // stop 命令经控制 API 触发的优雅关闭。shutdown 在下方资源全部就绪后才被赋值;
  // 就绪前收到调用(API 时机上不可能)是无操作,保证不会关到半初始化的资源。
  let triggerShutdown: () => void = () => {};

  // npm 更新检查(仅打包态):定时查 registry,发现新版本经 status 下发,Web UI 弹升级提示
  const updateChecker = isBundledRuntime() ? createUpdateChecker(runtimeVersion()) : undefined;
  updateChecker?.start();
  // 自更新结果上报:updater 在观察期(默认 2.5s)后才写结果文件,这里延时读取并记日志
  if (process.env.SYNCX_UPDATE_DONE) {
    setTimeout(() => consumeUpdateDoneFile(logger), 5_000).unref();
  }

  // 启动信息(control UI 地址 / dev 模式 / daemon started 等)统一在控制端口绑定成功后输出:
  // 绑定失败(EACCES/EADDRINUSE)时进程直接退出,不会出现 fatal 淹没在正常启动日志里的情况。
  const lanAddresses = getLanAddresses();

  // --- 启动自愈(必须在 SyncSessionManager 构造之前,此时没有任何索引句柄被持有)---
  // 1) 孤儿索引回收:删掉 configDir 下不属于当前 config 期望集合的 index-*.db。索引库是
  //    可再生缓存(最坏代价只是重扫一次),删除安全。这堵死两条此前无解的残留路径:
  //      a. 关着 daemon 直接改 config.json 删目录 → 压根不会走 markIndexForPurge;
  //      b. 进程在「登记清理」与「热重载真正删除」之间重启 → 内存登记丢失、清理意图蒸发。
  //    残留旧库在索引 key 兜回来时会被复用(旧条目/旧墓碑再次参与对账 → 成批误删对端)。
  try {
    for (const p of purgeOrphanIndexFiles(configDir, config)) {
      logger.info(`orphan index removed (not referenced by config): ${p}`);
    }
  } catch (error) {
    logger.warn(`orphan index sweep failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  // 2) 目录身份指纹收养:为升级前创建的存量目录采集共享根指纹(dev + ino)并落盘。
  //    旧版本用共享根里的 `.syncx-folder` 标记文件做同一件事,但会在用户目录里留下常驻
  //    痕迹(被 git status 报成未跟踪文件)。指纹等价且更强:换盘 / 重新挂载 / 目录被删了
  //    重建都会改变 dev/ino,而「同一个路径上换了另一块盘」标记文件根本认不出。
  //    只收养一次;目录不存在则留给下次启动。危险态(索引里有活条目但目录顶层为空,疑似
  //    未挂载/被清空)不自动收养 —— 否则把坏状态记成正常身份,保护就彻底失效了。
  //    注意 mutateConfig 内部加载的是**独立副本**,而下面构造 SyncSessionManager 用的是上面
  //    第 76 行那份快照:采集到的指纹必须同步回快照,否则 daemon 本次运行仍按「未采集」处理,
  //    退化成结构守卫(「删掉目录里最后一个文件」会被误拦)。
  const startupFolders = config.sharedFolders;
  const identityAdopted = new Set<string>();
  try {
    mutateConfig(configPath, (cfg) => {
      let changed = false;
      for (const f of cfg.sharedFolders) {
        if (f.folderIdentity) continue;
        if (!existsSync(f.path) || !statSync(f.path).isDirectory()) continue;
        if (indexHasLiveEntries(configDir, f) && readdirSync(f.path).length === 0) {
          logger.warn(
            `shared folder looks empty but its index still has entries; refusing to record its ` +
              `identity automatically: ${f.path} (确认目录内容无误后,在界面移除并重新添加该目录)`,
          );
          continue;
        }
        // 平台/文件系统不提供 inode(部分网络盘)时留空:运行期退化为结构守卫,不凭空信任
        const identity = readFolderIdentity(f.path);
        if (!identity) {
          logger.warn(`shared folder identity unavailable (no inode reported by the filesystem): ${f.path}`);
          continue;
        }
        f.folderIdentity = identity;
        for (const live of startupFolders) {
          if (live.path === f.path) live.folderIdentity = identity;
        }
        identityAdopted.add(f.path);
        changed = true;
        logger.info(`shared folder identity recorded: ${f.path} (dev=${identity.dev} ino=${identity.ino})`);
      }
      return changed;
    });
  } catch (error) {
    logger.warn(`folder identity migration failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  // 3) 共享目录内遗留元数据清理:删掉旧版写的 `.syncx-folder` 标记文件,并把旧版回收站
  //    `.syncx-trash` 的内容搬到共享目录之外(`<configDir>/trash/<目录实例 key>`)。这两样
  //    留在用户目录里都会以未跟踪文件的形式污染 git status —— 正是本次改造要解决的问题。
  //    只清理**已确认身份**的目录:没记下指纹就说明这个目录还没被信任,此时动它的内容
  //    (哪怕只是删一个标记文件)都不合适,留给下次启动。
  try {
    for (const f of config.sharedFolders) {
      if (!f.folderIdentity && !identityAdopted.has(f.path)) continue;
      if (!existsSync(f.path) || !statSync(f.path).isDirectory()) continue;
      if (removeLegacyFolderMarker(f.path)) {
        logger.info(`legacy mount marker removed from shared folder: ${f.path}`);
      }
      const { moved, failed } = migrateLegacyTrash(f.path, folderTrashPath(configDir, folderIndexKey(f)));
      if (moved > 0) logger.info(`legacy trash moved out of shared folder: ${f.path} (${moved} file(s))`);
      if (failed > 0) {
        logger.warn(`legacy trash migration incomplete, ${failed} file(s) left in ${f.path} (可手动搬运后删除该目录)`);
      }
    }
  } catch (error) {
    logger.warn(`legacy metadata cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  // 状态推送通道:Web UI 经 WS /api/events 常连,变更时收推送而不再轮询 /api/status。
  // 取快照的实现是下方控制服务 deps 里的 getStatus —— 那里才拿得到 manager。
  // 这里经闭包延迟取用(而非提前创建 deps):hub 必须先于 manager 存在(manager 需要
  // 它的 notify),而 deps 又需要 manager,先后顺序只能这样错开。箭头函数在
  // deps 初始化完成后才可能被调用(要有人连上才取快照),不存在取值窗口。
  const statusHub = createStatusHub({
    getStatus: () => controlDeps.getStatus(),
    log: (message) => logger.debug(message),
  });
  // 设备间直发服务:状态变更走同一条 WS 推送通道。它只持有收发协议与落盘,
  // 会话由 manager 注入(见下方 SessionManagerDeps.direct 与 controlDeps.direct)。
  // 直发续传要「现取一台设备的会话通道」,而 manager 在下面才创建:先留一个可回填的
  // 探针,启动阶段(还没有任何在途传输)取到 undefined 也无害。
  let directTransportFor: ((deviceId: string) => DirectTransport | undefined) | undefined;
  const direct = createDirectService({
    configDir,
    onChange: () => statusHub.notify(),
    getTransport: (deviceId) => directTransportFor?.(deviceId),
    // 直发失败只以 direct-result 回给发送端,接收端 UI 看不到错误 —— 这里是它唯一的现场。
    log: (level, message) => logger[level](message),
  });
  // 浏览器内终端:每个 WS 连接 spawn 一个本机 shell;daemon 关闭时统一收割子进程。
  const terminalHub = createTerminalHub();
  // 数据面(对端 ws)端口:控制服务先启动,绑定完成后再回填实际端口(可能避开占用)。
  let peerPort = 0;

  // 会话/目录运行期状态管理器:连接、同步通道、扫描、配置热重载、P2P 自更新全部内聚于此
  // 同步事件 Webhook 通知器:每次投递现读 config(改设置即时生效),串行队列保序,
  // 失败只 warn —— 通知是旁路,绝不允许拖垮同步。
  const webhook = createWebhookNotifier({ configPath, logger });
  // 节假日日历:每次判定现读 config(改设置免重启),缓存落 configDir 下独立文件
  // (不写 config.json —— 那个文件被 fs.watch 盯着,年度数据进它会让每次刷新触发重载)
  const holidays = createHolidayStore({
    configDir,
    autoFetch: () => loadConfig(configPath).holidayAutoFetch !== false,
    sourceTemplate: () => effectiveHolidaySource(loadConfig(configPath)),
    overrides: () => loadConfig(configPath).calendarOverrides ?? {},
    logger,
  });
  // 启动后台拉一次 + 每 24h 一次(12 月起会顺带预备下一年)。失败只留 debug 线索,
  // 离线时判定自动退化为「按星期几」,绝不因此挡住同步。
  void holidays.refresh();
  const holidayRefresh = setInterval(() => void holidays.refresh(), 24 * 60 * 60_000);
  holidayRefresh.unref?.();
  // 兜底全量扫描定时器:间隔动态取 manager.fallbackScanIntervalMs()(watcher 正常 =
  // fsWatchFallbackScanSecs,缺省 600s;watcher 不可用/被配置关闭 = 原扫描节奏),
  // watcher 降级或设置变更时经 manager 的回调重挂,即刻生效。函数声明前置:
  // manager 构造期间理论上也可能触发回调(降级),闭包引用必须在之前可解析。
  let scanTimer: NodeJS.Timeout | undefined;
  function armScanTimer(): void {
    if (scanTimer) clearInterval(scanTimer);
    scanTimer = setInterval(() => {
      void manager.runScan();
    }, manager.fallbackScanIntervalMs());
  }
  const manager = new SyncSessionManager(
    {
      identity,
      configPath,
      configDir,
      peerPort: args.port ?? 22000,
      logger,
      // 会话内的状态变更(上下线/邀请/错误/扫描结果)实时喂给 Web UI 推送通道。
      // 拓扑:cli 先建 hub(hub 只持有取快照的闭包,不依赖 manager)→ 再建 manager
      // (需要 hub 的 notify)→ 最后建控制服务(hub 由它按 upgrade 挂连接)。
      onStatusChanged: () => statusHub.notify(),
      // 同步事件外推(webhook):设置弹窗配的地址,完成/冲突/错误三类(见 webhook.ts)。
      // 通知器内部火后忘 + 串行队列,这里调用永不抛、不拖慢同步路径。
      onWebhookEvent: (ev) => webhook.notify(ev),
      // 网络恢复:立即补一轮 mDNS 广播+查询(discovery 声明在下方,闭包延迟取用,
      // 恢复事件最早也发生在首个心跳 tick,远晚于此处)。离线翻转不回调 —— mDNS
      // 由 isOnline 门控暂停,无需动作。
      onNetworkRecovered: () => discovery.kick(),
      // 节假日日历:时段规则里的「工作日/休息日」据此判定。判定路径只读内存/盘上缓存,
      // 永不触网(拉取是下面的后台动作),所以无网/拉取失败都只是数据不新鲜,不影响放行。
      holidays,
      // 扫描耗时探针与慢请求/事件循环卡顿共用同一条 perfLog 线(见 api/perf.ts),
      // 随 --log-file 持久化,Termux 等低端机排查「扫描吃掉主线程」用
      perfLog: (line) => logger.info(line),
      // watcher 降级 / fs-watch 设置变更:重挂兜底定时器让新间隔即刻生效
      onFallbackScanIntervalChanged: () => armScanTimer(),
      direct,
    },
    config.sharedFolders,
  );
  // 回填直发续传用的通道探针(见上面 createDirectService 处的说明)
  directTransportFor = (deviceId) => manager.directTransport(deviceId);
  // 文件系统监听与 git 心跳延迟到控制端口绑定成功之后启动(见下方 startFolderWatchers
  // 调用处):目录多/大时递归 fs.watch 的建立是秒级同步树遍历,不该挡在探活端口前面。
  // 无目录提示也延迟到端口绑定成功后输出(与其它启动日志同批)
  const noFoldersAtBoot = manager.folderStates.length === 0;

  // 电源守卫(仅 Windows 启用):每 60s 一次 PowerShell 探测计费联网/电池电量,
  // 命中条件经 manager.setPowerGuardReason 挂起全部目录数据面,条件解除自动恢复。
  // 设置每次探测现读 config(设置弹窗改完免重启);非 win32 时 start 是空操作。
  const powerGuard = createPowerGuard({
    exec: (script) =>
      new Promise<string>((res, rej) => {
        execFile(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
          { timeout: 10_000, windowsHide: true },
          (err, stdout) => (err ? rej(err) : res(stdout)),
        );
      }),
    getSettings: () => loadConfig(configPath),
    onStateChange: (reason) => manager.setPowerGuardReason(reason),
    logger,
  });
  powerGuard.start();

  // 控制 API 的依赖:在 peer 状态和同步进度可用后创建(deps 提到独立 const 是为了让
  // 上方的状态推送通道能取到同一份 getStatus 实现,避免两处各写一遍状态快照)。
  const controlDeps: ControlServerDeps = {
    token,
    // 数据目录:登录页令牌输入框的路径提示(control.token 位置)据此动态生成
    configDir,
    // 账号密码落盘位置:与 control.token 同一目录,0600。文件不存在即「仅令牌登录」。
    authFile: join(configDir, 'auth.json'),
    devViteUrl: args.devViteUrl,
    // dev 运行态(dev 子命令 / 源码启动)无单文件运行时可替换:所有自更新接口由路由层统一拒绝,
    // 与前端入口拦截互为纵深防御。打包形态 isBundledRuntime() 为 true,此标记即 false。
    devMode: !isBundledRuntime(),
    // stop 命令经 POST /api/shutdown 触发:与 SIGTERM 走同一条优雅关闭链路
    shutdown: () => triggerShutdown(),
    // Web UI「从对端升级」:拉取对端安装包并整包替换;重启由 api 路由响应后触发
    selfUpdate: (deviceId) => manager.upgradeFromPeer(deviceId),
    // Web UI「检查更新」:立即查一次 npm registry,返回是否有可用更新
    checkForUpdate: async () => {
      await updateChecker?.check();
      const avail = updateChecker?.available();
      return avail ? { latest: avail.latest, current: avail.current } : undefined;
    },
    // Web UI 确认后的 npm 自升级:下载官方 tgz → 校验 → updater 接管换入
    selfUpdateNpm: async () => {
      if (!isBundledRuntime()) throw new Error('本机为 dev 运行态,不支持自更新');
      let avail = updateChecker?.available();
      if (!avail) {
        // 没有缓存的可用更新时再查一次(可能刚发了新版)
        await updateChecker?.check();
        avail = updateChecker?.available();
      }
      if (!avail) throw new Error(`当前已是最新版本 ${runtimeVersion()},无需升级`);
      const tgz = await downloadTarball(avail.tarballUrl);
      await runSelfUpdate(tgz, avail.latest);
      logger.info(`self-update staged: ${runtimeVersion()} → ${avail.latest} (npm), shutting down for swap`);
      return { version: avail.latest };
    },
    // Web UI「上传安装包」第一步:只读预检,读出包内版本/后端身份供前端展示对比。
    // 后端二进制包(syncx-rs-v* / syncx-mbt-v*)走 backend-swap 的结构校验,
    // 其余一律按 npm tgz 处理(现有行为不变)。
    inspectLocalPackage: async (tgz) => {
      const stage = await sniffBackendPackage(tgz);
      if (stage) {
        // 只读预检:校验结构 + 目标平台,用后即清,不落二进制、不派发 swapper
        const pkg = await extractBackendPackage(tgz, { expectTarget: localTargetTriple() });
        rmSync(pkg.workDir, { recursive: true, force: true });
        return { backend: pkg.backend, version: pkg.version, target: pkg.target, current: runtimeVersion() };
      }
      const info = await inspectPackage(tgz);
      return { backend: 'node' as const, version: info.version, name: info.name, current: runtimeVersion() };
    },
    // Web UI「上传安装包」第二步:后端二进制包 → 跨后端换入(优雅关闭 → 拉起新二进制,
    // 健康检查不过自动回滚);npm tgz 维持原「整包替换」管线,目标版本以包内 package.json 为准。
    selfUpdateUpload: async (tgz) => {
      if (!isBundledRuntime()) throw new Error('本机为 dev 运行态,不支持自更新');
      const stage = await sniffBackendPackage(tgz);
      if (stage) {
        // dev/源码运行态、目标平台不符等拒绝理由由 decideSwapAction 在 runBackendSwap 内统一给出
        const r = await runBackendSwap(tgz, { configDir, controlPort });
        logger.info(`backend swap staged: node → ${r.backend} ${r.version} (${r.target}), shutting down for swap`);
        return { version: r.version, backend: r.backend };
      }
      const { version } = await runSelfUpdate(tgz, undefined);
      logger.info(`self-update staged: ${runtimeVersion()} → ${version} (uploaded package), shutting down for swap`);
      return { version };
    },
    // Web UI「日志」弹窗经 GET /api/logs 读取日志尾部;未设置时端点返回 ok:false
    logFile: args.logFile,
    addFolder: (path, devices, id, receiveOnly) => {
      // 参数顺序务必对齐:addSharedFolder(configPath, path, devices, id, remote, receiveOnly)。
      // 第 5 位是 remote(Web UI 添加的是本机自有目录,恒为 undefined/false),receiveOnly 在第 6 位。
      // 传错位置的后果是「接收模式」被写成 remote,而真正的 receiveOnly 永远是 false(静默失效)。
      const created = addSharedFolder(configPath, path, devices, id, undefined, receiveOnly);
      logger.info(`shared folder added: ${path}${created ? ' (auto-created)' : ''}${receiveOnly ? ' (receive-only)' : ''}`);
      // 配置已落盘:显式热重载,把新目录的同步通道立即挂载到存活会话,免去手动重启
      manager.reloadConfig();
      // 新建目录时即指派的对端,若当前在线立即推送共享邀请,免去对方再建一次目录
      const folder = loadConfig(configPath).sharedFolders.find((f) => resolve(f.path) === resolve(path));
      const fid = folder?.id ?? '';
      for (const d of devices ?? []) {
        manager.pushFolderInvitation(d, fid, fid || path);
        manager.pushFolderSyncList(d);
      }
      return created;
    },
    removeFolder: (path, opts) => {
      // 移除前先记下原指派设备:移除后要向它们重推目录清单(它们 UI 上应显示「已停止共享」)
      const folder = loadConfig(configPath).sharedFolders.find((f) => resolve(f.path) === resolve(path));
      const affected = new Set(folder?.devices ?? []);
      const purgeIndex = opts?.purgeIndex === true;
      removeSharedFolder(configPath, path, purgeIndex);
      // 索引库按「目录实例 key」(instanceId ?? folderId)命名,登记/核对都用同一口径
      const purgeKey = folder ? folderIndexKey(folder) : undefined;
      if (purgeIndex && purgeKey) {
        // daemon 仍持有索引连接时(尤其 Windows)直接 unlink 会失败,登记待热重载关闭后再删
        manager.markIndexForPurge(purgeKey);
      }
      // 显式热重载:关闭该目录的索引连接,并在此之后真正 unlink 索引库。
      // 不能只依赖 fs watcher —— daemon 持有 .db 句柄时即时删除必然失败(Windows EBUSY),
      // 唯一可靠的删除时机是 reloadConfig 里 close() 之后;少了这一步,索引库就会残留,
      // 同一 folderId 再次添加时复用旧条目/旧墓碑,把对端文件成批删掉(2026-09-15 事故根因)。
      manager.reloadConfig();
      if (purgeIndex && purgeKey) {
        // 如实汇报清理结果:残留必须能被发现,而不是打印一句「已清理」就了事
        // (残留本身已不再致命:目录实例化保证新实例打开新文件名的空库,启动孤儿回收兜底清理)
        const dbPath = folderIndexPath(configDir, purgeKey);
        if (existsSync(dbPath)) logger.warn(`index purge failed (still exists): ${dbPath}`);
        else logger.info(`index purged: ${dbPath}`);
      }
      logger.info(`shared folder removed: ${path}${purgeIndex ? ' (purge index requested)' : ''}`);
      for (const d of affected) manager.pushFolderSyncList(d);
    },
    getStatus: () => {
      // 收集已知设备 + 各目录指派,构建设备状态(含在线与所属目录)
      const config = loadConfig(configPath);
      const folderDevices = new Map<string, string[]>();
      for (const f of config.sharedFolders) {
        const fid = folderIdFor(f);
        for (const d of f.devices ?? []) {
          const list = folderDevices.get(d) ?? [];
          list.push(fid);
          folderDevices.set(d, list);
        }
      }
      const deviceIds = new Set<string>([
        ...config.knownDevices.map((d) => d.id),
        ...folderDevices.keys(),
      ]);
      // 自更新资格只认打包态 + 双方都是具体 semver:dev↔build 混跑不做跨形态更新。
      // 比较口径剥预发布后缀(见 stripPrerelease):pack:local 的时间戳构建
      // (0.4.1-20261105.1105)不算落后于同基数正式版,否则版本一致锁会把
      // 本地构建一开机就逼着升回正式版
      const selfVersion = runtimeVersion();
      const isRealVersion = (v: string | undefined): v is string =>
        !!v && v !== 'dev' && /^\d+\.\d+\.\d+/.test(v);
      const devices: DeviceStatus[] = [];
      for (const deviceId of deviceIds) {
        const link = manager.describeDevice(deviceId);
        devices.push({
          deviceId,
          online: link.online,
          url: link.url,
          // 持久化的对端地址:设备离线/重启后 outboundPeerUrls 为空时,卡片仍能展示 IP:端口
          address: config.knownDevices.find((d) => d.id === deviceId)?.address,
          hostname: link.hostname,
          // 对端宣告的运行平台:undefined=旧版本对端未发,UI 退回字母头像
          platform: link.platform,
          // 对端宣告的后端形态:undefined=旧版本对端未发,UI 不展示后端标识
          runtime: link.runtime,
          // 对端 kx 宣告的能力(含 direct1):旧版本对端缺省,UI 禁用「发送」入口
          caps: link.caps,
          folders: folderDevices.get(deviceId) ?? [],
          // 对端宣告的目录清单:undefined=旧版本对端(无法判断「已停止共享」)
          remoteFolders: link.remoteFolders,
          // 对端宣告的仍待确认的目录邀请:仅对端为新版本时非空
          remotePendingFolders: link.remotePendingFolders,
          version: link.version,
          canUpgrade:
            isRealVersion(selfVersion) &&
            isRealVersion(link.version) &&
            compareVersions(stripPrerelease(selfVersion), stripPrerelease(link.version)) < 0,
        });
      }
      const syncProgress = manager.getSyncProgress();
      const { entries, tombstones } = manager.getIndexStats();
      // 目录级同步错误:按发生时间倒序,前端展示到对应目录卡上
      const folderErrors = manager.getFolderErrors();
      // 最近中转活动(ADR-0014 遥测):本机作为枢纽转发来源设备变更给其他对端的记录
      const relayActivity = manager.getRelayActivity();
      return buildStatus(
        identity,
        config,
        { entries, tombstones },
        devices,
        syncProgress,
        // status.offers 下发 pending + declined:已忽略项在 UI 灰显供「恢复」
        listOpenOffers(configPath),
        folderErrors,
        selfVersion,
        // npm 检查到的可用更新:仅打包态有检查器,发现更高版本才非空
        updateChecker?.available(),
        relayActivity,
        // 扩展口径:目录卡冲突徽标计数 + 传输统计(采样环在 manager 内维护)
        // + 本机主机名/局域网地址(顶栏 chip;地址每次现取,网卡热插拔也能跟上)
        {
          conflictCounts: manager.folderConflictCounts(),
          gitChangeCounts: manager.folderGitChangeCounts(),
          gitUnpushedCounts: manager.folderGitUnpushedCounts(),
          traffic: manager.getTrafficStats(),
          hostname: osHostname(),
          localAddresses: getLanAddresses().map((a) => a.address),
          // peer 数据面端口(0 = 尚未监听,不上线):顶栏 chip 一并展示
          peerPort: peerPort || undefined,
          // 全局设置当前值:设置弹窗预填(historyMaxEvents 取运行期生效值,含默认兜底)
          settings: {
            maxSendKbps: config.maxSendKbps,
            versionsPerPath: config.versionsPerPath,
            historyMaxEvents: getHistoryMaxEvents(),
            // Webhook:地址回显;密钥不回传本体,只告诉 UI「已设置」
            webhookUrl: config.webhookUrl,
            webhookSecretSet: config.webhookSecret !== undefined,
            // 电源守卫设置(Windows 才有实际作用;其他平台 UI 展示但探测不启用)
            pauseOnMeteredNetwork: config.pauseOnMeteredNetwork === true,
            pauseOnLowBattery: config.pauseOnLowBattery === true,
            batteryPauseThreshold: config.batteryPauseThreshold,
            // 分享链接开关(默认关;开才允许建免登录下载链接)
            shareEnabled: config.shareEnabled === true,
            // 时段与日历:全局闸门、临时放行到期、节假日源与手动覆盖(设置弹窗预填)
            syncSchedule: config.syncSchedule,
            scheduleOverrideUntil: manager.scheduleOverrideUntilAt(),
            holidayAutoFetch: config.holidayAutoFetch !== false,
            holidaySourceUrl: effectiveHolidaySource(config),
            holidaySourceDefault: DEFAULT_HOLIDAY_SOURCE,
            calendarOverrides: config.calendarOverrides,
          },
          // 每目录此刻的时段结论(判定只在后端一份,前端只渲染;徽标与横幅共用)
          scheduleStates: manager.scheduleStates(),
          scheduleBanner: manager.scheduleBannerState(),
          calendarStatus: holidays.status(),
          // 直发只下发元数据(正文按需拉),不把文本/文件字节塞进每次状态推送
          direct: direct.snapshot(),
          // 电源守卫当前挂起原因(顶栏徽标;未挂起为 null)
          powerGuard: manager.getPowerGuardReason(),
          // 是否在网(无可用非回环接口 = 离线;无网时重连退避拉长、mDNS 暂停)
          networkOnline: manager.isNetworkOnline(),
          // 数据目录:日志弹窗等处的示例命令要跟真实目录走(--config-dir 隔离时不误导)
          configDir,
          // fs.watch 的 ignore 剪枝能力(Node 版本门槛;启动告警同源):诊断「启动暖机神慢」用
          fsWatchIgnoreSupported: supportsWatchIgnore(),
          // 附近发现的设备:过 TTL 的先剪掉;已经配对上的从列表摘除(升格成设备卡)
          discovered: (() => {
            const now = Date.now();
            for (const [id, d] of discoveredPeers) {
              if (now - d.ts > DISCOVERY_TTL_MS) discoveredPeers.delete(id);
            }
            const cfg = loadConfig(configPath);
            return [...discoveredPeers.values()]
              .filter((d) => !isPeerAllowed(d.deviceId, cfg.sharedFolders, cfg.knownDevices))
              .map((d) => ({ deviceId: d.deviceId, host: d.host, port: d.port, address: d.address, lastSeen: d.ts }));
          })(),
        },
      );
    },
    rescan: () => {
      void manager.runScan();
    },
    // 配对二维码(GET /api/paircode):deviceId + 数据面端口 + 局域网地址。
    // startPeerServer 在控制服务之后才启动,先用 0 占位,绑定完成后回填实际端口。
    pairCode: () => ({
      deviceId: identity.deviceId,
      port: peerPort,
      addresses: getLanAddresses().map((a) => a.address),
    }),
    reconnect: (deviceId) => manager.forceReconnect(deviceId),
    addDevice: (deviceId, address) => {
      // 跨网段/无 mDNS 时手动指定对方 ws:// 地址:写入 config.peers 并立即直连。
      // 同时把地址记到 knownDevices,设备离线/重启后设备卡仍能展示 IP:端口。
      let storedAddress: string | undefined;
      if (address) {
        try {
          addPeer(configPath, address);
          storedAddress = address;
        } catch (e) {
          logger.warn(`invalid peer address ignored: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      addKnownDevice(configPath, deviceId, storedAddress);
      logger.info(`known device added: ${deviceId}`);
      if (address) {
        manager.connectTo(address, {
          onRejected: (error) =>
            logger.error(`connect to ${address} failed: ${error instanceof Error ? error.message : String(error)}`),
        });
      }
      // 若对端当前已连,立即推送配对请求与既有目录共享邀请(无需等下次重连);
      // notifyPairingIntent 覆盖本机所有已把该对端列入 devices 的目录,使"先加目录后加设备"
      // 或"修复前遗留目录"也能在添加设备这一步即刻送达,不必等掉线重连。
      manager.notifyPairingIntent(deviceId);
      // knownDevices 直接改配置文件,不经过 manager 的热重载路径 —— 手动通知一次,
      // 否则新设备要等兜底重算才出现在设备卡片上
      statusHub.notify();
    },
    // 设备卡「编辑」:只改对端地址(IP/端口),设备 ID 不变。
    editDevice: (deviceId, address) => {
      // 先入 peers(内部规范化并校验),非法地址直接抛给路由,避免只写了一半配置。
      addPeer(configPath, address);
      const normalized = normalizePeerUrl(address);
      const prev = setKnownDeviceAddress(configPath, deviceId, normalized);
      // 摘掉旧地址,避免失效 IP 继续留在 peers 里被启动/热重载反复拨号。
      if (prev && prev !== normalized) {
        removePeer(configPath, prev);
      }
      manager.updatePeerAddress(deviceId, normalized);
      logger.info(`known device address updated: ${deviceId} → ${normalized}`);
      statusHub.notify();
    },
    removeDevice: (deviceId) => {
      removeKnownDevice(configPath, deviceId);
      // 连同清理持久化的对端地址(手动填的或反向发现学来的),否则移除后盘上残留、重启仍会去连
      const learnedUrl = manager.getLearnedUrl(deviceId);
      if (learnedUrl) {
        removePeer(configPath, learnedUrl);
      }
      // 断开与该设备的所有会话连接。close 回调会拆掉目录 peer;当前会话的 close 会清书签并
      // 尝试排定重连,但此时 outboundPeerUrls 已清空,scheduleReconnect 直接返回,不会重连。
      const closed = manager.forgetAndCloseSessions(deviceId);
      logger.info(
        `known device removed: ${deviceId}${closed > 0 ? ` (${closed} connection(s) closed)` : ''}`,
      );
      statusHub.notify();
    },
    setFolderDevices: (path, devices) => {
      const before = loadConfig(configPath).sharedFolders.find((f) => resolve(f.path) === resolve(path));
      const beforeDevices = new Set(before?.devices ?? []);
      setFolderDevices(configPath, path, devices);
      // 配置已落盘:显式热重载,把「指派变化」立即对账到存活会话(新增设备补挂通道、摘除设备摘通道)。
      // 不显式调用则只依赖 config watcher —— watcher 未触发/被禁用(见下方 config hot-reload disabled
      // 分支)或 fs.watch 的 filename 为 null 时,指派变更要等重连才生效(与 addFolder 同款处理)。
      manager.reloadConfig();
      logger.info(`folder devices updated: ${path}`);
      // 对本次新加入的对端,若当前在线立即推送目录共享邀请(无需等下次重连;离线由重连补推)
      const folder = manager.folderStates.find((f) => resolve(f.path) === resolve(path));
      const fid = folder ? folder.id : before?.id ?? '';
      for (const d of devices) {
        if (!beforeDevices.has(d)) {
          manager.pushFolderInvitation(d, fid, fid || path);
        }
      }
      // 指派变化(新增或摘除)都会改变本机的目录清单,向前后两批设备重推
      for (const d of new Set([...beforeDevices, ...devices])) {
        manager.pushFolderSyncList(d);
      }
      // 目录的 devices 列表直接下发在 status 里,改完立即刷新
      statusHub.notify();
    },
    setFolderUseGitignore: (path, enabled) => {
      setFolderGitignore(configPath, path, enabled);
      logger.info(`folder gitignore ${enabled ? 'enabled' : 'disabled'}: ${path}`);
      // 立即生效:重读忽略行并重建本地索引(开关切换会增减被忽略的文件集合)。
      // 配置 watcher 随后也会热重载,这里是让下一次扫描前就生效。
      manager.refreshFolderIgnoreRules(path);
      statusHub.notify();
    },
    setFolderPaused: (folderId, paused) => {
      // 落盘 + 对账存活会话 + notifyStatus 都在 manager 内完成
      manager.setFolderPaused(folderId, paused);
    },
    setFolderFilePaused: (folderId, path, paused) => {
      // 落盘 + 内存 config 同步 + notifyStatus 都在 manager 内完成(peer 闭包即时生效)
      manager.setFolderFilePaused(folderId, path, paused);
    },
    setFolderSchedule: (folderId, schedule) => {
      // 清洗(坏片段丢弃并回退「不设限」)+ 落盘 + 立即对账都在 manager 内完成
      manager.setFolderSchedule(folderId, schedule as Schedule | null);
    },
    // 临时放行:落盘到期时刻 + 立即解禁;返回值供前端显示倒计时
    setScheduleOverride: (minutes) => manager.setScheduleOverride(minutes),
    // 手动日历覆盖:写 config 后让 manager 重算(边界/挂起状态立即跟上)
    setCalendarOverride: (date, type) => manager.setCalendarOverride(date, type),
    getCalendar: (year) => ({
      year,
      days: holidays.yearDays(year) ?? {},
      overrides: loadConfig(configPath).calendarOverrides ?? {},
      fetched: holidays.status().fetched && holidays.status().year === year,
    }),
    setFolderGitSync: (folderId, mode) => {
      // 校验(非法模式 400)+ 落盘 + 内存生效都在 manager 内完成
      manager.setFolderGitSync(folderId, mode);
    },
    setFolderConflictPolicy: (folderId, policy) => {
      // 校验(非法策略 400)+ 落盘 + 内存生效都在 manager 内完成
      manager.setFolderConflictPolicy(folderId, policy);
    },
    setFolderGitStripCoAuthored: (folderId, on) => {
      // 布尔校验在路由层;落盘 + 内存生效都在 manager 内完成
      manager.setFolderGitStripCoAuthored(folderId, on);
    },
    setFolderE2E: (folderId, patch) => {
      // 口令/名单校验在 devices.setFolderE2E(错误 400 原样透出);
      // 生效后 manager 摘挂该目录全部数据通道,新入名单的盲区端即刻开始密文铺底
      manager.setFolderE2E(folderId, patch);
    },
    prioritizeTransfer: (folderId, path) => {
      // 向该目录所有在线对端 peer 转发「优先同步」标记(幂等,详见 manager)
      manager.prioritizeTransfer(folderId, path);
    },
    setFolderOnDemand: (folderId, on) => {
      manager.setFolderOnDemand(folderId, on);
    },
    setFolderOnDemandDir: (folderId, path, on) => {
      // 落盘 + 内存 config 同步 + notifyStatus 都在 manager 内完成(peer 闭包即时生效)
      manager.setFolderOnDemandDir(folderId, path, on);
    },
    listPlaceholders: (folderId) => manager.listPlaceholders(folderId),
    materializeFile: (folderId, path) => manager.materializePlaceholder(folderId, path),
    getFolderIgnoreInfo: (folderId) => manager.getFolderIgnoreInfo(folderId),
    setFolderIgnoreLines: (folderId, lines) => {
      // 落盘 .syncxignore + 规则即时生效都在 manager 内完成
      manager.setFolderIgnoreLines(folderId, lines);
    },
    testFolderIgnore: (folderId, path, draftLines) => manager.testFolderIgnore(folderId, path, draftLines),
    setGlobalSettings: (patch) => {
      // 落盘 + 按需热生效(重建通道/执行器/历史上限)都在 manager 内完成
      manager.setGlobalSettings(patch);
    },
    testWebhook: () => webhook.test(),
    setGlobalPaused: (paused) => {
      manager.setGlobalPaused(paused);
    },
    reAdoptFolderIdentity: (folderId) => {
      // 采集 + 写回 config + 清错误 + 补扫都在 manager 内完成;不可读时抛错由路由转 400
      manager.reAdoptFolderIdentity(folderId);
    },
    // 设备间直发:会话/能力检查在 manager 的 directTransport 里现取,离线或旧对端抛错给路由。
    direct: {
      snapshot: () => direct.snapshot(),
      content: (id) => direct.content(id),
      remove: (id) => direct.remove(id),
      markInboxRead: () => direct.markInboxRead(),
      reply: (id, accept, reason, saveDir) => {
        const target = direct.snapshot().pending.find((p) => p.id === id);
        const tx = target ? manager.directTransport(target.from) : undefined;
        if (!tx) throw new Error('发送方已离线或不支持直发');
        return direct.reply(id, accept, tx, reason, saveDir);
      },
      sendText: (deviceId, text) => {
        const tx = manager.directTransport(deviceId);
        if (tx) return direct.sendText(deviceId, text, tx);
        // 离线不再直接报错:交给 direct 服务排队,等对端上线自动投递。
        // 在线但版本过旧 / 已不在互信列表时要立刻说清楚,别在队列里躺到超时。
        const why = manager.directAvailability(deviceId);
        if (why === 'offline') return direct.sendText(deviceId, text);
        throw new Error(directUnavailableText(why));
      },
      replyBatch: (batchId, accept, reason, saveDir) => {
        // 一组的几条提议一定来自同一个发送方(组号由发送端每次发送生成),取第一条的会话即可。
        const first = direct.snapshot().pending.find((p) => p.batchId === batchId);
        const tx = first ? manager.directTransport(first.from) : undefined;
        if (!tx) throw new Error('发送方已离线或不支持直发');
        return direct.replyBatch(batchId, accept, tx, reason, saveDir);
      },
      sendFile: (deviceId, file, batchId) => {
        const tx = manager.directTransport(deviceId);
        if (tx) return direct.sendFile(deviceId, file, tx, batchId);
        const why = manager.directAvailability(deviceId);
        if (why === 'offline') return direct.sendFile(deviceId, file, undefined, batchId);
        throw new Error(directUnavailableText(why));
      },
      cancelQueued: (id) => direct.cancelQueued(id),
    },
    // 另存目录每次请求现读配置:热重载后新加/移除的共享目录立刻算进禁区。
    directSavePath: (input) =>
      resolveDirectSaveDir(input, {
        configDir,
        sharedFolders: loadConfig(configPath).sharedFolders.map((f) => f.path),
      }),
    // 待确认区下发 pending + declined:已忽略项灰显供「恢复」,兜住手误忽略
    getOffers: () => listOpenOffers(configPath),
    getFolderHistory: (folderId, limit, filter) => getSyncHistory(configPath, folderId, limit, filter),
    // 全局时间线:遍历配置里的目录(wire id 兜 path),逐目录取前 limit 条归并
    getGlobalHistory: (limit, filter) =>
      getGlobalSyncHistory(
        configPath,
        loadConfig(configPath).sharedFolders.map((f) => ({ id: folderIdFor(f), path: f.path })),
        limit,
        filter,
      ),
    // 同步周报:与全局时间线同一目录口径(wire id 兜 path),聚合近 7 天记录
    getWeeklyReport: () =>
      collectWeeklyReport(
        configPath,
        loadConfig(configPath).sharedFolders.map((f) => ({ id: folderIdFor(f), path: f.path })),
      ),
    clearFolderHistory: (folderId) => clearSyncHistory(configPath, folderId),
    // 冲突收件箱:列举走实时扫盘(权威口径,手动删掉的副本不会误报);处理做完
    // 追一轮扫描 —— 「保留本地版」写回原路径、两版收尾移入回收站,都改变了盘面,
    // 要沿正常同步路径广播给对端收敛。
    listFolderConflicts: (folderId) => {
      const folder = findConfigFolder(configPath, folderId);
      return listConflictCopies(folder.path);
    },
    resolveFolderConflict: (folderId, copyPath, choice) => {
      const folder = findConfigFolder(configPath, folderId);
      const key = folderIndexKey(folder);
      resolveConflictCopy(folder.path, folderTrashPath(configDir, key), folderVersionsPath(configDir, key), copyPath, choice);
      void manager.runScan();
    },
    // 冲突「查看对比」:两个本机侧(原文件 vs 副本)交给 manager 复用同一套读取/降级逻辑
    conflictFilePair: (folderId, copyPath) => manager.readConflictPair(folderId, copyPath),
    // 批量重新采集身份:一次把所有「目录不可信」的目录恢复(逐条收集结果,单条失败不连累)
    reAdoptAllIdentities: () => manager.reAdoptAllIdentities(),
    // 「Git 改动」弹窗:工作区未提交变更清单(现查 git status)+ 单文件 HEAD vs 当前
    listGitChanges: (folderId) => manager.listGitChanges(folderId),
    readGitDiff: (folderId, path) => manager.readGitDiff(folderId, path),
    // 「Git 提交历史」弹窗:提交历史一页(现跑 git log;limit/skip 供「查看更多」续读)
    listGitLog: (folderId, limit, skip) => manager.listGitLog(folderId, limit, skip),
    // 提交展开:某笔提交的文件清单 + 单文件「上一版(父提交) → 该提交」对比(现跑 git)
    listGitCommitFiles: (folderId, hash) => manager.listGitCommitFiles(folderId, hash),
    readGitCommitDiff: (folderId, hash, path, origPath) => manager.readGitCommitDiff(folderId, hash, path, origPath),
    // 「Git 推送」弹窗:未推送提交清单(现查 git)+ 单目录推送(git push,网络操作单目录持闸)
    listUnpushedByFolder: (folderId) => manager.listUnpushedByFolder(folderId),
    pushGitFolder: (folderId) => manager.pushGitFolder(folderId),
    // 一键剔除未推送提交里的 Co-Authored-By(filter-branch 重写,与推送共用互斥闸)
    stripGitCoAuthoredUnpushed: (folderId) => manager.stripGitCoAuthoredUnpushed(folderId),
    // 「自动提交失败」弹窗:现查挂起通知/退避/残留锁;删残留锁与手动重试
    getGitAutoCommitStatus: (folderId) => manager.getGitAutoCommitStatus(folderId),
    deleteGitIndexLock: (folderId) => manager.deleteGitIndexLock(folderId),
    retryGitAutoCommit: (folderId) => manager.retryGitAutoCommit(folderId),
    // 「空文件夹」弹窗:盘点 + 确认后删除(只 rmdir、不触发扫描 —— 目录不是同步实体)
    listEmptyDirs: (folderId) => manager.listEmptyDirs(folderId),
    deleteEmptyDirs: (folderId, paths) => manager.deleteEmptyDirs(folderId, paths),
    // 逐块合并写回:内容进原文件(当前内容留档),副本不动;随后触发扫描广播收敛对端
    applyConflictMerge: (folderId, copyPath, content) => {
      const folder = findConfigFolder(configPath, folderId);
      applyConflictMerge(folder.path, folderVersionsPath(configDir, folderIndexKey(folder)), copyPath, content);
      void manager.runScan();
    },
    // 一键清理:把逐字节无差异的副本移入回收站(有差异/无法判定的不碰),最后统一扫一轮
    cleanIdenticalConflicts: (folderId) => {
      const folder = findConfigFolder(configPath, folderId);
      const key = folderIndexKey(folder);
      const trash = folderTrashPath(configDir, key);
      const { conflicts } = listConflictCopies(folder.path);
      let removed = 0;
      for (const c of conflicts) {
        if (c.identical !== true) continue;
        try {
          resolveConflictCopy(folder.path, trash, undefined, c.copyPath, 'discard');
          removed += 1;
        } catch {
          /* 单条失败(竞态删除等)不影响其余,计数如实 */
        }
      }
      if (removed > 0) void manager.runScan();
      return { removed };
    },
    // 浏览器内文件管理器:列举 / 下载寻址 / 删除。全部经 filebrowser 的路径越界防护,
    // 越出共享目录根的相对路径(../、绝对路径、软链外指)一律抛 PathUnsafeError → 400。
    listFolderDirectory: (folderId, relPath, limit) => {
      const folder = findConfigFolder(configPath, folderId);
      const listing = listDirectory(folder.path, relPath, limit);
      // 单文件暂停:命中的文件行打标(前端据此显示「已暂停」与「继续同步」按钮)
      if (folder.pausedFiles?.length) {
        const paused = new Set(folder.pausedFiles);
        for (const e of listing.entries) {
          if (!e.dir && paused.has(e.path)) e.paused = true;
        }
      }
      // 选择性同步:命中按需前缀名单的目录行打标(前端据此把按钮显示为「恢复同步此目录」)
      if (folder.onDemandDirs?.length) {
        const odDirs = new Set(folder.onDemandDirs);
        for (const e of listing.entries) {
          if (e.dir && odDirs.has(e.path)) e.onDemandDir = true;
        }
      }
      // 按需同步的占位文件盘上不存在,listDirectory 天然列不到 —— 按索引补进
      // 当前层的「未下载」行(dir:false + placeholder:true,大小取索引宣告值)。
      // 拉取中途盘上已有实体(tmp 落地前一刻)时跳过,不重复出行。
      try {
        const dir = relPath ? `${relPath.replace(/\\/g, '/').replace(/\/+$/, '')}/` : '';
        const onDisk = new Set(listing.entries.map((e) => e.path));
        for (const ph of manager.listPlaceholders(folderId)) {
          if (!ph.path.startsWith(dir)) continue;
          const rest = ph.path.slice(dir.length);
          if (!rest || rest.includes('/')) continue;
          if (onDisk.has(ph.path)) continue;
          listing.entries.push({ path: ph.path, name: rest, dir: false, size: ph.size, mtime: 0, placeholder: true });
        }
      } catch {
        // 目录恰在此刻被移除:占位只是锦上添花,列不到就算了
      }
      return listing;
    },
    resolveFolderFile: (folderId, relPath) => {
      const folder = findConfigFolder(configPath, folderId);
      return resolveFolderSubpath(folder.path, relPath);
    },
    deleteFolderEntry: (folderId, relPath) => {
      const folder = findConfigFolder(configPath, folderId);
      deleteFolderEntry(folder.path, relPath);
      // 删除已改变盘面:立刻触发一轮扫描,把删除尽快作为墓碑广播给对端
      void manager.runScan();
    },
    // 回收站:目录的回收站副本在 <configDir>/trash/<indexKey>/,命名 <relPath>.<ts36>,
    // 与时间机器共用 rollback.ts 的解析/列举(那里也负责还原的搬运动作)。
    listFolderTrash: (folderId) => {
      const folder = findConfigFolder(configPath, folderId);
      const trashDir = folderTrashPath(configDir, folderIndexKey(folder));
      return listTrashRefs(trashDir)
        .map((t) => {
          let size = 0;
          try {
            size = statSync(join(trashDir, t.file)).size;
          } catch {
            // 列举与 stat 之间被清空/损坏:体积报 0,行仍在(可还原时再校验)
          }
          return { file: t.file, path: t.relPath, ts: t.ts, size };
        })
        .sort((a, b) => b.ts - a.ts);
    },
    restoreFolderTrash: (folderId, file) => {
      const folder = findConfigFolder(configPath, folderId);
      const trashDir = folderTrashPath(configDir, folderIndexKey(folder));
      const src = resolveSharePath(trashDir, file); // 越界防护(../ 与绝对路径都会抛)
      if (!existsSync(src) || !statSync(src).isFile()) throw new Error('回收站里没有这个副本');
      // file 形如 <relPath>.<ts36>(listTrashRefs 返回时保留目录层级),整体反解:
      // parsed.relPath 即完整相对路径(含原目录),与 executor.moveToTrash 的命名严格互逆
      const parsed = parseTrashName(file.replace(/\\/g, '/'));
      if (!parsed) throw new Error('回收站副本命名无法识别');
      const relPath = parsed.relPath;
      const dest = resolveSharePath(folder.path, relPath);
      if (existsSync(dest)) {
        // 同名实体已在(还原期间新建/同步来):先挪进回收站,还原动作本身可逆
        const stamp = Date.now().toString(36);
        const backup = join(trashDir, `${relPath}.${stamp}`);
        mkdirSync(dirname(backup), { recursive: true });
        renameSync(dest, backup);
      }
      mkdirSync(dirname(dest), { recursive: true });
      renameSync(src, dest);
      // 落回盘面即产生「本地新增/修改」:扫描会以新版本广播给对端
      void manager.runScan();
    },
    purgeFolderTrash: (folderId, file) => {
      const folder = findConfigFolder(configPath, folderId);
      const trashDir = folderTrashPath(configDir, folderIndexKey(folder));
      if (file === undefined || file === '') {
        rmSync(trashDir, { recursive: true, force: true });
        return;
      }
      const target = resolveSharePath(trashDir, file);
      if (!existsSync(target)) throw new Error('回收站里没有这个副本');
      rmSync(target);
    },
    // 分享链接(免登录限时下载,默认关闭;算法与持久化见 src/share.ts):
    // 签名密钥从控制令牌派生 —— 轮换 control.token 即吊销全部在外的链接。
    share: {
      enabled: () => loadConfig(configPath).shareEnabled === true,
      list: () => listShares(configPath),
      create: (folderId, p, ttlMs) => {
        if (loadConfig(configPath).shareEnabled !== true) throw new Error('分享链接未启用:请先在全局设置中打开开关');
        const folder = findConfigFolder(configPath, folderId);
        const abs = resolveFolderSubpath(folder.path, p); // 越界/非法路径抛错,路由转 400
        if (!existsSync(abs) || !statSync(abs).isFile()) throw new Error('只能分享盘上存在的文件(按需占位请先点「下载」)');
        const r = createShare(configPath, token, { folderId, path: p, ttlMs });
        logger.info(`share link created: ${folderId}/${p} (id=${r.record.id.slice(0, 8)}, ${Math.round(ttlMs / 3_600_000)}h)`);
        return { urlToken: r.urlToken, expiresAt: r.record.expiresAt };
      },
      revoke: (id) => {
        const gone = revokeShare(configPath, id);
        logger.info(`share revoked: ${gone.folderId}/${gone.path} (id=${id.slice(0, 8)})`);
      },
      verify: (urlToken) => {
        const v = verifyShare(configPath, token, urlToken);
        return v.ok ? { id: v.record.id, folderId: v.record.folderId, path: v.record.path } : undefined;
      },
      noteDownload: (id, ip) => {
        noteShareDownload(configPath, id);
        // 审计:下载即留痕(日志文件与终端可见);记录恰被撤销时只报 id
        const rec = listShares(configPath).find((s) => s.id === id);
        logger.info(`share download: ${rec ? `${rec.folderId}/${rec.path}` : id} from ${ip} (#${rec?.downloads ?? '?'})`);
      },
      reportFailure: (ip, reason) => logger.warn(`share anonymous rejected: ${reason} from ${ip}`),
    },
    // 文件版本:列出 / 恢复 / 删除。恢复 = 把旧版本拷回共享目录原路径,
    // 恢复前把当前内容也拷一份进版本目录(操作可逆),随后触发一轮扫描让恢复
    // 产生的「本地修改」尽快广播给对端。
    listFolderVersions: (folderId) => {
      const folder = findConfigFolder(configPath, folderId);
      const versionsDir = folderVersionsPath(configDir, folderIndexKey(folder));
      const versions = listVersionFiles(versionsDir)
        .map((file) => {
          const st = statSync(join(versionsDir, file));
          return { file, path: versionOriginalPath(file), size: st.size, mtime: st.mtimeMs };
        })
        .sort((a, b) => a.path.localeCompare(b.path) || a.file.localeCompare(b.file));
      return { versions };
    },
    restoreFolderVersion: (folderId, file) => {
      const folder = findConfigFolder(configPath, folderId);
      const versionsDir = folderVersionsPath(configDir, folderIndexKey(folder));
      const src = locateVersionFile(versionsDir, file);
      if (!existsSync(src) || !statSync(src).isFile()) throw new Error('version not found');
      const relPath = versionOriginalPath(file);
      const dest = resolveSharePath(folder.path, relPath);
      if (existsSync(dest) && statSync(dest).isFile()) {
        // 当前内容留档,恢复动作本身可逆
        mkdirSync(versionsDir, { recursive: true });
        const stamp = Date.now().toString(36);
        let backup = join(versionsDir, `${relPath}.syncx-v-${stamp}`);
        let n = 0;
        while (existsSync(backup)) {
          n += 1;
          backup = join(versionsDir, `${relPath}.syncx-v-${stamp}.${n}`);
        }
        copyFileSync(dest, backup);
      }
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(src, dest);
      void manager.runScan();
    },
    deleteFolderVersion: (folderId, file) => {
      const folder = findConfigFolder(configPath, folderId);
      const versionsDir = folderVersionsPath(configDir, folderIndexKey(folder));
      rmSync(locateVersionFile(versionsDir, file));
    },
    // 时间机器:读单个版本文件内容(任意两版对比)。超 1MB 只报大小,含 \0 判二进制。
    getFolderVersionContent: (folderId, file) => {
      const folder = findConfigFolder(configPath, folderId);
      const versionsDir = folderVersionsPath(configDir, folderIndexKey(folder));
      const abs = locateVersionFile(versionsDir, file);
      if (!existsSync(abs) || !statSync(abs).isFile()) return { exists: false };
      const size = statSync(abs).size;
      if (size > 1_000_000) return { exists: true, size, tooLarge: true };
      const buf = readFileSync(abs);
      if (buf.includes(0)) return { exists: true, size, binary: true };
      return { exists: true, size, text: buf.toString('utf8') };
    },
    // 时间机器:整目录回滚。证据 = 版本快照 + 回收站 + 同步记录(先 flush 攒批);
    // dryRun 出计划,执行时当前内容先进版本/回收站,回滚本身可逆。
    rollbackFolder: (folderId, targetTs, dryRun) => {
      const folder = findConfigFolder(configPath, folderId);
      const key = folderIndexKey(folder);
      const versionsDir = folderVersionsPath(configDir, key);
      const trashDir = folderTrashPath(configDir, key);
      flushSyncHistory(configPath, folderId);
      const inputs: RollbackInputs = {
        versions: listVersionRefs(versionsDir),
        trash: listTrashRefs(trashDir),
        history: getSyncHistory(configPath, folderId, Number.MAX_SAFE_INTEGER)
          .events
          .map((e) => ({ ts: e.ts, path: e.path, action: e.action })),
        current: walkCurrentFiles(folder.path),
      };
      const plan = planRollback(inputs, targetTs);
      if (dryRun) return { dryRun: true, plan };
      const result = applyRollback(plan, { root: folder.path, versionsDir, trashDir });
      void manager.runScan();
      return { dryRun: false, plan, result };
    },
    // 内容对比(诊断,只读):向对端索取同一目录 id 的索引快照并分类差异
    diffFolder: (folderId, deviceId) => manager.diffFolder(folderId, deviceId),
    // 双栏对比页:同一份只读数据再带上两侧条目清单
    compareFolder: (folderId, deviceId) => manager.compareFolder(folderId, deviceId),
    // 文件内容对比弹窗(只读)与其同步动作
    readFilePair: (folderId, deviceId, path) => manager.readFilePair(folderId, deviceId, path),
    applyFileSync: (opts) => manager.applyFileSync(opts),
    acceptOffer: (offerId, localPath, receiveOnly) => {
      // 先查再落状态:校验失败时不能把邀请标成 accepted,否则目录没建起来、
      // 卡片却已从「待确认」消失,用户失去重试入口。
      const offer = findPendingOffer(configPath, offerId);
      if (!offer) throw new Error('offer not found');
      if (offer.kind === 'folder') {
        // 接受目录邀请:把对端的 folderId 落到本机目录。
        // acceptFolderInvitation 会按 id 复用 / 按路径对齐 id / 或新建,确保接受后本机目录的
        // folderId 与对端一致,否则对端按 folderId 推送会路由不到(静默不同步)。
        if (!offer.folderId) throw new Error('folder offer missing folder id');
        acceptFolderInvitation(configPath, offer.folderId, offer.fromDeviceId, localPath, receiveOnly);
        markOfferAccepted(configPath, offerId);
        manager.sendControlTo(offer.fromDeviceId, {
          kind: 'folder-invitation-ack',
          offerId: offer.id,
          fromDeviceId: identity.deviceId,
          accepted: true,
        });
        logger.info(`accepted folder invitation ${offer.folderId} from ${offer.fromDeviceId}`);
        // 接受后目录已写入配置:显式热重载挂载同步通道,免去手动重启
        manager.reloadConfig();
      } else {
        markOfferAccepted(configPath, offerId);
        addKnownDevice(configPath, offer.fromDeviceId);
        manager.sendControlTo(offer.fromDeviceId, {
          kind: 'pairing-ack',
          offerId: offer.id,
          fromDeviceId: identity.deviceId,
          accepted: true,
        });
        logger.info(`accepted pairing request from ${offer.fromDeviceId}`);
      }
      // 确认后本机已信任该对端:升级已有会话(补建目录 peer 并反推本机共享意图),无需等重连
      manager.promoteSession(offer.fromDeviceId);
      // 待确认卡片消失 + (配对接受时)knownDevices 变化;目录分支的 reloadConfig
      // 虽已通知,但配对分支不经过它,这里统一收口
      statusHub.notify();
    },
    declineOffer: (offerId) => {
      const offer = markOfferDeclined(configPath, offerId);
      if (!offer) throw new Error('offer not found');
      // 通知对方本端已忽略;不影响其后续重推(本端按去重键不再弹)
      manager.sendControlTo(offer.fromDeviceId, {
        kind: offer.kind === 'folder' ? 'folder-invitation-ack' : 'pairing-ack',
        offerId: offer.id,
        fromDeviceId: identity.deviceId,
        accepted: false,
      });
      // 待确认项已消失,立即反推目录清单,让对方设备标签从「待对方确认」切回「已停止共享」
      if (offer.kind === 'folder') manager.pushFolderSyncList(offer.fromDeviceId);
      logger.info(`declined offer from ${offer.fromDeviceId}`);
      statusHub.notify();
    },
    restoreOffer: (offerId) => {
      const offer = restoreDeclinedOffer(configPath, offerId);
      if (!offer) throw new Error('offer not found or not declined');
      // 恢复后立即反推目录清单,让对方设备标签从「已停止共享」切回「待对方确认」
      if (offer.kind === 'folder') manager.pushFolderSyncList(offer.fromDeviceId);
      logger.info(`restored declined offer from ${offer.fromDeviceId}`);
      statusHub.notify();
    },
    // 状态推送通道:控制服务在 WS upgrade 阶段完成鉴权后把连接交给它
    statusHub,
    // 浏览器内终端(WS /api/terminal):同一条 upgrade 鉴权路径
    terminal: terminalHub,
    // 性能探针:慢请求 + 事件循环卡顿记入日志(--log-file 持久化),Termux 等低端机排查用
    perfLog: (line) => logger.info(line),
  };
  const control = createControlServer(controlDeps);
  // 绑定控制端口:失败(EACCES/EADDRINUSE 等)在 listenControl 内打印根因与修复指引后
  // 直接退出进程;成功才继续往下走,启动日志见下批输出
  await listenControl(control, controlPort, controlHost, (msg) => logger.error(msg), () =>
    describePidHolder(configDir),
  );
  // 事件循环卡顿采样:接口本身很快但 UI 依然卡时,只能是同步任务饿死主线程,
  // 这个采样器是唯一能逮住它的探针(阈值与慢请求同源,默认 300ms)
  startLoopLagSampler((line) => logger.warn(line));
  // 进程级探针落点:git 同步调用 / executor fsync 等无 deps 模块经此记 [perf] 日志
  setProcessPerfSink((line) => logger.info(line));

  // --- 端口绑定成功,输出启动信息 ---
  logger.info(`control UI (token in ${join(configDir, 'control.token')}):`);
  logger.info(`  http://${controlHost === '0.0.0.0' ? 'localhost' : controlHost}:${controlPort}`);
  if (controlHost === '0.0.0.0') {
    for (const lan of lanAddresses) {
      logger.info(`  http://${formatHost(lan.address, lan.family)}:${controlPort}`);
    }
  }
  if (args.devViteUrl) {
    logger.info(
      `dev mode: 访问 ${controlPort} 端口的页面会自动重定向到 vite dev server ${args.devViteUrl}(HMR 已启用)`,
    );
    logger.info(
      `  请用 ${args.devViteUrl} 打开 Web UI;生产构建(不带 --dev-vite)才由 ${controlPort} 端口直接提供页面`,
    );
    // dev 专属便利:免开 control.token 文件抄令牌。生产启动不打 —— 终端日志常被
    // 截图/粘进 issue,明文令牌会跟着外泄
    logger.info(`  登录令牌(control.token):${token}`);
  }
  if (noFoldersAtBoot) {
    // 无目录时 daemon 保持运行,通过 Web UI 添加目录后由热重载生效,无需重启
    logger.info('no shared folders configured; the daemon stays up and picks up folders added via the web UI');
  }

  // 记录 pid 与控制端口,供 syncx stop 定位目标(优雅关闭时删除)
  try {
    const pidRecord: PidRecord = { pid: process.pid, controlPort, backend: 'node', version: packageVersion() };
    writeFileSync(pidFilePath(configDir), JSON.stringify(pidRecord), { mode: 0o600 });
  } catch (e) {
    logger.warn(`cannot write pid file (syncx stop will fall back to signal): ${String(e)}`);
  }

  const server = startPeerServer(
    identity,
    {
      onPeerConnected(socket, remoteDeviceId, key, listenPort, caps) {
        manager.onInboundPeer(socket, remoteDeviceId, key, listenPort, caps);
      },
      onError(error) {
        logger.error(error.message);
      },
    },
    args.port ?? 22000,
  );
  peerPort = server.port;

  // mDNS 自动发现:发现对端后自动发起连接并建立会话。
  // 顺带收集「未配对」的邻居进「附近发现的设备」:已配对的不收(那是设备卡的事),
  // 首次发现立即推送一次状态,前端顶栏/设备栏就能冒出「发现新设备」。
  const DISCOVERY_TTL_MS = 3 * 60_000;
  const discoveredPeers = new Map<string, { deviceId: string; host: string; port: number; address?: string; ts: number }>();
  const discovery = startDiscovery(identity, server.port, (peer) => {
    if (manager.isPeerConnected(peer.deviceId)) return;
    // 未授权的对端(已移除,或从未添加)不主动连接。否则移除设备后 mDNS 会把它重新连回来,
    // 握手能过但 startSyncSession 判定未授权,只建控制面会话:界面显示「在线」却不同步数据,
    // 比显示离线更误导。顺带的效果:本机不再主动连接任何未添加的设备。
    const cfg = loadConfig(configPath);
    if (!isPeerAllowed(peer.deviceId, cfg.sharedFolders, cfg.knownDevices)) {
      const prev = discoveredPeers.get(peer.deviceId);
      // address 缺省时保留上一次学到的那个:别让某一次没带 rinfo 的包把已知 IP 洗掉
      discoveredPeers.set(peer.deviceId, { ...peer, address: peer.address ?? prev?.address, ts: Date.now() });
      if (!prev) statusHub.notify();
      return;
    }
    const url = `ws://${peer.host}:${peer.port}`;
    manager.connectTo(url, {
      onRejected: (error) =>
        logger.error(`connect to ${peer.deviceId} failed: ${error instanceof Error ? error.message : String(error)}`),
    });
  }, undefined, {
    // 无网门控:离线时暂停周期广播+查询(省电,移动端关 WiFi 后组播白烧电);
    // 恢复由 manager 的 onNetworkRecovered → discovery.kick() 立即补一轮
    isOnline: () => manager.isNetworkOnline(),
  });

  // 手动配置的对端(mDNS 不可用时的回退):启动时主动连接,失败仅日志
  // 去重由服务端 onPeerConnected 负责:若对端已连,服务端会关闭重复 socket
  // 自拨跳过:上一版反向发现会把「本机自己的 peer 地址」也写进 peers(自指条目),
  // 于是每次启动都自己连自己、攒一条永远只对自己说话的控制面会话。命中本机地址 +
  // 本机端口的条目直接不拨(同机不同端口的另一实例不受影响)。配置保持原样不改写。
  const selfPeerAddrs = localInterfaceAddresses();
  for (const peerUrl of config.peers) {
    if (isSelfPeerUrl(peerUrl, selfPeerAddrs, server.port)) {
      logger.info(`skipping self-referential peer address ${peerUrl}`);
      continue;
    }
    manager.connectTo(peerUrl, {
      onConnected: (remoteDeviceId) => {
        logger.debug(`outbound connected to ${remoteDeviceId} at ${peerUrl}`);
        logger.info(`connected to configured peer ${remoteDeviceId} (${peerUrl})`);
      },
      onRejected: (error) =>
        logger.error(`connect to configured peer ${peerUrl} failed: ${error instanceof Error ? error.message : String(error)}`),
    });
  }

  logger.info(`syncx daemon started (device ${identity.deviceId}, peer port ${server.port})`);
  logger.info('peer sync (ws://ip:port):');
  logger.info(`  ws://localhost:${server.port}`);
  for (const lan of lanAddresses) {
    logger.info(`  ws://${formatHost(lan.address, lan.family)}:${server.port}`);
  }

  // 文件系统监听:每个未暂停且身份校验通过的共享目录建一个递归 fs.watch,事件经防抖
  // 聚合后驱动「单目录按需重扫」(见 fs-watcher.ts)。定时全扫自此退化为兜底。
  // 故意放在控制端口绑定成功**之后**:目录多/大时递归 fs.watch 的建立是秒级同步树
  // 遍历(Linux 上要整棵走树挂 inotify),此前挡在 bind 之前,探活端口要等全部目录
  // 建完才就绪,启动脚本的健康检查按 15s 预算会在最后一秒输掉竞速。绑定先行后,
  // 探活/Web UI/peer 服务先就绪,watcher 暖机在后(暖机期间事件循环仍会被单目录的
  // fs.watch 同步卡住,外部探活预算需覆盖这段,好在这是启动期一次性代价)。
  // 仍必须在首次 armScanTimer 之前启动:启动期降级(平台不支持递归 watch)要立即
  // 反映到兜底间隔上。单元测试直接调 manager.startFolderWatchers,不经过本装配序。
  // fs-watch 的 ignore 剪枝能力(Node 版本门槛):建监听时把忽略目录(如 node_modules)
  // 整棵跳过的能力靠 fs.watch(recursive) 的 ignore 选项,需 Node 24.14+ / 25.5+ / 26+。
  // 不支持的版本不拦启动、不分支行为 —— 未知 option 键被 Node 静默忽略,等价于不剪枝,
  // 只是建监听仍按整棵树的条目数挂 inotify(Termux+proot 实测 8 目录 36s,探活空等).
  // 在这里提一回告警,把「启动要等很久」的上游原因当场点名。
  if (supportsWatchIgnore()) {
    logger.info(`fs-watch: Node ${process.versions.node} 支持 fs.watch 的 ignore 选项,忽略目录在建监听时剪掉`);
  } else {
    logger.warn(
      `fs-watch: Node ${process.versions.node} 不支持 fs.watch 的 ignore 选项(需 24.14+ / 25.5+ / 26+):` +
        '忽略目录(node_modules/.git 等)仍会被整棵挂监听,启动暖机按条目数计,期间接口可能连得上却答不出;' +
        '升级 Node 可消除本告警(功能不受影响)',
    );
  }
  manager.startFolderWatchers();
  // git 提交检测心跳:纯 git 提交只动被监听硬忽略的 .git,检测不能再依赖扫描轮
  // (兜底全扫缺省 600s);独立 5s 心跳让「本机提交 → 本机广播」稳定在秒级,
  // 节拍对齐 Rust 排空泵的 5s 节流与 MoonBit 的 GIT_CHECK_TICKS 心跳
  manager.startGitCheckTimer();

  // 本地变更检测兜底:watch 事件驱动的按需重扫为主(见上方 startFolderWatchers),
  // 定时全扫只做兜底。间隔经 manager.fallbackScanIntervalMs() 动态决定 ——
  // 集成测试用 SYNCX_SCAN_INTERVAL_MS 调快节奏(250ms,显式注入时优先);
  // 生产:watcher 正常 = fsWatchFallbackScanSecs(缺省 600s),不可用 = 5s 原节奏。
  armScanTimer();

  // 配置热重载:监听配置文件所在目录,过滤文件名命中 config.json 再触发重载。
  // 注意:**不能**直接 watch(configPath) 本身——saveConfig 用 renameSync 原子写,
  // 在 Linux 上 fs.watch 跟随的是原 inode,文件被替换后 watcher 失效、热重载不再触发
  // (这正是「运行时加目录不挂载通道」的根因)。watch 目录后 rename/创建事件会带文件名,
  // 过滤后即可靠命中。对端列表新增时本机主动连接;无需重启 daemon
  let configWatcher: import('node:fs').FSWatcher | undefined;
  const configFileName = basename(configPath);
  try {
    configWatcher = watch(dirname(configPath), (_event, filename) => {
    // 只处理目标配置文件自身的变更(同目录下的索引库/日志等变更忽略),避免无谓热重载
    if (filename !== configFileName) return;
    try {
      const newConfig = manager.reloadConfig();
      if (!newConfig) return;
      // 对端列表变更:新增对端主动连接
      const oldPeers = new Set(config.peers);
      for (const peerUrl of newConfig.peers) {
        if (!oldPeers.has(peerUrl)) {
          logger.info(`config updated: connecting to new peer ${peerUrl}`);
          if (isSelfPeerUrl(peerUrl, localInterfaceAddresses(), server.port)) {
            // 与启动路径同一道闸:自指地址不拨(旧版反向发现会把自己写进配置,热重载
            // 时会把它当"新增对端"再拨一遍)
            logger.info(`skipping self-referential peer address ${peerUrl}`);
          } else {
            manager.connectTo(peerUrl, {
              onRejected: (error) =>
                logger.error(`connect to new peer ${peerUrl} failed: ${error instanceof Error ? error.message : String(error)}`),
            });
          }
        }
      }
      // 更新内存中的配置:整体就地覆盖,而不是逐字段挑着拷 —— 新增的时段/日历字段
      // 也必须跟着热重载生效(loadConfig 每次返回含全部键的规范化对象,被删掉的设置会以
      // undefined 覆盖掉旧值,不会残留)。config 是 const,故用 Object.assign 而非重新赋值。
      Object.assign(config, newConfig);
      // 手改的 fs-watch 字段可能改变兜底扫描间隔:重挂定时器即刻生效(没变则原样重挂)
      armScanTimer();
    } catch (error) {
      logger.error(`config reload failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  } catch (err) {
    // Windows 上对不存在/不可达路径 fs.watch 会同步抛错;上游已确保配置文件存在,
    // 此处仅作兜底,避免热重载初始化失败拖垮整个 daemon(control server 仍可正常服务)。
    logger.warn(`config hot-reload disabled (cannot watch ${configPath}): ${String(err)}`);
  }

  await new Promise<void>((resolve) => {
const shutdown = (): void => {
    clearInterval(scanTimer);
    powerGuard.stop();
    clearInterval(holidayRefresh);
    updateChecker?.stop();
    configWatcher?.close();
    // 重连定时器、peer socket、目录索引库的清理在 manager 内完成
    manager.close();
    direct.close();
    // 浏览器内终端的 shell 子进程一并收割,不留孤儿进程
    terminalHub.close();
    // 状态推送连接先于控制端口关闭:否则浏览器会以为通道还活着,一直等推送而不重连
    statusHub.close();
    control.close();
    discovery.close();
    server.close();
    // pid 文件:优雅退出即移除,残留的 pid 文件会让 syncx stop 走「stale」分支
    try {
      unlinkSync(pidFilePath(configDir));
    } catch {
      // 已不存在或删除失败:stop 侧有 stale 检测兜底
    }
    // 显式退出,确保所有 handle 关闭后进程立即结束
    process.exit(0);
  };
    // 资源全部就绪,stop 命令经控制 API 触发的关闭从这里开始生效
    triggerShutdown = shutdown;
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  });
}
