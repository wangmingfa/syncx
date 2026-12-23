import { existsSync, mkdirSync, statSync } from 'node:fs';
import { resolve, isAbsolute, sep, dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { loadConfig, saveConfig, mutateConfig, normalizePeerUrl, DEFAULT_CONFIG, folderIdFor, folderIndexKey, generateFolderInstanceId, purgeFolderIndex, isGitSyncMode, isConflictPolicy, type Config, type FolderIdentity, type GitCommitPendingRecord, type GitDeferredMirrorRecord, type SharedFolderConfig, type DeviceConfig, type GitSyncMode, type ConflictPolicy } from './config.js';
import { normalizeSchedule, SCHEDULE_MAX_RULES, SCHEDULE_MAX_WINDOWS, type Schedule } from './schedule.js';
import { DEFAULT_HOLIDAY_SOURCE, isRealDateKey, type CalendarOverrides, type DayType } from './holidays.js';
import { readFolderIdentity } from './folder-identity.js';
import { deriveE2EKey } from './e2e.js';

/**
 * 共享目录黑名单:平台相关。
 * - Unix:系统根目录与 /home/<user> 下的隐私目录(SSH/GPG/云/K8s 凭证等)。
 *   早期实现只写了 `/` 开头的 Unix 路径,在 Windows 上 resolve 出来是 `C:\Users\...`,
 *   正则永不命中 → 隐私目录可被直接加为共享(泄私钥)。这里补上 Windows 专属规则。
 * - 用 `(\/|$)` / `(\\|$)` 收尾而非 `\b`:`\b` 在 `.ssh` 与 `2` 之间不构成边界,
 *   会让 `.ssh2` 这类变体名绕过。
 */
function buildForbiddenPatterns(): RegExp[] {
  const patterns: RegExp[] = [
    /^\/(etc|usr|bin|sbin|boot|dev|proc|sys|lib|lib64|opt|root)(\/|$)/i,
    // /var 下禁止共享系统目录,但放行临时目录:macOS 的 os.tmpdir() 就是 /var/folders/...,
    // POSIX 另有 /var/tmp。否则在 macOS 上用临时目录建出来的路径会被误判为非法(测试全挂)。
    // 负向先行断言: /var 及 /var/<段> 照禁,仅豁免 folders / tmp 这两个段(及其子树)。
    /^\/var(?:\/(?!(?:folders|tmp)(?:\/|$))|$)/i,
    /^\/home\/[^/]+\/(\.ssh|\.ssh2|\.gnupg|\.config|\.local|\.cache|\.aws|\.kube|\.docker|\.docker\.cfg|AppData)(\/|$)/i,
  ];
  if (process.platform === 'win32') {
    // 只禁具体隐私子目录,不要禁整棵 AppData(否则 AppData\Local\Temp 等良性目录会被误伤)。
    // 隐私目录既可能直接位于用户主目录,也可能位于 AppData\Roaming|Local|LocalLow 下。
    const privDirs =
      '(\\.ssh|\\.ssh2|\\.gnupg|\\.config|\\.local|\\.cache|\\.aws|\\.kube|\\.docker|\\.docker\\.cfg)';
    patterns.push(
      // 用户主目录下:C:\Users\<user>\.ssh 等
      new RegExp(`^[A-Za-z]:\\\\Users\\\\[^\\\\]+\\\\${privDirs}(\\\\|$)`, 'i'),
      // AppData 三个已知作用域下的隐私目录:C:\Users\<user>\AppData\Roaming\.ssh 等
      new RegExp(
        `^[A-Za-z]:\\\\Users\\\\[^\\\\]+\\\\AppData\\\\(Roaming|Local|LocalLow)\\\\${privDirs}(\\\\|$)`,
        'i',
      ),
      // 系统目录(驱动盘符任意)
      /^[A-Za-z]:\\(Windows|ProgramData|Program Files|Program Files \(x86\)|Boot|Recovery)(\\|$)/i,
    );
  }
  return patterns;
}

const FORBIDDEN_PATTERNS = buildForbiddenPatterns();

/** 本机平台的中文名,用在路径类报错里,让用户一眼看出「本机是哪个平台」。 */
function platformLabel(): string {
  switch (process.platform) {
    case 'win32':
      return 'Windows';
    case 'darwin':
      return 'macOS';
    default:
      return 'Linux';
  }
}

/** 按本机平台给一个真实可用的绝对路径示例(比写死 /home/me 更有指引性)。 */
function localPathExample(): string {
  return process.platform === 'win32' ? 'F:\\shared\\docs' : join(homedir(), 'Documents');
}

/** Windows 盘符路径(F:\x / F:/x)—— 只在 Windows 上算绝对路径。 */
const WINDOWS_DRIVE_PATH = /^[A-Za-z]:[\\/]/;

/**
 * 「不是本机绝对路径」的友好报错。
 *
 * 最高频的踩坑:在 macOS / Linux 上填了 Windows 盘符路径(如 `F:\shared\docs`)——
 * POSIX 的 isAbsolute() 对它恒为 false,原来的英文报错完全没说清「本机」「该填什么」。
 * 这里把最常见的两种情况分开说,并点明「共享目录永远指本机目录」这条设计前提。
 */
function absolutePathError(input: string): Error {
  const head =
    process.platform !== 'win32' && WINDOWS_DRIVE_PATH.test(input)
      ? `「${input}」是 Windows 盘符路径,本机是 ${platformLabel()},不认这种写法`
      : `「${input}」不是本机绝对路径`;
  return new Error(
    `${head}。共享目录只能填本机目录(每台设备各填各的,不填其它设备的路径),如 ${localPathExample()}`,
  );
}

/**
 * 校验共享目录路径:必须是绝对路径,不得指向系统敏感目录或用户隐私目录。
 * 相对路径会被 resolve 到当前工作目录,这通常不是用户想要的。
 */
function validateFolderPath(path: string): void {
  if (!path || typeof path !== 'string') {
    throw new Error('请填写共享目录路径');
  }
  if (!isAbsolute(path)) {
    throw absolutePathError(path);
  }
  const resolved = resolve(path);
  for (const pattern of FORBIDDEN_PATTERNS) {
    if (pattern.test(resolved)) {
      throw new Error(`该目录不允许作为共享目录(系统目录或用户隐私目录,如 .ssh):「${resolved}」`);
    }
  }
}

/** 列出共享目录配置(已配对设备包含在每条记录的 devices 中)。 */
export function listDevices(configPath: string): SharedFolderConfig[] {
  return loadConfig(configPath).sharedFolders;
}

/** 生成一个稳定的短目录标识(跨设备同步时两边须配置同一 id 才能对上)。 */
export function generateFolderId(): string {
  return randomBytes(6).toString('hex');
}

/**
 * 添加一个共享目录;目录已存在则合并其设备列表。
 * id 缺省时自动生成;跨设备同步场景下可显式传入对方机器的同一目录 id。
 * 目录不存在时自动创建(mkdir -p 语义,Web UI 里填「打算新建」的路径是合法用法);
 * 路径已存在但不是目录(文件/符号链接指向文件)则报错。
 * 返回是否执行了自动创建(供 API 提示用户)。
 */
/**
 * 在已加载的 config 上追加/合并一个共享目录(被 addSharedFolder 与 acceptFolderInvitation 复用)。
 * 不做磁盘 IO,只在内存 config 上原地修改;由调用方负责持锁与落盘。
 * @param identity 调用方已采集的共享根身份指纹(见 folder-identity.ts)。此处**刻意不做
 *   磁盘 IO** —— stat 放在 config 临界区外,临界区保持微秒级;采集不到(平台不提供 inode)
 *   则留空,运行期退化为「结构守卫」而不会凭空信任。
 * 返回是否新建了共享条目(区分「目录已存在仅合并设备」与「新增条目」)。
 */
function addSharedFolderTo(
  config: Config,
  resolved: string,
  devices: string[],
  id: string | undefined,
  remote: boolean,
  receiveOnly: boolean,
  identity?: FolderIdentity,
): boolean {
  // 任意两个共享目录之间都不允许物理嵌套(本机自有 / 接收映射同等对待):
  // 嵌套会让同一批文件同时参与两份独立的索引与版本向量,产生重复订阅(fan-in)与同步歧义;
  // 共享是双向的,本机侧嵌套在对方设备上即表现为接收映射嵌套,故统一禁止,不区分来源。
  for (const f of config.sharedFolders) {
    const ep = resolve(f.path);
    if (ep === resolved) continue; // 完全重复交给下方去重合并,不在此报错
    if (resolved.startsWith(ep + sep) || ep.startsWith(resolved + sep)) {
      throw new Error(
        `共享目录之间不能互相嵌套:「${resolved}」与「${ep}」存在包含关系(任一方向都不允许)`,
      );
    }
  }
  // 用归一化后的路径做去重(对已有条目也先 resolve 比对),等价写法(/a/b、/a/b/、/A/b)都落到同一条目
  const existing = config.sharedFolders.find((f) => resolve(f.path) === resolved);
  if (existing) {
    // 路径相同:合并设备列表。但若调用方显式传入的 id 与既有目录 id 不一致,说明意图是
    // 「同路径、不同目录 id」——这是矛盾:会让 wire 按 id 路由错乱、或两条同 id 目录共享索引库
    // (版本向量交叉写、session-manager 按 folderId 建索引后者覆盖前者 → 一条目录静默失效)。
    // 直接拒绝,让调用方改用既有 id 或另选路径。
    if (id !== undefined && folderIdFor(existing) !== id) {
      throw new Error(
        `「${resolved}」已经是共享目录(目录 ID 为 ${folderIdFor(existing)}),` +
          `不能在同一路径上改用另一个目录 ID(${id})`,
      );
    }
    existing.devices = [...new Set([...existing.devices, ...devices])];
    return false;
  }
  // 新目录:folderId(= 显式 id 或自动生成)在本机必须唯一。否则两个不同 path 共享同一 folderId
  // 会打开同一个索引库文件(索引按 folderId 哈希命名),版本向量互相污染;且 session-manager 按
  // folderId 建 Map 时后者覆盖前者,导致其中一条目录静默不参与同步且无任何报错。
  const finalId = id ?? generateFolderId();
  if (config.sharedFolders.some((f) => folderIdFor(f) === finalId)) {
    throw new Error(`目录 ID「${finalId}」已被另一个共享目录占用`);
  }
  config.sharedFolders.push({
    path: resolved,
    devices,
    id: finalId,
    remote,
    receiveOnly: receiveOnly === true,
    // 新条目 = 新目录实例:索引库按 instanceId 命名,使「索引寿命 = 目录实例寿命」。
    // 于是「移除后重加」「folderId 兜回来复用」都只会打开全新的空索引,结构上不可能
    // 继承上一轮的旧条目/旧墓碑(否则会把磁盘上已不存在的旧条目当删除广播出去)。
    instanceId: generateFolderInstanceId(),
    // 身份指纹由调用方采集后传入(此处不做磁盘 IO);采不到则留空,运行期走结构守卫。
    folderIdentity: identity,
  });
  return true;
}

/**
 * 添加一个共享目录;目录已存在则合并其设备列表。
 * id 缺省时自动生成;跨设备同步场景下可显式传入对方机器的同一目录 id。
 * 目录不存在时自动创建(mkdir -p 语义,Web UI 里填「打算新建」的路径是合法用法);
 * 路径已存在但不是目录(文件/符号链接指向文件)则报错。
 * 返回是否执行了目录自动创建(供 API 提示用户)。
 */
export function addSharedFolder(
  configPath: string,
  path: string,
  devices: string[],
  id?: string,
  remote?: boolean,
  receiveOnly?: boolean,
): boolean {
  // 归一化前先拒绝相对路径:resolve 会把相对路径拼到 cwd 变成绝对路径,绕过 isAbsolute 校验,
  // 导致此前「rejects a relative path」的语义失效。必须在 resolve 之前判定。
  if (!isAbsolute(path)) {
    throw absolutePathError(path);
  }
  // 归一化:尾斜杠、大小写(Windows)、./ 段等写法差异都收敛为同一个绝对路径,
  // 避免同一物理目录因输入字符串不同而被登记成两个共享条目(导致双扫双同步、设备去重失效)。
  const resolved = resolve(path);
  validateFolderPath(resolved);
  let created = false;
  if (existsSync(resolved)) {
    if (!statSync(resolved).isDirectory()) {
      throw new Error(`该路径已存在,但不是目录(无法作为共享目录):「${resolved}」`);
    }
  } else {
    mkdirSync(resolved, { recursive: true });
    created = true;
  }
  // 采集共享根身份指纹(dev + ino):运行期据此区分「盘未挂载/目录被换掉」与「用户确实
  // 删光了文件」。刻意**不往共享目录里写任何文件** —— 标记文件那种做法会在用户目录里留下
  // 常驻痕迹,并被 git status 报成未跟踪文件。
  const identity = readFolderIdentity(resolved);
  // 目录落盘与校验在锁外完成;共享条目登记放进 mutateConfig 临界区,保证
  // load→改→save 原子,避免 daemon 与 CLI 并发改配置时后写覆盖前写。
  mutateConfig(configPath, (config) => {
    addSharedFolderTo(config, resolved, devices, id, remote ?? false, receiveOnly === true, identity ?? undefined);
  });
  return created;
}

/**
 * 接受目录共享邀请:把对端的 folderId 落到本机某个共享目录。
 *
 * 三种情况:
 * 1. 本机已有同 folderId 的目录 → 直接复用,把对端并入其设备列表(id 天然一致)。
 * 2. 本机无同 id 目录、但用户填的路径已是一个(不同 id 的)共享目录 → 把该目录的 id
 *    对齐成对方的 folderId(否则对端按 folderId 推送会找不到本机目录,静默不同步)。
 *    前置:该 folderId 不能被另一条「不同路径」的目录占用,否则拒绝。
 * 3. 全新路径 → 创建新目录,id 取对方的 folderId(走 addSharedFolder 的统一校验)。
 *
 * 之所以不简单地用 addSharedFolder(path, [peer], folderId) 复用其「按 path 合并」分支,
 * 是因为那个分支会保留既有目录的旧 id,导致 wire 路由的 folderId 与实际存储 id 不一致
 * (#3:静默不同步)。这里显式对齐 id,保证接受邀请后一定能按对端 folderId 收到推送。
 */
export function acceptFolderInvitation(
  configPath: string,
  folderId: string,
  deviceId: string,
  localPath?: string,
  receiveOnly?: boolean,
): void {
  mutateConfig(configPath, (config) => {
    // 1) 同 folderId 复用
    const byId = config.sharedFolders.find((f) => folderIdFor(f) === folderId);
    if (byId) {
      byId.devices = [...new Set([...byId.devices, deviceId])];
      if (receiveOnly) byId.receiveOnly = true;
      return;
    }
    const target = localPath?.trim();
    if (!target) {
      throw new Error('请填写本机落地目录,用于接受这个共享邀请');
    }
    if (!isAbsolute(target)) {
      throw absolutePathError(target);
    }
    const resolved = resolve(target);
    validateFolderPath(resolved);
    // 2) 同路径、不同 id → 对齐 id
    const byPath = config.sharedFolders.find((f) => resolve(f.path) === resolved);
    if (byPath) {
      if (config.sharedFolders.some((f) => f !== byPath && folderIdFor(f) === folderId)) {
        throw new Error(`目录 ID「${folderId}」已被另一个共享目录占用`);
      }
      byPath.id = folderId;
      byPath.devices = [...new Set([...byPath.devices, deviceId])];
      byPath.remote = true;
      if (receiveOnly) byPath.receiveOnly = true;
      return;
    }
    // 3) 全新路径:自动创建目录(与 addSharedFolder 的「自动创建」承诺一致)并采集身份指纹,
    //    再复用 addSharedFolderTo 统一校验(嵌套 / folderId 唯一)。
    //    注意此处只对**新实例**采集:新实例索引为空,扫描不会产生任何墓碑,采集是安全的;
    //    而 case 1/2 命中的是既有实例(索引非空),若目录处于「未挂载/被换掉」的坏状态,
    //    贸然采集就把坏状态当成正常身份记了下来 —— 那种情况留给用户在界面上「移除并重新添加」。
    if (!existsSync(resolved)) {
      mkdirSync(resolved, { recursive: true });
    }
    const identity = readFolderIdentity(resolved);
    addSharedFolderTo(config, resolved, [deviceId], folderId, true, receiveOnly === true, identity ?? undefined);
  });
}

/** 精确设置某目录的设备列表(用于按目录多选设备的提交)。 */
export function setFolderDevices(configPath: string, path: string, devices: string[]): void {
  mutateConfig(configPath, (config) => {
    const existing = config.sharedFolders.find((f) => resolve(f.path) === resolve(path));
    if (!existing) throw new Error(`该目录尚未配置为共享目录:「${path}」`);
    existing.devices = [...new Set(devices)];
  });
}

/** 设置某目录是否遵循 .gitignore 忽略规则(目录卡片上的开关;缺省 true)。 */
export function setFolderGitignore(configPath: string, path: string, enabled: boolean): void {
  mutateConfig(configPath, (config) => {
    const existing = config.sharedFolders.find((f) => resolve(f.path) === resolve(path));
    if (!existing) throw new Error(`该目录尚未配置为共享目录:「${path}」`);
    existing.useGitignore = enabled;
  });
}

/** 设置某共享目录是否暂停同步(目录卡片开关;按 folderId 定位,id 缺省回退 path)。 */
export function setFolderPaused(configPath: string, folderId: string, paused: boolean): void {
  mutateConfig(configPath, (config) => {
    const existing = config.sharedFolders.find((f) => folderIdFor(f) === folderId);
    if (!existing) throw new Error(`未找到共享目录:「${folderId}」`);
    existing.paused = paused;
  });
}

/** 设置全局暂停同步(所有目录一起停摆;各目录自己的 paused 独立保留,恢复全局后仍生效)。 */
export function setGlobalPaused(configPath: string, paused: boolean): void {
  mutateConfig(configPath, (config) => {
    config.paused = paused;
  });
}

/** 设置某目录的同步时段(目录设置弹窗;按 folderId 定位,id 缺省回退 path)。空串 = 清除(全天同步)。 */
export function setFolderSchedule(configPath: string, folderId: string, schedule: Schedule | null): void {
  const normalized = normalizeSchedule(schedule);
  mutateConfig(configPath, (config) => {
    const existing = config.sharedFolders.find((f) => folderIdFor(f) === folderId);
    if (!existing) throw new Error(`未找到共享目录:「${folderId}」`);
    existing.schedule = normalized;
  });
}

/**
 * 设置某目录的 git 提交同步模式(目录设置弹窗;按 folderId 定位)。
 * 'off' 存成 undefined 而非字面量:与「旧配置从未设置过该字段」保持同一种形态,
 * 避免关一次开关后 config.json 里永久留一条 'off'。
 *
 * 同时清空 gitLastCommitHash 与两份待投递台账:改模式一律按「重新启用」处理,下一轮扫描从当前
 * HEAD 重新起基线。否则 full→off→full 之间用户自己 commit 的那几次会在重新开启瞬间被
 * 成批补广播出去;而旧的中继会在模式已不是 full 之后继续外发。
 */
export function setFolderGitSync(configPath: string, folderId: string, mode: GitSyncMode): void {
  if (!isGitSyncMode(mode)) {
    throw new Error(`git 同步模式应为 off / send / receive / full:「${String(mode)}」`);
  }
  mutateConfig(configPath, (config) => {
    const existing = config.sharedFolders.find((f) => folderIdFor(f) === folderId);
    if (!existing) throw new Error(`未找到共享目录:「${folderId}」`);
    existing.gitSync = mode === 'off' ? undefined : mode;
    existing.gitLastCommitHash = undefined;
    existing.gitRelayPending = undefined;
    existing.gitBroadcastPending = undefined;
    existing.gitDeferredMirror = undefined;
  });
}

/**
 * 设置某目录的冲突自动处理策略(目录设置弹窗;按 folderId 定位)。
 * 'keep-both' 存成 undefined 而非字面量:与「旧配置从未设置过该字段」保持同一种形态,
 * 且默认语义(保留双方 = 现行为)由代码缺省承载,配置里不留守迹。
 */
export function setFolderConflictPolicy(configPath: string, folderId: string, policy: ConflictPolicy): void {
  if (!isConflictPolicy(policy)) {
    throw new Error(`冲突策略应为 keep-both / newest-wins / local-wins:「${String(policy)}」`);
  }
  mutateConfig(configPath, (config) => {
    const existing = config.sharedFolders.find((f) => folderIdFor(f) === folderId);
    if (!existing) throw new Error(`未找到共享目录:「${folderId}」`);
    existing.conflictPolicy = policy === 'keep-both' ? undefined : policy;
  });
}

/**
 * 设置某目录镜像提交时是否剔除 Co-Authored-By 尾注(目录设置弹窗;按 folderId 定位)。
 * false 存成 undefined 而非字面量:与 onDemand 同款「默认语义由代码缺省承载」,
 * 配置里不留关闭态的痕迹。
 */
export function setFolderGitStripCoAuthored(configPath: string, folderId: string, on: boolean): void {
  mutateConfig(configPath, (config) => {
    const existing = config.sharedFolders.find((f) => folderIdFor(f) === folderId);
    if (!existing) throw new Error(`未找到共享目录:「${folderId}」`);
    existing.gitStripCoAuthored = on ? true : undefined;
  });
}

/**
 * 设置某目录的按需同步开关(稀疏文件,目录设置弹窗;按 folderId 定位)。
 * false 存成 undefined 而非字面量:与 conflictPolicy 同款「默认语义由代码缺省承载」,
 * 配置里不留关闭态的痕迹。
 */
export function setFolderOnDemand(configPath: string, folderId: string, onDemand: boolean): void {
  mutateConfig(configPath, (config) => {
    const existing = config.sharedFolders.find((f) => folderIdFor(f) === folderId);
    if (!existing) throw new Error(`未找到共享目录:「${folderId}」`);
    existing.onDemand = onDemand ? true : undefined;
  });
}

/**
 * 选择性同步:把某子目录加入/移出目录的按需前缀名单(onDemandDirs)。路径归一为
 * '/' 分隔、去尾斜杠并去重;列表清空存成 undefined(缺省承载默认语义,同 onDemand)。
 * 占位化本身在 peer 侧经 getOnDemand(path) 现读生效,这里只管持久化。
 */
export function setFolderOnDemandDir(
  configPath: string,
  folderId: string,
  relPath: string,
  on: boolean,
): void {
  const norm = relPath.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!norm) throw new Error('path is required');
  mutateConfig(configPath, (config) => {
    const existing = config.sharedFolders.find((f) => folderIdFor(f) === folderId);
    if (!existing) throw new Error(`未找到共享目录:「${folderId}」`);
    const current = existing.onDemandDirs ?? [];
    const next = on ? Array.from(new Set([...current, norm])) : current.filter((p) => p !== norm);
    existing.onDemandDirs = next.length > 0 ? next : undefined;
  });
}

