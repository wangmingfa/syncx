import type { DeviceIdentity } from './identity.js';
import type { Config, SharedFolderConfig, PendingOffer } from './config.js';
import type { Schedule } from './schedule.js';
import type { CalendarOverrides } from './holidays.js';
import { isGitRepo } from './git-monitor.js';
import type { DirectSnapshot } from './direct.js';

export interface IndexStats {
  entries: number;
  tombstones: number;
}

/**
 * 后端运行时形态(ADR-0025):同一份协议由三种语言的后端实现。
 *  - 本机形态决定「上传 npm 安装包」入口是否可用;
 *  - 对端形态经控制消息的 `runtime` 字段宣告,用于设备卡上的后端标识。
 */
export type PeerRuntime = 'node' | 'rust' | 'moonbit';

export interface DeviceStatus {
  deviceId: string;
  online: boolean;
  url?: string;
  /** 本机配置里持久化的对端地址(ws://host:port)。设备离线或 daemon 重启后
   *  outboundPeerUrls 为空时,设备卡仍据此展示 IP:端口并作为重连目标。 */
  address?: string;
  /** 对端经 hello 宣告的主机名(node:os hostname);用于设备卡展示来源主机。
   *  undefined = 对端旧版本未发 hello,UI 不展示主机名。 */
  hostname?: string;
  /** 对端经 hello 宣告的运行平台(process.platform);用于设备卡画操作系统图标。
   *  undefined = 对端旧版本未发,UI 退回字母头像。 */
  platform?: string;
  /** 对端运行的后端形态(node/rust/moonbit);用于设备卡画后端标识。
   *  undefined = 对端旧版本未发,UI 不展示后端标识(而不是猜成 node)。 */
  runtime?: PeerRuntime;
  /** 本机配置里该设备被指派到的目录 id 列表(用于界面展示「共享 N 个目录」)。 */
  folders: string[];
  /** 对端经 folder-sync-list 宣告的「它与本机在同步的目录 id 集合」。
   *  undefined = 对端为旧版本,UI 无法区分「已停止共享」。 */
  remoteFolders?: string[];
  /** 对端宣告的「仍待确认的、来自本机的目录邀请 id 集合」(folder-sync-list)。
   *  UI 据此把「在线但清单里没有本目录」细分为 待对方确认 / 已停止共享。 */
  remotePendingFolders?: string[];
  /** 对端会话建立时经 hello 宣告的运行版本;dev 态为 'dev'。
   *  undefined = 对端是旧版本(未发 hello),UI 显示「未知」且不给升级入口。 */
  version?: string;
  /** 本机(打包态)版本是否低于该对端:为 true 时 UI 提供「从对方升级」入口。
   *  dev↔build 混跑时恒为 false(dev 无产物,不做跨形态更新)。 */
  canUpgrade?: boolean;
  /** 对端在 kx 里宣告的能力标签;含 direct1 且在线时 UI 才亮「发送」。 */
  caps?: string[];
}

export interface TransferFile {
  /** 正在传输的文件相对路径。 */
  path: string;
  /** 'receive' = 本机正从对端拉取;'send' = 本机正供块给对端。 */
  direction: 'send' | 'receive';
  /** 已传字节数(估算,最后一块可能偏小)。 */
  bytesDone: number;
  /** 文件总字节数。 */
  bytesTotal: number;
  /**
   * 该行已被用户「优先同步」点名(仅接收方向会出现):块请求带优先标记,对端
   * 发送队列已把这些块插到最前。缺省 = 未提队。
   */
  priority?: boolean;
}

export interface ProgressCounts {
  pending: number;
  sending: number;
  receiving: number;
  /**
   * 瞬时发送速率(字节/秒):本机向该对端供块的实测平均值,按最近的滚动窗口计算。
   * 窗口内没有字节发出时不带该字段(空闲快照保持最小,差异驱动推送也不会多推帧)。
   */
  sendRate?: number;
  /** 瞬时接收速率(字节/秒):本机从该对端收块的实测平均值。窗口内没有收块时不带。 */
  receiveRate?: number;
  /** 文件级进度(可选):每个正在传输的文件一条。无传输时不带,避免状态快照凭空变大。 */
  files?: TransferFile[];
}