/**
 * 单文件暂停:把某路径加入/移出目录的冻结名单(pausedFiles)。路径归一为 '/'
 * 分隔并去重;列表清空存成 undefined(缺省承载默认语义,同 onDemand)。
 * 冻结本身在同步两侧生效(peer.isPausedPath 与 session-manager 的扫描闸门),
 * 这里只管持久化。
 */
export function setFolderPausedFile(configPath: string, folderId: string, relPath: string, paused: boolean): void {
  const norm = relPath.replace(/\\/g, '/');
  mutateConfig(configPath, (config) => {
    const existing = config.sharedFolders.find((f) => folderIdFor(f) === folderId);
    if (!existing) throw new Error(`未找到共享目录:「${folderId}」`);
    const current = existing.pausedFiles ?? [];
    const next = paused
      ? Array.from(new Set([...current, norm]))
      : current.filter((p) => p !== norm);
    existing.pausedFiles = next.length > 0 ? next : undefined;
  });
}

/**
 * 设置某目录的端到端加密口令与不可信节点名单(目录设置弹窗;按 folderId 定位)。
 * patch 语义与全局设置同款:键出现才改。
 *  - passphrase:新口令(≥4 字符)→ scrypt 派生新密钥;null/'' → 清除密钥**并连带清空名单**
 *    (没密钥的名单是死配置,留着只会在下次误设口令时突然生效);键不出现 → 保持已存密钥。
 *  - untrusted:必须都在该目录 devices 里(否则 400 提示先共享),去重去空;
 *    null → 清空名单。非空名单要求已有口令(同一次提交里带了新口令也算)。
 */
export interface FolderE2EPatch {
  passphrase?: string | null;
  untrusted?: string[] | null;
}

export function setFolderE2E(configPath: string, folderId: string, patch: FolderE2EPatch): void {
  mutateConfig(configPath, (config) => {
    const existing = config.sharedFolders.find((f) => folderIdFor(f) === folderId);
    if (!existing) throw new Error(`未找到共享目录:「${folderId}」`);
    if ('passphrase' in patch) {
      const p = patch.passphrase;
      if (p === null || p === '') {
        existing.e2eKey = undefined;
        existing.e2eUntrusted = undefined;
      } else {
        if (typeof p !== 'string' || p.length < 4 || p.length > 512) {
          throw new Error('端到端口令长度应为 4–512 字符');
        }
        existing.e2eKey = deriveE2EKey(p);
      }
    }
    if ('untrusted' in patch) {
      const list = patch.untrusted;
      if (list === null || list === undefined) {
        existing.e2eUntrusted = undefined;
      } else {
        if (!existing.e2eKey) throw new Error('请先设置端到端口令,再标记不可信节点');
        const ids = [...new Set(list.map((s) => String(s).trim()).filter((s) => s !== ''))];
        if (ids.length > 100) throw new Error('不可信节点过多(上限 100)');
        for (const id of ids) {
          if (!existing.devices.includes(id)) throw new Error(`设备尚未共享该目录,不能标记为不可信:「${id}」`);
        }
        existing.e2eUntrusted = ids.length > 0 ? ids : undefined;
      }
    }
  });
}