export interface SyncProgress extends ProgressCounts {
  folder: string;
}

/** 某共享目录最近一次同步错误(错误展示到对应目录卡上)。 */
export interface FolderErrorStatus {
  /** 目录 id(folderIdFor 口径)。 */
  folder: string;
  /** 错误信息(用户可读)。 */
  message: string;
  /** 发生时间(毫秒时间戳)。 */
  ts: number;
  /**
   * 错误分类(供 UI 精准给恢复动作):identity-changed / identity-remounted /
   * identity-missing = 目录身份校验失败(前两者可「重新采集身份」);缺省 = 普通错误。
   */
  kind?: string;
  /**
   * 身份校验失败时的指纹对照(记录值 vs 当前值),UI 据此渲染高亮的「旧值 → 新值」
   * 对照行;missing 时只有 recorded(目录读不到,没有当前值)。缺省 = 非身份错误。
   */
  identityChange?: { recorded?: { dev: string; ino: string }; current?: { dev: string; ino: string } };
}

/** 一次中转活动(ADR-0014):本机作为枢纽,把来源设备收到的目录索引条目转发给目标设备。
 *  同目录会话内单跳;from/to 均为对端设备 id。at 为发生时刻(毫秒)。 */
export interface RelayActivity {
  /** 发生中转的目录 id。 */
  folder: string;
  /** 变更的原始来源设备(本机是从它那里收到条目的)。 */
  from: string;
  /** 中转的目标设备(本机把条目转发给了它)。 */
  to: string;
  /** 发生时刻(毫秒时间戳)。 */
  at: number;
}

/** 局域网内 mDNS 发现、但尚未配对的设备(「附近发现的设备」一键添加用)。 */
export interface DiscoveredDeviceStatus {
  deviceId: string;
  /** mDNS SRV 记录里的主机名(对端机器的 os hostname)。 */
  host: string;
  /** 对端数据面(ws)端口。 */
  port: number;
  /** 收到该设备 mDNS 包的源 IP —— 它此刻实际 reachable 的地址。旧后端 / 假注入缺省。 */
  address?: string;
  /** 最近一次被发现的时刻(毫秒);超过 TTL 的条目不再下发。 */
  lastSeen: number;
}