/**
 * 记录某目录最近一次观测到的 HEAD 提交哈希(仅本机状态,不代表用户意图)。
 * 与 gitSync 分开成两个函数:这个由扫描循环在每次检出提交后高频调用,不碰模式。
 */
export function setFolderGitLastCommitHash(configPath: string, folderId: string, hash: string): void {
  mutateConfig(configPath, (config) => {
    const existing = config.sharedFolders.find((f) => folderIdFor(f) === folderId);
    if (!existing) return false; // 目录已被移除:无需为它补写状态
    if (existing.gitLastCommitHash === hash) return false; // 未变则不落盘,避免无谓重写
    existing.gitLastCommitHash = hash;
  });
}

/**
 * 记录/清除某目录待中继的远端提交通知(仅本机状态,不代表用户意图)。
 * 与 gitLastCommitHash 分开成两个函数:基线每轮扫描都写,中继台账只在挂起和投完时各写一次。
 * undefined = 清除(全部回执 / 不再共享给任何目标 / gitSync 改档 / 目录已被移除)。
 */
export function setFolderGitRelayPending(
  configPath: string,
  folderId: string,
  record: GitCommitPendingRecord | undefined,
): void {
  mutateConfig(configPath, (config) => {
    const existing = config.sharedFolders.find((f) => folderIdFor(f) === folderId);
    if (!existing) return false; // 目录已被移除:不用为它写状态
    if (record === undefined && existing.gitRelayPending === undefined) return false; // 已投完:库里本就没有,不用重写
    existing.gitRelayPending = record;
  });
}

/**
 * 记录/清除某目录**尚未拿到投递回执**的出站广播台账(逐目标,见 gitBroadcastPending)。
 * 与 setFolderGitRelayPending 同一套口径,只是那条管的是「替别人转发」,这条管「自己发的」。
 */
export function setFolderGitBroadcastPending(
  configPath: string,
  folderId: string,
  record: GitCommitPendingRecord | undefined,
): void {
  mutateConfig(configPath, (config) => {
    const existing = config.sharedFolders.find((f) => folderIdFor(f) === folderId);
    if (!existing) return false; // 目录已被移除:不用为它写状态
    if (record === undefined && existing.gitBroadcastPending === undefined) return false; // 已回执齐:库里本就没有,不用重写
    existing.gitBroadcastPending = record;
  });
}

/**
 * 记录/清除某目录镜像提交后的**漂移台账**(内容尚未落齐、等待自愈补提交的文件,
 * 见 gitDeferredMirror)。与 setFolderGitRelayPending 同一套口径:台账落盘,daemon
 * 重启后自愈继续 —— 这些文件不在任何通知的 changedFiles 里,丢了台账就永久没人提交。
 */
export function setFolderGitDeferredMirror(
  configPath: string,
  folderId: string,
  record: GitDeferredMirrorRecord | undefined,
): void {
  mutateConfig(configPath, (config) => {
    const existing = config.sharedFolders.find((f) => folderIdFor(f) === folderId);
    if (!existing) return false; // 目录已被移除:不用为它写状态
    if (record === undefined && existing.gitDeferredMirror === undefined) return false; // 已收敛:库里本就没有,不用重写
    existing.gitDeferredMirror = record;
  });
}