export interface StatusPayload {
  deviceId: string;
  /** 本机运行版本(runtimeVersion 口径):打包态为具体版本号,dev 态为 'dev'。 */
  version: string;
  /** 本机运行平台(process.platform):'darwin' / 'win32' / 'linux' …
   *  Web UI 据此给出与平台相符的「本机目录」示例。必须由后端提供而不能读浏览器的
   *  navigator:控制台常被从**另一台机器**打开,浏览器平台 ≠ 目录所在机器的平台。 */
  platform: string;
  /** 后端运行时形态(ADR-0025 第 3 节):本实现恒为 'node'。
   *  前端据此决定「上传 npm 安装包」入口是否可用 —— 缺省会被读成非 node 而拦掉,
   *  所以这个字段必须显式下发,不能省。 */
  runtime: PeerRuntime;
  /** 自更新来源:node 形态走 npm。 */
  updateSource: 'npm' | 'github';
  folders: SharedFolderConfig[];
  /** 全局暂停同步:为 true 时所有目录的数据面停摆(各目录自己的 paused 仍独立生效)。 */
  paused?: boolean;
  entries: number;
  tombstones: number;
  devices: DeviceStatus[];
  syncProgress: SyncProgress[];
  /** 各共享目录最近一次同步错误(无错误时为空数组)。 */
  folderErrors: FolderErrorStatus[];
  /** 对方推送过来的待确认项(配对 / 目录共享),供 Web UI 弹「待确认」。 */
  offers: PendingOffer[];
  /** npm 检查到的可用更新(打包态且发现更高版本时才有值),Web UI 据此弹升级提示。 */
  updateAvailable?: { latest: string; current: string };
  /** 最近的中转活动(ADR-0014);本机把来源设备的目录变更转发给其他对端时记录。无中转则缺省。 */
  relayActivity?: RelayActivity[];
  /** 每目录残留冲突副本数(目录卡徽标)。空/缺省 = 全都没有冲突。 */
  conflictCounts?: Record<string, number>;
  /** 每目录工作区未提交变更条数(目录卡「Git 改动 N」徽标)。空/缺省 = 旧后端。 */
  gitChangeCounts?: Record<string, number>;
  /** 每目录尚未推送到上游的提交数(目录卡「未推送 N」徽标)。空/缺省 = 旧后端。 */
  gitUnpushedCounts?: Record<string, number>;
  /** 传输统计:累计字节 + 采样序列(daemon 重启清零)。缺省 = 旧后端未提供。 */
  traffic?: TrafficStats;
  /** 本机主机名 / 局域网地址(顶栏 chip;旧后端缺省)。 */
  hostname?: string;
  localAddresses?: string[];
  /** 本机 peer 数据面监听端口(顶栏 chip 展示;旧后端缺省)。 */
  peerPort?: number;
  /** 数据目录(--config-dir / --config 的解析结果;旧后端缺省)。
   *  前端示例命令/路径提示(control.token、--log-file)据此动态生成,不写死 ~/.syncx。 */
  configDir?: string;
  /** 全局同步设置当前值(设置弹窗;旧后端缺省)。 */
  settings?: GlobalSettingsStatus;
  /** 局域网内发现、但尚未配对的设备(设备栏「附近发现的设备」;旧后端缺省)。 */
  discovered?: DiscoveredDeviceStatus[];
  /** 电源守卫当前挂起原因(计费网络/低电量,数据面被自动挂起;旧后端缺省 = null)。 */
  powerGuard?: string | null;
  /** 是否在网(无非回环可用接口 = 离线;旧后端缺省 = true)。顶栏提示用。 */
  networkOnline?: boolean;
  /** 每个目录此刻的时段结论(key = folderId)。缺省 = 旧后端未提供。 */
  scheduleStates?: Record<string, ScheduleState>;
  /** 顶部横幅:此刻是否该提示「因时段而不同步」。 */
  scheduleBanner?: ScheduleBanner;
  /** 节假日日历健康状况(设置页与横幅文案都用得上)。 */
  calendarStatus?: CalendarStatus;
  /** 设备间直发:收件箱元数据 + 待确认 + 在途(ADR-0028;旧后端缺省)。 */
  direct?: DirectSnapshot;
  /** 本机 Node 是否支持 fs.watch(recursive) 的 ignore 剪枝(启动告警同源;旧后端缺省 = 未知)。
   *  false = 建监听不能剪掉忽略目录,启动暖机按条目数计(诊断「启动要等很久」用)。 */
  fsWatchIgnoreSupported?: boolean;
}

/** 一个采样窗口的流量增量(窗口内发/收的字节数)。 */
export interface TrafficSample {
  /** 窗口结束时刻(毫秒时间戳)。 */
  at: number;
  sent: number;
  received: number;
}

/** 传输统计:daemon 启动以来的累计字节 + 最近窗口的采样序列(流量面板画曲线用)。 */
export interface TrafficStats {
  sent: number;
  received: number;
  samples: TrafficSample[];
}