/** 全局设置补丁:键出现才改;值为 null = 清除该配置(回默认)。 */
export interface GlobalSettingsPatch {
  /** 发送带宽上限 KB/s;0 或 null = 不限速(清除)。 */
  maxSendKbps?: number | null;
  /** 每路径版本份数;null = 回默认 10。 */
  versionsPerPath?: number | null;
  /** 每目录历史上限;null = 回默认 2000。 */
  historyMaxEvents?: number | null;
  /** 同步事件 Webhook 地址;null/空串 = 关闭。必须 http(s)://。 */
  webhookUrl?: string | null;
  /** Webhook 签名密钥;null = 清除。 */
  webhookSecret?: string | null;
  /** 计费网络自动挂起开关;仅 true 落盘(false/null = 关闭,config 不留 false 值)。 */
  pauseOnMeteredNetwork?: boolean | null;
  /** 低电量自动挂起开关;同上。 */
  pauseOnLowBattery?: boolean | null;
  /** 低电量挂起阈值(%);null = 回默认 20。合法范围 1–99。 */
  batteryPauseThreshold?: number | null;
  /** 分享链接总开关;仅 true 落盘(null/false = 关闭,关闭即在外的全部链接立即失效)。 */
  shareEnabled?: boolean | null;
  /**
   * 全局同步时段(硬闸门,与目录时段取交集);null/空数组 = 清除(全天)。
   * 传什么形态都先经 normalizeSchedule 清洗,旧 `"HH:MM-HH:MM"` 字符串也收。
   */
  syncSchedule?: Schedule | string | null;
  /** 节假日自动拉取开关;false = 纯手动日历;null/true = 开(缺省即开,故 null 落 undefined)。 */
  holidayAutoFetch?: boolean | null;
  /** 节假日源地址模板(`{year}` 占位);null/空 = 回默认源。 */
  holidaySourceUrl?: string | null;
  /**
   * 文件系统监听驱动扫描的总开关;false = 退回纯定时全量扫描(原扫描节奏);
   * null/true = 开(缺省即开,故 null 落 undefined)。
   */
  fsWatchEnabled?: boolean | null;
  /** 兜底全量扫描间隔(秒,watcher 正常时生效);null = 回默认 600。 */
  fsWatchFallbackScanSecs?: number | null;
  /**
   * 是否同步 `node_modules`;true = 从内置默认忽略里摘掉 `node_modules` 这一条,
   * null/false = 回缺省(忽略)。
   */
  syncNodeModules?: boolean | null;
}

/** 校验并收敛一个设置值:null → undefined(清除);负数/非整数拒绝(设置页的输入必须可解释)。 */
function sanitizeSetting(v: number | null | undefined, min: number, label: string): number | undefined {
  if (v === null || v === undefined) return undefined;
  const n = Math.floor(v);
  if (!Number.isFinite(n) || n < min) {
    throw new Error(`${label}必须为不小于 ${min} 的整数`);
  }
  return n;
}

/** 写入全局设置(设置弹窗提交):仅处理 patch 中出现的键,落盘由 mutateConfig 保证原子。 */
export function setGlobalSettings(configPath: string, patch: GlobalSettingsPatch): void {
  mutateConfig(configPath, (config) => {
    if ('maxSendKbps' in patch) {
      // 0 与 null 都归一为「不限速」:语义上无差别,config 里就不留 0 值
      const v = sanitizeSetting(patch.maxSendKbps, 0, '发送带宽上限');
      config.maxSendKbps = v === undefined || v === 0 ? undefined : v;
    }
    if ('versionsPerPath' in patch) {
      config.versionsPerPath = sanitizeSetting(patch.versionsPerPath, 1, '每路径版本份数');
    }
    if ('historyMaxEvents' in patch) {
      config.historyMaxEvents = sanitizeSetting(patch.historyMaxEvents, 1, '历史记录保留上限');
    }
    if ('webhookUrl' in patch) {
      const v = typeof patch.webhookUrl === 'string' ? patch.webhookUrl.trim() : '';
      if (v !== '' && !/^https?:\/\//i.test(v)) {
        throw new Error(`Webhook 地址须以 http:// 或 https:// 开头:「${patch.webhookUrl}」`);
      }
      if (v.length > 500) throw new Error('Webhook 地址过长(最多 500 字符)');
      config.webhookUrl = v === '' ? undefined : v;
    }
    if ('webhookSecret' in patch) {
      const v = typeof patch.webhookSecret === 'string' ? patch.webhookSecret.trim() : '';
      if (v.length > 200) throw new Error('Webhook 密钥过长(最多 200 字符)');
      config.webhookSecret = v === '' ? undefined : v;
    }
    if ('pauseOnMeteredNetwork' in patch) {
      config.pauseOnMeteredNetwork = patch.pauseOnMeteredNetwork === true ? true : undefined;
    }
    if ('pauseOnLowBattery' in patch) {
      config.pauseOnLowBattery = patch.pauseOnLowBattery === true ? true : undefined;
    }
    if ('batteryPauseThreshold' in patch) {
      // null/undefined = 回默认(UI 清空输入):config 不留值,运行期按 20 兜底
      if (patch.batteryPauseThreshold === null || patch.batteryPauseThreshold === undefined) {
        config.batteryPauseThreshold = undefined;
      } else {
        const n = sanitizeSetting(patch.batteryPauseThreshold, 1, '低电量阈值');
        if (n === undefined || n > 99) throw new Error('低电量阈值必须为 1–99 的整数');
        config.batteryPauseThreshold = n;
      }
    }
    if ('shareEnabled' in patch) {
      // 仅 true 落盘;关闭时清掉在册记录(否则 config 里残留可用令牌记录,与「关即失效」矛盾)
      config.shareEnabled = patch.shareEnabled === true ? true : undefined;
      if (config.shareEnabled !== true) config.shares = undefined;
    }
    if ('syncSchedule' in patch) {
      config.syncSchedule = normalizeSchedule(patch.syncSchedule === null ? undefined : patch.syncSchedule);
    }
    if ('holidayAutoFetch' in patch) {
      config.holidayAutoFetch = patch.holidayAutoFetch === false ? false : undefined;
    }
    if ('holidaySourceUrl' in patch) {
      const v = typeof patch.holidaySourceUrl === 'string' ? patch.holidaySourceUrl.trim() : '';
      if (v !== '' && !v.includes('{year}')) {
        throw new Error('节假日源地址必须含 {year} 占位(如 https://…/{year}.json)');
      }
      if (v !== '' && !/^https:\/\//i.test(v)) {
        throw new Error('节假日源地址必须是 https://');
      }
      if (v.length > 300) throw new Error('节假日源地址过长(最多 300 字符)');
      config.holidaySourceUrl = v === '' ? undefined : v;
    }
    if ('fsWatchEnabled' in patch) {
      // 仅 false 落盘(缺省即开,config 不留 true 值),与 holidayAutoFetch 同一口径
      config.fsWatchEnabled = patch.fsWatchEnabled === false ? false : undefined;
    }
    if ('fsWatchFallbackScanSecs' in patch) {
      // null/undefined = 回默认 600(config 不留值,运行期按缺省兜底)
      config.fsWatchFallbackScanSecs = sanitizeSetting(patch.fsWatchFallbackScanSecs, 1, '兜底扫描间隔');
    }
    if ('syncNodeModules' in patch) {
      // 仅 true 落盘(缺省 = 忽略 node_modules,config 不留 false 值,同 shareEnabled 口径)
      config.syncNodeModules = patch.syncNodeModules === true ? true : undefined;
    }
  });
}

/**
 * 临时放行时段约束:写入「到期时刻」而非「剩余时长」,所以重启后仍按同一时刻收住。
 * 它只解时段(全局 + 目录),不解手动暂停与电源守卫 —— 后两者是用户明确的「不要同步」
 * 与安全纪律。minutes ≤ 0 = 取消放行。
 */
export function setScheduleOverride(configPath: string, minutes: number): number | undefined {
  if (!Number.isFinite(minutes)) throw new Error('临时放行时长必须是分钟数');
  if (minutes <= 0) {
    mutateConfig(configPath, (config) => {
      config.scheduleOverrideUntil = undefined;
    });
    return undefined;
  }
  // 上限 24 小时:「临时」就是临时,长期约束请直接改全局时段
  const capped = Math.min(Math.floor(minutes), 24 * 60);
  const until = Date.now() + capped * 60_000;
  mutateConfig(configPath, (config) => {
    config.scheduleOverrideUntil = until;
  });
  return until;
}

/**
 * 手动覆盖某一天的日历身份(公司放假/补班与法定不一致时用);type = null 撤销覆盖。
 * 覆盖优先级高于自动拉取到的数据。
 */
export function setCalendarOverride(configPath: string, date: string, type: DayType | null): void {
  if (!isRealDateKey(date)) throw new Error(`日期格式应为真实存在的 YYYY-MM-DD:「${date}」`);
  if (type !== null && type !== 'workday' && type !== 'holiday') {
    throw new Error(`日历身份只能是 workday / holiday / null:「${String(type)}」`);
  }
  mutateConfig(configPath, (config) => {
    const next: CalendarOverrides = { ...(config.calendarOverrides ?? {}) };
    if (type === null) delete next[date];
    else next[date] = type;
    config.calendarOverrides = Object.keys(next).length > 0 ? next : undefined;
  });
}

/** 当前生效的节假日源地址(未配置回默认,供设置页展示「恢复默认」)。 */
export function effectiveHolidaySource(config: Config): string {
  return config.holidaySourceUrl ?? DEFAULT_HOLIDAY_SOURCE;
}