/** 全局同步设置(设置弹窗展示当前值用;与 config 顶层字段同形)。 */
export interface GlobalSettingsStatus {
  /** 发送带宽上限 KB/s(目录未配置时的兜底);undefined = 不限速。 */
  maxSendKbps?: number;
  /** 每路径版本份数;undefined = 默认 10。 */
  versionsPerPath?: number;
  /** 每目录同步记录保留条数;undefined = 默认 2000。 */
  historyMaxEvents?: number;
  /** 同步事件 Webhook 地址;undefined = 未启用。 */
  webhookUrl?: string;
  /** 是否已配置 Webhook 签名密钥(不回传密钥本体,UI 展示「已设置」用)。 */
  webhookSecretSet?: boolean;
  /** 计费网络自动挂起开关(仅 Windows 有实际作用)。 */
  pauseOnMeteredNetwork?: boolean;
  /** 低电量自动挂起开关(仅 Windows 有实际作用)。 */
  pauseOnLowBattery?: boolean;
  /** 低电量挂起阈值(%);undefined = 默认 20。 */
  batteryPauseThreshold?: number;
  /** 分享链接总开关(默认关;开才允许创建/使用免登录下载链接)。 */
  shareEnabled?: boolean;
  /** 全局同步时段(硬闸门,与目录时段取交集);缺省 = 全天。 */
  syncSchedule?: Schedule;
  /** 临时放行到期时刻(ms);缺省 = 无放行。 */
  scheduleOverrideUntil?: number;
  /** 节假日自动拉取是否开启(缺省 = 开)。 */
  holidayAutoFetch?: boolean;
  /** 当前生效的节假日源地址(含 {year} 占位)。 */
  holidaySourceUrl?: string;
  /** 默认节假日源地址(UI 提供「恢复默认」时用)。 */
  holidaySourceDefault?: string;
  /** 手动日历覆盖(日期 → workday/holiday);面板据此标记哪些天被改过。 */
  calendarOverrides?: CalendarOverrides;
}

/** 单个目录此刻的时段结论(后端算,前端只渲染 —— 不再各留一份判定实现)。 */
export interface ScheduleState {
  /** 此刻是否处于允许同步的时段内(已计入临时放行)。 */
  inside: boolean;
  /** 放行中:此刻无视全部时段约束。 */
  overridden?: boolean;
  /** 挡住它的是全局闸门还是目录自己的设置。 */
  blockedBy?: 'global' | 'folder';
  /** 下一次可能翻转的时刻(ms);undefined = 无约束。 */
  nextChangeAt?: number;
  /** 规则的界面摘要(「工作日 09:00–23:00」),后端算好下发。 */
  summary?: string;
}

/** 顶部横幅的状态:是否该提示「当前不在同步时段」+ 什么时候自动恢复。 */
export interface ScheduleBanner {
  visible: boolean;
  /** 因时段而被挡住的目录数。 */
  blockedBySchedule: number;
  /** 目录总数。 */
  total: number;
  nextChangeAt?: number;
  overrideUntil?: number;
}

/** 节假日日历的健康状况(判定永远可用,这里只说数据新不新鲜)。 */
export interface CalendarStatus {
  year: number;
  /** 该年是否已有拉取到的数据。 */
  fetched: boolean;
  fetchedAt?: number;
  overrideCount: number;
  /** 最近一次拉取失败的原因;仅诊断,不影响判定。 */
  lastError?: string;
}