/** 按路径移除一个共享目录。 */
/**
 * 移除一个共享目录(从 config.sharedFolders 滤除)。
 * @param purgeIndex 为 true 时一并删除该目录的索引库文件(~/.syncx/index-<hash>.db),
 *   清掉历史残留,避免同目录重加时复用旧索引(旧墓碑/条目会再次参与对账,导致误删/误改)。
 *   删除为 best-effort:daemon 仍持有该库连接时(尤其 Windows)会失败,交由 reloadConfig
 *   在关闭索引连接后再删,确保跨平台可用。
 */
export function removeSharedFolder(configPath: string, path: string, purgeIndex = false): void {
  const configDir = dirname(configPath);
  let removedKey: string | undefined;
  mutateConfig(configPath, (config) => {
    const target = config.sharedFolders.find((f) => resolve(f.path) === resolve(path));
    // 索引库按「目录实例 key」(instanceId ?? folderId)命名,移除时按同一口径定位
    removedKey = target ? folderIndexKey(target) : undefined;
    config.sharedFolders = config.sharedFolders.filter((f) => resolve(f.path) !== resolve(path));
  });
  if (purgeIndex && removedKey) {
    purgeFolderIndex(configDir, removedKey);
  }
}

/** 列出已知设备(按 ID 引入,未必已指派到目录)。 */
export function listKnownDevices(configPath: string): DeviceConfig[] {
  return loadConfig(configPath).knownDevices;
}

/**
 * 添加一个已知设备 ID(已存在则幂等)。
 * address 给出时一并记录该设备的对端地址(规范化后落盘),让设备卡在离线时仍能展示
 * IP:端口;已存在且地址未变时视为无改动,避免无谓写盘。
 */
export function addKnownDevice(configPath: string, deviceId: string, address?: string): void {
  if (!deviceId) throw new Error('请填写设备 ID');
  const next = address ? normalizePeerUrl(address) : undefined;
  mutateConfig(configPath, (config) => {
    const existing = config.knownDevices.find((d) => d.id === deviceId);
    if (existing) {
      if (!next || existing.address === next) return false; // 幂等
      existing.address = next;
      return;
    }
    config.knownDevices.push(next ? { id: deviceId, address: next } : { id: deviceId });
  });
}

/**
 * 更新某已知设备的对端地址(设备卡「编辑」)。设备 ID 是定位键,不参与修改。
 * 返回更新前的地址(调用方据此摘掉 config.peers 里的旧条目);此前没有记录则为 undefined。
 * 设备不在 knownDevices 时补一条(目录卡上可能存在只被指派、未显式配对的设备)。
 */
export function setKnownDeviceAddress(configPath: string, deviceId: string, address: string): string | undefined {
  if (!deviceId) throw new Error('请填写设备 ID');
  if (!/^ws:\/\//i.test(address)) {
    throw new Error(`对端地址必须以 ws:// 开头:「${address}」`);
  }
  const next = normalizePeerUrl(address);
  let prev: string | undefined;
  mutateConfig(configPath, (config) => {
    const dev = config.knownDevices.find((d) => d.id === deviceId);
    if (!dev) {
      config.knownDevices.push({ id: deviceId, address: next });
      return;
    }
    prev = dev.address;
    if (prev === next) return false; // 地址未变:不写盘
    dev.address = next;
  });
  return prev;
}

/** 添加一个手动配置的对端地址(已存在则幂等)。仅接受 ws:// 开头的地址;
 *  入库前规范化(::ffff: 剥离、host 小写),使 [::ffff:10.0.0.2]:22000 与 10.0.0.2:22000 视为同一条。 */
export function addPeer(configPath: string, address: string): void {
  if (!/^ws:\/\//i.test(address)) {
    throw new Error(`对端地址必须以 ws:// 开头:「${address}」`);
  }
  const normalized = normalizePeerUrl(address);
  if (loadConfig(configPath).peers.includes(normalized)) return; // 幂等
  mutateConfig(configPath, (config) => {
    config.peers.push(normalized);
  });
}

/** 移除一个手动或反向发现学到的对端地址(按完整 URL 精确匹配,幂等)。 */
export function removePeer(configPath: string, address: string): void {
  mutateConfig(configPath, (config) => {
    config.peers = config.peers.filter((p) => p !== address);
  });
}

/** 移除已知设备:同时从各目录的 devices 列表里摘除该设备。 */
export function removeKnownDevice(configPath: string, deviceId: string): void {
  mutateConfig(configPath, (config) => {
    config.knownDevices = config.knownDevices.filter((d) => d.id !== deviceId);
    for (const f of config.sharedFolders) {
      f.devices = f.devices.filter((d) => d !== deviceId);
    }
  });
}

export function ensureConfigFile(configPath: string): void {
  if (!existsSync(configPath)) {
    saveConfig(configPath, structuredClone(DEFAULT_CONFIG));
  }
}

/**
 * 对端设备 ID 是否被授权建立连接。
 * - 在任一共享目录的 devices 列表中 → 授权(目录既决定能否连,也决定同步什么)
 * - 已在 knownDevices(粘贴对方 ID 配对)→ 也授权(对齐 Syncthing 设备引入:
 *   引入即建立可信连接,目录指派只决定同步哪些目录,不决定能否连接)
 * 空 ID 一律拒绝。
 */
export function isPeerAllowed(
  peerId: string,
  sharedFolders: SharedFolderConfig[],
  knownDevices: DeviceConfig[] = [],
): boolean {
  if (!peerId) return false;
  if (sharedFolders.some((f) => f.devices.includes(peerId))) return true;
  return knownDevices.some((d) => d.id === peerId);
}