/** buildStatus 的扩展口径:新功能统计一律进这里,不再膨胀位置参数。 */
export interface StatusExtras {
  /** 每目录残留冲突副本数(目录卡徽标)。 */
  conflictCounts?: Record<string, number>;
  /** 每目录工作区未提交变更条数(目录卡「Git 改动 N」徽标)。 */
  gitChangeCounts?: Record<string, number>;
  /** 每目录尚未推送到上游的提交数(目录卡「未推送 N」徽标)。 */
  gitUnpushedCounts?: Record<string, number>;
  /** 传输统计累计 + 采样(流量面板)。 */
  traffic?: TrafficStats;
  /** daemon 所在机器的操作系统主机名(顶栏本机 chip 展示)。 */
  hostname?: string;
  /** daemon 所在机器的局域网 IPv4 地址列表(排除回环;多网卡则多条)。 */
  localAddresses?: string[];
  /** 本机 peer 数据面监听端口(顶栏本机 chip 展示;未监听时不上线)。 */
  peerPort?: number;
  /** 数据目录(前端路径提示动态生成用;缺省 = 后端旧版本未提供)。 */
  configDir?: string;
  /** 全局同步设置当前值(设置弹窗;缺省 = 后端旧版本未提供)。 */
  settings?: GlobalSettingsStatus;
  /** 局域网内发现、尚未配对的设备(设备栏一键添加;缺省 = 后端旧版本未提供)。 */
  discovered?: DiscoveredDeviceStatus[];
  /** 电源守卫当前挂起原因(计费网络/低电量;null 或缺省 = 未挂起)。 */
  powerGuard?: string | null;
  /** 是否在网(无非回环可用接口 = 离线;null/缺省 = 在线,旧后端兼容)。 */
  networkOnline?: boolean;
  /** 每目录此刻的时段结论(key = folderId)。 */
  scheduleStates?: Record<string, ScheduleState>;
  /** 顶部横幅状态(是否提示「因时段而不同步」+ 恢复时刻)。 */
  scheduleBanner?: ScheduleBanner;
  /** 节假日日历健康状况。 */
  calendarStatus?: CalendarStatus;
  /** 设备间直发的状态快照(收件箱/待确认/在途)。 */
  direct?: DirectSnapshot;
  /** 本机 Node 是否支持 fs.watch(recursive) 的 ignore 剪枝(启动告警同源;旧后端缺省 = 未知)。 */
  fsWatchIgnoreSupported?: boolean;
}

export function buildStatus(
  identity: DeviceIdentity,
  config: Config,
  stats: IndexStats,
  devices: DeviceStatus[] = [],
  syncProgress: SyncProgress[] = [],
  offers: PendingOffer[] = [],
  folderErrors: FolderErrorStatus[] = [],
  selfVersion = 'unknown',
  updateAvailable?: { latest: string; current: string },
  relayActivity?: RelayActivity[],
  extras: StatusExtras = {},
): StatusPayload {
  return {
    deviceId: identity.deviceId,
    version: selfVersion,
    platform: process.platform,
    // 形态是编译期事实,不走 extras:没有「某种 Node 运行时不报 runtime」的合法场景。
    runtime: 'node',
    updateSource: 'npm',
    // 端到端密钥本体永不出 daemon:有 e2eKey 的目录只外发「已设置」标志(置布尔、抹记录)。
    // gitRepo 每轮实时探测(existsSync 一次,元级开销;与 session-manager 的 git 闸门同口径):
    // 前端据此对「目录非 git 仓库 + 开了提交同步」的组合给出「不会生效」警告。
    folders: config.sharedFolders.map((f) => ({
      ...f,
      ...(f.e2eKey ? { e2eKey: undefined, e2eKeySet: true } : {}),
      gitRepo: isGitRepo(f.path),
    })),
    paused: config.paused === true,
    entries: stats.entries,
    tombstones: stats.tombstones,
    devices,
    syncProgress,
    offers,
    folderErrors,
    updateAvailable,
    relayActivity,
    conflictCounts: extras.conflictCounts,
    gitChangeCounts: extras.gitChangeCounts,
    gitUnpushedCounts: extras.gitUnpushedCounts,
    traffic: extras.traffic,
    hostname: extras.hostname,
    localAddresses: extras.localAddresses,
    peerPort: extras.peerPort,
    configDir: extras.configDir,
    settings: extras.settings,
    discovered: extras.discovered,
    powerGuard: extras.powerGuard ?? null,
    networkOnline: extras.networkOnline ?? true,
    scheduleStates: extras.scheduleStates,
    scheduleBanner: extras.scheduleBanner,
    calendarStatus: extras.calendarStatus,
    direct: extras.direct,
    fsWatchIgnoreSupported: extras.fsWatchIgnoreSupported,
  };
}