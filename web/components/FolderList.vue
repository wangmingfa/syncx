<script setup lang="ts">
import { computed, nextTick, ref } from 'vue';
import { NButton, NInput, NCheckbox, NCheckboxGroup, NTooltip } from 'naive-ui';
import { useStatusContext } from '../composables/statusContext';
import ActionRail from './ActionRail.vue';
import WeeklyReportModal from './WeeklyReportModal.vue';
import GitChangesModal from './GitChangesModal.vue';
import GitCommitErrorModal from './GitCommitErrorModal.vue';
import GitLogModal from './GitLogModal.vue';
import GitPushModal from './GitPushModal.vue';
import EmptyDirsModal from './EmptyDirsModal.vue';
import { folderPathPlaceholder, visibleTransferFiles, XFER_FILE_LIMIT } from '../utils/format';
import type { RailAction } from '../utils/action-rail';
import type { FolderInfo, ScheduleState, TransferFile } from '../types';

/**
 * 卡片上的「对比」跳到双栏对比页,而不是开一个弹窗。
 *
 * 目录 id 放进路径(`/compare/<id>`):链接可分享、可刷新、可用浏览器后退回来;
 * 对比设备到页面上再选(首次进入默认选第一个指派设备)。
 */
function openCompare(f: FolderInfo): void {
  const url = `/compare/${encodeURIComponent(folderKey(f))}`;
  // 新窗口打开双栏对比页:同域共享会话 cookie,API 鉴权照常生效;
  // 对比与状态页互不遮挡,可一边看差异一边在状态页操作。
  window.open(url, '_blank', 'noopener');
}

/** 路径取文件名(共享根内的相对路径,用 / 分隔)。 */
function basename(p: string): string {
  const i = p.lastIndexOf('/');
  return i >= 0 ? p.slice(i + 1) : p;
}
/** 该目录残留冲突副本数(索引 LIKE 计数,徽标只做量级提示;以收件箱实时扫盘为准)。 */
function conflictCountOf(f: FolderInfo): number {
  return status.value.conflictCounts?.[folderKey(f)] ?? 0;
}

/** 该目录工作区未提交变更数(daemon 每轮扫描顺带盘点;详情以弹窗现查为准)。 */
function gitChangeCountOf(f: FolderInfo): number {
  return status.value.gitChangeCounts?.[folderKey(f)] ?? 0;
}

/** 该目录尚未推送到上游的提交数(daemon 每轮扫描顺带盘点;未设置上游时后端不入表 → 0)。 */
function gitUnpushedCountOf(f: FolderInfo): number {
  return status.value.gitUnpushedCounts?.[folderKey(f)] ?? 0;
}

/** 「Git 改动」弹窗开关:点徽标打开,挂在组件根部(与周报弹窗同款)。 */
const gitChangesFolder = ref<{ id?: string; path: string } | null>(null);

function openGitChanges(f: FolderInfo): void {
  gitChangesFolder.value = { id: f.id, path: f.path };
}

/**
 * 该目录是否挂着「自动提交失败」(kind = git-auto-commit)。
 * 这一类的展示面是「提交失败」徽标 + 弹窗:卡上不再渲染通用错误横幅 ——
 * 那边是一段没有操作入口的长文,同一件事说两遍还占两次空间。
 */
function hasGitCommitFailure(f: FolderInfo): boolean {
  return folderErrorOf(f)?.kind === 'git-auto-commit';
}

/** 「自动提交失败」弹窗开关(徽标入口;弹窗里可删残留锁 / 立即重试)。 */
const gitCommitErrorFolder = ref<{ id?: string; path: string } | null>(null);

function openGitCommitError(f: FolderInfo): void {
  gitCommitErrorFolder.value = { id: f.id, path: f.path };
}

/**
 * 「Git 提交历史」弹窗开关(动作条;只有目录是 git 仓库时才出现 ——
 * 非仓库里这个入口只会换来一句「没有提交历史」的道歉)。
 */
const gitLogFolder = ref<{ id?: string; path: string } | null>(null);

function openGitLog(f: FolderInfo): void {
  gitLogFolder.value = { id: f.id, path: f.path };
}

/** 「空文件夹」弹窗开关(动作条;所有目录都有:空不空由打开时的盘上盘点决定)。 */
const emptyDirsFolder = ref<{ id?: string; path: string } | null>(null);

function openEmptyDirs(f: FolderInfo): void {
  emptyDirsFolder.value = { id: f.id, path: f.path };
}

/**
 * 「Git 推送」弹窗开关(栏头「一键推送」= 'all',卡片动作条「推送」与
 * 「未推送 N」徽标 = 该目录)。打开时现查未推送提交,推送也在这个弹窗里按目录顺序进行。
 */
const gitPushScope = ref<'all' | { id?: string; path: string } | null>(null);

function openGitPush(f: FolderInfo): void {
  gitPushScope.value = { id: f.id, path: f.path };
}

/**
 * 该目录此刻的时段结论 —— 判定只在后端一份(全局闸门 ∩ 目录时段 ∩ 临时放行),
 * 前端只渲染。旧后端未提供时按「窗口内」处理,不凭空挂徽标。
 */
function scheduleStateOf(f: FolderInfo): ScheduleState | undefined {
  return status.value.scheduleStates?.[folderKey(f)];
}

/** 时段外徽标的说明:被哪一层挡住、什么时候自动恢复。 */
function scheduleBadgeTip(f: FolderInfo): string {
  const s = scheduleStateOf(f);
  if (!s || s.inside) return '';
  const who = s.blockedBy === 'global' ? '全局同步时段' : '本目录同步时段';
  const back = s.nextChangeAt ? `${clockOf(s.nextChangeAt)} 自动恢复` : '到点自动恢复';
  const rule = s.summary && s.summary !== '全天同步' ? `(${s.summary})` : '';
  return `${who}外${rule},${back};连接与配对照常`;
}

/** ms → HH:MM(本机时区,与 daemon 判定同口径)。 */
function clockOf(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** 徽标是否该出现:此刻在时段外(被全局或目录规则挡住)。 */
function outsideNow(f: FolderInfo): boolean {
  const s = scheduleStateOf(f);
  return s !== undefined && !s.inside;
}

/**
 * Git 提交同步徽标:三种模式各一条文案,`off`/缺省不显示(多数目录没开,常挂一个
 * 「已关闭」只是噪音)。
 *
 * 措辞逐字对齐「编辑目录」里那个下拉框的选项(仅发送 / 仅接收 / 双向),卡片与弹窗说的
 * 是同一件事,不用来回翻译。行为描述按 daemon 里的实际闸门写:
 *  - send  只广播本机提交(见 session-manager 的 `mode === 'receive'` 跳过),不自动提交;
 *  - receive 只自动提交对端通知,既不广播也不中继(`gitSync !== 'full'` 直接 return);
 *  - full  两者都做,且把收到的通知一跳一跳转给其他对端。
 *
 * gitRepo(daemon 每轮实时探测)为 false 时整条徽标转警告态:尾句从笼统的「是仓库才生效」
 * 改成点名现状,徽标本体换琥珀并挂警示三角 —— 目录不是仓库却开着模式,是看得见的空转。
 */
function gitBadgeOf(f: FolderInfo): { label: string; tip: string; warn: boolean } | null {
  const warn = f.gitRepo === false;
  const tail = warn ? '⚠ 此目录不是 git 仓库,开启后也不会生效' : '目录本身是 git 仓库时才生效';
  switch (f.gitSync) {
    case 'send':
      return { label: '仅发送', warn, tip: `Git 提交同步 · 仅发送:本机提交会广播给对端,但本机不自动提交对端的提交通知,也不中继;${tail}` };
    case 'receive':
      return { label: '仅接收', warn, tip: `Git 提交同步 · 仅接收:对端的提交通知落地后本机自动提交,但不广播本机提交、也不中继给其他设备;${tail}` };
    case 'full':
      return { label: '双向', warn, tip: `Git 提交同步 · 双向:既广播本机提交、也自动提交对端通知,并把通知一跳一跳中继给其他对端;${tail}` };
    default:
      return null;
  }
}

/**
 * 指纹对照的展示行(「目录不可信」横幅内的高亮对照):旧值 → 新值一眼可辨,
 * 「未变」的一侧收成灰字,目录读不到(missing)时显「读不到」。
 */
function identityChangeRows(f: FolderInfo): Array<{ label: string; from?: string; to?: string; same: boolean }> {
  const c = folderErrorOf(f)?.identityChange;
  if (!c) return [];
  const row = (label: string, key: 'dev' | 'ino') => ({
    label,
    from: c.recorded?.[key],
    to: c.current?.[key],
    same: !!c.recorded && !!c.current && c.recorded[key] === c.current[key],
  });
  return [row('设备号', 'dev'), row('inode', 'ino')];
}

/**
 * 「目录不可信」→ 重新采集身份的二次确认。文案按 kind 分级:
 * remounted(仅设备号变、inode 未变)大概率是重挂,语气给到"可以放心确认";
 * changed(inode 也变了)可能是换盘/重建,把风险说满,让用户先看内容再决定。
 */
function askReAdopt(f: FolderInfo): void {
  const kind = folderErrorOf(f)?.kind;
  askConfirm({
    title: '重新采集目录身份',
    message:
      kind === 'identity-remounted'
        ? '仅设备号变化、inode 未变:大概率是同一块盘重新挂载(重启 / 容器重启 / Android A/B 分区每次 OTA)。确认后将更新目录指纹并恢复同步,索引不受影响;本次的设备号会被记住,下次再变回它时不再询问。'
        : '目录身份与记录不符(换盘 / 目录被重建?)。请先确认该目录内容就是你要同步的数据 —— 确认后仅更新指纹,索引不受影响。',
    detail: f.path,
    confirmText: '确认并恢复同步',
    note: '若内容看起来不对(像是挂了别的盘),不要确认;接回正确的盘后下一轮扫描会自动恢复。',
    action: () => reAdoptIdentity(f),
  });
}
/** 传输百分比(0–100);总字节未知或 0 时记 0。 */
function filePercent(f: TransferFile): number {
  if (!f.bytesTotal) return 0;
  return Math.max(0, Math.min(100, Math.round((f.bytesDone / f.bytesTotal) * 100)));
}

const {
  status,
  busy,
  rescan,
  addFolderOpen,
  toggleAddFolder,
  newPath,
  newFolderId,
  newFolderDevices,
  newFolderReceiveOnly,
  addFolder,
  askRemoveFolder,
  openEditDevices,
  openHistory,
  openGlobalHistory,
  openDriftAudit,
  openConflicts,
  openVersions,
  openIgnoreEditor,
  openE2E,
  openFiles,
  openTrash,
  openDiff,
  reAdoptAllIdentities,
  toggleFolderPaused,
  toggleGlobalPaused,
  reAdoptIdentity,
  prioritizeFile,
  askConfirm,
  copy,
  hoverFolderKey,
  onFolderEnter,
  onFolderLeave,
  hoverDeviceId,
  folderKey,
  deviceTagStatus,
  deviceTagTip,
  progressOf,
  isActive,
  progressText,
  folderErrorOf,
  fmtTime,
  deviceAddrLine,
} = useStatusContext();

/** 路径示例按 daemon 平台给(Windows 显示 F:\shared\docs),避免在 Windows 上提示 POSIX 路径。 */
const pathPlaceholder = computed(() => folderPathPlaceholder(status.value.platform));

/** 列表滚动层:栏头现在常驻,列表可能停在深处,此时点「＋ 添加」要把新建表单滚回视野。 */
const scrollEl = ref<HTMLElement | null>(null);

function openAddFolder(): void {
  toggleAddFolder();
  if (addFolderOpen.value) void nextTick(() => scrollEl.value?.scrollTo({ top: 0 }));
}

/**
 * 栏头动作(扫描全部 / 全局记录 / 全局暂停)收成数据交给 ActionRail,与目录卡同款
 * hover 展开 —— 收起只留一个「更多」占位图标,小屏不再挤一行按钮。
 * hover 范围是整栏(hover 目录卡也会顺带摊开栏头动作,与「hover 卡片展开」同构);
 * 点占位图标可钉住(触屏兜底),离开整栏一并复位。全局暂停没有目录可停,
 * 沿用原按钮的 conditions:无目录不给这个动作。
 */
const headHover = ref(false);
const headPinned = ref(false);
/** 同步周报弹窗开关:入口在栏头动作,弹窗本体挂在组件根部。 */
const reportOpen = ref(false);

function onHeadLeave(): void {
  headHover.value = false;
  headPinned.value = false;
}

const headActions = computed<RailAction[]>(() => {
  const b = busy.value;
  const actions: RailAction[] = [
    { key: 'rescan', icon: 'rescan', menuLabel: '扫描全部', disabled: b, tooltip: '扫描全部目录', onClick: () => rescan() },
    { key: 'global-history', icon: 'history', menuLabel: '全局记录', tooltip: '全局同步记录:跨目录的归并时间线', onClick: () => openGlobalHistory() },
    { key: 'drift-audit', icon: 'shield', menuLabel: '漂移审计', tooltip: '漂移审计:跨目录查看内容不一致的检出记录(只报不回修)', onClick: () => openDriftAudit() },
    { key: 'report', icon: 'report', menuLabel: '同步周报', tooltip: '同步周报:近 7 天变更趋势 / 目录贡献 / 冲突汇总', onClick: () => (reportOpen.value = true) },
  ];
  // 「一键推送」:只在有 git 仓库目录时出现 —— 其余目录连仓库都不是,点了也推不出任何东西。
  // 点击只打开推送弹窗(列出各目录未推送提交,确认后逐个推),不在按钮上直接开推 ——
  // 推什么、推几个要先看得见;busy 期间与其他动作一起禁用,打开弹窗本身不占 busy。
  if (status.value.folders.some((f) => f.gitRepo === true)) {
    actions.push({
      key: 'git-push-all',
      icon: 'push',
      menuLabel: 'Git 推送',
      disabled: b,
      tooltip: 'Git 推送:查看各目录尚未推送到上游的提交,确认后逐目录推送',
      onClick: () => (gitPushScope.value = 'all'),
    });
  }
  // 有目录身份校验失败时才出现的批量恢复:多个目录逐个点「重新采集身份」太繁琐
  if (identityBrokenFolders.value.length > 0) {
    actions.push({
      key: 'readopt-all',
      icon: 'shield',
      menuLabel: '批量重新采集身份',
      active: true,
      disabled: b,
      tooltip: `批量重新采集身份:${identityBrokenFolders.value.length} 个目录不可信,一键全部恢复`,
      onClick: () => askReAdoptAll(),
    });
  }
  if (status.value.folders.length > 0) {
    actions.push({
      key: 'global-pause',
      icon: status.value.paused ? 'play' : 'pause',
      menuLabel: status.value.paused ? '恢复全部同步' : '暂停全部同步',
      active: status.value.paused,
      disabled: b,
      tooltip: status.value.paused ? '恢复所有目录的同步' : '暂停所有目录的同步(连接保持在线)',
      onClick: () => toggleGlobalPaused(!status.value.paused),
    });
  }
  return actions;
});

/** 此刻身份校验失败的目录(changed / remounted;missing 接回盘自愈,不进批量确认)。 */
const identityBrokenFolders = computed<FolderInfo[]>(() =>
  status.value.folders.filter((f) => {
    const kind = folderErrorOf(f)?.kind;
    return kind === 'identity-changed' || kind === 'identity-remounted';
  }),
);

/** 批量恢复的二次确认:一次确认更新全部失败目录的指纹,风险说满。 */
function askReAdoptAll(): void {
  const list = identityBrokenFolders.value;
  askConfirm({
    title: '批量重新采集目录身份',
    message: `${list.length} 个目录「不可信」:确认后把这些目录的指纹全部更新为当前值(仅指纹,索引不动),随后自动恢复同步。`,
    detail: list.map((f) => f.path).join('\n'),
    confirmText: '全部重新采集',
    note: '若有目录可能被换盘/重建,请先逐个核对内容再确认;「目录读不到」的目录不在此列,接回正确的盘后自动恢复。',
    action: () => reAdoptAllIdentities(),
  });
}

/**
 * 目录卡的六个动作,收成数据交给 ActionRail。
 *
 * 每次渲染重新构造数组是有意的:禁用态与 tooltip 文案都跟着 `busy` / `f.paused` /
 * `f.devices.length` 变,写成 computed 反而要为每个目录建一份。`key` 稳定,
 * 所以展开动画过渡的始终是同一批 DOM 节点。
 */
function folderActions(f: FolderInfo): RailAction[] {
  const noPeer = f.devices.length === 0;
  const b = busy.value;
  return [
    {
      key: 'pause',
      icon: f.paused ? 'play' : 'pause',
      menuLabel: f.paused ? '恢复同步' : '暂停同步',
      active: f.paused,
      disabled: b,
      tooltip: f.paused ? '恢复该目录的同步' : '暂停该目录的同步(连接保持在线)',
      onClick: () => toggleFolderPaused(f, !f.paused),
    },
    {
      key: 'files',
      icon: 'browse',
      menuLabel: '浏览文件',
      disabled: b,
      tooltip: '浏览文件:查看本机目录内容,可下载单个文件或删除',
      onClick: () => openFiles(f),
    },
    {
      key: 'trash',
      icon: 'restore',
      menuLabel: '回收站',
      disabled: b,
      tooltip: '回收站:本机删过的文件副本可还原或彻底删除',
      onClick: () => openTrash(f),
    },
    {
      key: 'empty-dirs',
      icon: 'folder-clean',
      menuLabel: '空文件夹',
      disabled: b,
      tooltip: '空文件夹:盘点本机不含任何文件的文件夹,可勾选清理(只删空目录,不删文件)',
      onClick: () => openEmptyDirs(f),
    },
    {
      key: 'compare',
      icon: 'compare',
      menuLabel: '双栏对比',
      disabled: b || noPeer,
      tooltip: noPeer ? '该目录还没有指派设备,无从对比' : '打开双栏对比:左右目录结构对齐,双击文件可看内容差异',
      onClick: () => openCompare(f),
    },
    {
      key: 'diff',
      icon: 'diff',
      menuLabel: '差异报告',
      disabled: b || noPeer,
      tooltip: noPeer ? '该目录还没有指派设备,无从对比' : '差异报告:实时取两端索引,按「冲突/待推送/待拉取…」分类',
      onClick: () => openDiff(f),
    },
    { key: 'history', icon: 'history', menuLabel: '同步记录', disabled: b, tooltip: '查看该目录的同步记录', onClick: () => openHistory(f) },
    // 非仓库不出现(gitRepo 由 daemon 每轮探测):点了也只有一句「不是仓库」的道歉
    ...(f.gitRepo === true
      ? [{
          key: 'git-log',
          icon: 'commit',
          menuLabel: '提交历史',
          disabled: b,
          tooltip: '提交历史:查看该仓库的提交记录(一页 20 条,可继续加载),可展开提交正文',
          onClick: () => openGitLog(f),
        } satisfies RailAction]
      : []),
    // 推送:仓库且有未推送提交才出现(计数由 daemon 每轮扫描顺带盘点,与徽标同源);
    // 没东西可推时不出现 —— 点开只会是一句「没有需要推送的提交」
    ...(f.gitRepo === true && gitUnpushedCountOf(f) > 0
      ? [{
          key: 'git-push',
          icon: 'push',
          menuLabel: 'Git 推送',
          disabled: b,
          tooltip: `Git 推送:本目录有 ${gitUnpushedCountOf(f)} 个提交未推送到上游,点开查看并推送`,
          onClick: () => openGitPush(f),
        } satisfies RailAction]
      : []),
    {
      key: 'versions',
      icon: 'versions',
      menuLabel: '文件版本',
      disabled: b,
      tooltip: '查看文件版本:被对端覆盖修改前的旧内容会自动留档,可恢复或删除',
      onClick: () => openVersions(f),
    },
    {
      key: 'ignore',
      icon: 'ignore',
      menuLabel: '忽略规则',
      disabled: b,
      tooltip: '忽略规则:编辑 .syncxignore,粘贴路径即可测试命中哪条规则',
      onClick: () => openIgnoreEditor(f),
    },
    {
      key: 'e2e',
      icon: 'lock',
      menuLabel: '端到端加密',
      active: f.e2eKeySet === true,
      disabled: b,
      tooltip: f.e2eKeySet
        ? `端到端加密已启用${f.e2eUntrusted?.length ? `(不可信节点 ${f.e2eUntrusted.length} 台,只收密文)` : '(尚未勾选不可信节点)'}:点击管理口令与节点`
        : '端到端加密:给不可信备份节点设置口令,路径与内容发出前加密、只存密文',
      onClick: () => openE2E(f),
    },
    {
      key: 'remove',
      icon: 'trash',
      menuLabel: '移除目录',
      danger: true,
      disabled: b,
      tooltip: '移除共享目录(磁盘文件不会被删除)',
      onClick: () => askRemoveFolder(f.path),
    },
  ];
}

/**
 * 触屏兜底:hover 在触屏上不可靠(且 :focus 是否随点击落住要看浏览器),
 * 所以点一下占位图标也把动作条钉住,离开卡片即复位。
 *
 * 展开条件与 `hoverFolderKey` 取并集 —— 那个 ref 是拓扑联动已经在维护的「当前悬停目录」,
 * 直接复用,不再另起一套 hover 状态。代价是两件事共用一个状态:将来若给拓扑联动加
 * 防抖之类,动作条会跟着一起变,改的人需要知道。
 */
const railPinned = ref('');

function onRailExpand(expanded: boolean, key: string): void {
  railPinned.value = expanded ? key : '';
}

function onCardLeave(): void {
  railPinned.value = '';
  onFolderLeave();
}

/**
 * 「传输中文件」列表的展开状态(按目录)。
 *
 * 默认只显示前 5 条:后端 files 无条数上限(整目录首批同步可能上千条),全渲染会把卡片撑得极高、
 * 把并列的设备列甩到屏幕外。用**替换 Set** 而非原地 add/delete,改动必然触发响应式重渲染。
 */
const xferExpanded = ref<Set<string>>(new Set());

function isXferExpanded(f: FolderInfo): boolean {
  return xferExpanded.value.has(folderKey(f));
}

function toggleXferExpand(f: FolderInfo): void {
  const next = new Set(xferExpanded.value);
  const key = folderKey(f);
  if (!next.delete(key)) next.add(key);
  xferExpanded.value = next;
}

/** 该目录当前要渲染的传输文件:展开时全部,收起时前 5 条。 */
function visibleFiles(f: FolderInfo): TransferFile[] {
  return visibleTransferFiles(progressOf(f)?.files ?? [], isXferExpanded(f));
}
</script>

<template>
  <section class="col col--folders" @mouseenter="headHover = true" @mouseleave="onHeadLeave">
    <!-- 全局暂停徽标:与目录卡的暂停徽标同款,贴在栏容器顶缘右上角;
         电源守卫(计费网络/低电量)自动挂起优先级更高,原因放 title 里 -->
    <span
      v-if="status.powerGuard || status.paused"
      class="float-badge paused-badge col-paused"
      :title="status.powerGuard ? `${status.powerGuard}:电源守卫已自动挂起所有目录同步,条件解除自动恢复;连接与配对照常` : '全局已暂停:所有目录不扫描、不广播、不接收;连接与配对照常'"
    >{{ status.powerGuard ? '自动挂起' : '已暂停' }}</span>
    <div class="col-head">
      <!-- 标题+徽标+栏头动作绑成一组(.col-head__lead):「更多」紧贴徽标右侧,
           窄屏 wrap 时三者同进退,不会像放在 lead 外面那样在换行后掉到「＋ 添加」左边、
           看起来像输入行的装饰(实测截图);手机上 lead 整行独占,按钮落到第二行(见 style.css)。
           展开面板是绝对定位浮层(direction=right 往右摊),盖住的是后面的「＋ 添加」区域,
           不占布局位置,所以搬进 lead 不改变栏头宽度。 -->
      <div class="col-head__lead">
        <span>共享目录</span>
        <span class="badge">{{ status.folders.length }}</span>
        <!-- 栏头动作收进 ActionRail(与目录卡同款):收起只留一个「更多」图标,
             hover 栏头摊开;省空间,小屏不再挤一行文字按钮 -->
        <ActionRail
          :actions="headActions"
          :expanded="headHover || headPinned"
          direction="right"
          label="目录栏操作"
          @update:expanded="headPinned = $event"
        />
      </div>
      <n-button v-if="status.folders.length > 0" class="add-toggle" :class="{ 'is-invisible': addFolderOpen }" :disabled="busy" :tabindex="addFolderOpen ? -1 : 0" @click="openAddFolder">＋ 添加</n-button>
    </div>

    <!-- 列表滚动区:栏头固定,滚动条收在这一层里(页面本身不再出外层滚动条) -->
    <div ref="scrollEl" class="col-scroll">

      <!-- 添加共享目录:头部按钮触发展开;列表为空时表单常显 -->
      <form v-if="addFolderOpen || status.folders.length === 0" class="add-form" @submit.prevent="addFolder">
        <!-- 输入框与它的提示包成一组:.add-form 的 flex gap 会插进两者之间(8px gap + 4px margin
             叠成 12px),而到下一个字段只有 8px —— 提示反而离自己的字段更远,被读成下方字段的 label -->
        <div class="add-field">
          <n-input v-model:value="newPath" :placeholder="pathPlaceholder" />
          <p class="form-hint">目录不存在时会自动创建</p>
        </div>
        <n-input v-model:value="newFolderId" placeholder="目录 ID(留空自动生成;跨机同步需与对方一致)" />
        <n-checkbox-group v-model:value="newFolderDevices">
          <div v-if="status.devices.length > 0" class="device-checks">
            <n-checkbox v-for="d in status.devices" :key="d.deviceId" :value="d.deviceId">
              <span class="device-check-text">
                <span class="mono device-check-id">{{ d.deviceId }}</span>
                <span v-if="deviceAddrLine(d)" class="device-check-meta mono">{{ deviceAddrLine(d) }}</span>
              </span>
            </n-checkbox>
          </div>
          <p v-else class="confirm-note-extra confirm-note-extra--flush">还没有已配对的设备,可先添加目录,稍后在卡片上指派。</p>
        </n-checkbox-group>
        <n-checkbox v-model:checked="newFolderReceiveOnly" class="ro-check">
          接收模式(只拉不推):只从对端拉取变更,不把本地改动同步出去
        </n-checkbox>
        <div class="add-form-actions">
          <!-- 「取消」只在**用户自己点开**的形态下渲染。表单显隐是 `addFolderOpen || 列表为空`
               (空列表强制展开,首屏不用先点一次「添加」),而取消走的是 toggle —— 空列表时点它
               会把 false 翻成 true,画面被后半句撑着毫无变化(点取消=点展开),残留的 true 还会
               让第一个目录加完后表单赖着不走、并把右上角「＋ 添加」藏进 is-invisible。
               按钮只在这个分支出现时,toggle 才等价于「关闭」。 -->
          <n-button v-if="addFolderOpen" quaternary :disabled="busy" @click="toggleAddFolder">取消</n-button>
          <n-button type="primary" attr-type="submit" :disabled="busy">添加</n-button>
        </div>
      </form>

      <div v-if="status.folders.length === 0" class="empty">还没有共享目录 · 在上方添加第一个</div>
      <div
        v-for="f in status.folders"
        :key="folderKey(f)"
        class="item-card"
        :class="{ 'is-linked': hoverFolderKey === folderKey(f) || (hoverDeviceId !== '' && f.devices.includes(hoverDeviceId)) }"
        @mouseenter="onFolderEnter(f)"
        @mouseleave="onCardLeave"
      >
        <!-- 状态悬浮标签:贴在卡片顶缘外侧,不占标题行空间(内联徽标会让标题与按钮
             整行横移,切换时卡片内容左右跳)。多个共用一个容器 → 同时命中时并排而不打架;
             容器 pointer-events:none 让空隙鼠标穿透到下方按钮,单个徽标可命中以显示
             title 说明(「接收」没有专属操作按钮,只能靠徽标自身的 tooltip 解释)。
             「冲突 N」做成按钮:徽标本身就是收件箱入口,点它直接处理。
             「Git 仅发送/仅接收/双向」同理只靠 title 解释 —— 它没有专属按钮,开关在「编辑目录」里。 -->
        <div v-if="f.receiveOnly || (f.gitSync && f.gitSync !== 'off') || f.paused || outsideNow(f) || conflictCountOf(f) > 0 || gitChangeCountOf(f) > 0 || gitUnpushedCountOf(f) > 0 || hasGitCommitFailure(f)" class="card-floats">
          <span v-if="f.receiveOnly" class="float-badge receive-badge" title="接收模式:只拉不推,本机改动不会同步出去">接收</span>
          <!-- Git 提交同步:模式文案与编辑弹窗的下拉框逐字一致,方向由文字给出;
               双向额外铺一层淡底,一眼能从「只做一边」的两条里分出来;
               目录不是 git 仓库(daemon 实时探测)时转警告态:淡底让位、尾挂警示三角 -->
          <span
            v-if="gitBadgeOf(f)"
            class="float-badge git-badge"
            :class="{ 'git-badge--full': f.gitSync === 'full' && f.gitRepo !== false, 'git-badge--warn': gitBadgeOf(f)!.warn }"
            :title="gitBadgeOf(f)!.tip"
          >
            <svg viewBox="0 0 24 24" width="9" height="9" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <line x1="6" y1="3" x2="6" y2="15" />
              <circle cx="18" cy="6" r="3" />
              <circle cx="6" cy="18" r="3" />
              <path d="M18 9a9 9 0 0 1-9 9" />
            </svg>
            {{ gitBadgeOf(f)!.label }}
            <svg v-if="gitBadgeOf(f)!.warn" viewBox="0 0 24 24" width="9" height="9" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M12 3 2.5 20h19z" />
              <line x1="12" y1="10" x2="12" y2="14" />
              <line x1="12" y1="17" x2="12" y2="17.1" />
            </svg>
          </span>
          <span v-if="f.paused" class="float-badge paused-badge" title="已暂停:不扫描、不广播、不接收;连接与配对照常">已暂停</span>
          <span v-if="outsideNow(f)" class="float-badge paused-badge" :title="scheduleBadgeTip(f)">时段外</span>
          <button
            v-if="conflictCountOf(f) > 0"
            type="button"
            class="float-badge conflict-float"
            :title="`${conflictCountOf(f)} 个冲突副本待处理:两边都改过同一文件,点开逐条选保留哪版`"
            @click="openConflicts(f)"
          >冲突 {{ conflictCountOf(f) }}</button>
          <!-- Git 工作区改动:徽标是入口,点开树形清单,双击文件看与 HEAD 的对比 -->
          <button
            v-if="gitChangeCountOf(f) > 0"
            type="button"
            class="float-badge git-change-float"
            :title="`${gitChangeCountOf(f)} 个文件有未提交改动:点击查看树形清单,双击文件可看与 HEAD 提交的对比`"
            @click="openGitChanges(f)"
          >改动 {{ gitChangeCountOf(f) }}</button>
          <!-- Git 未推送:与「改动 N」相邻但不同色(青绿 vs 紫)—— 两个都是「本机的 git 状态
               还没有外发」,一个未提交、一个未推送。徽标是入口(与「改动 N」同款):
               点开「Git 推送」弹窗,查看该目录的未推送提交并推送;栏头「一键推送」是批量同款 -->
          <button
            v-if="gitUnpushedCountOf(f) > 0"
            type="button"
            class="float-badge git-unpushed-float"
            :title="`${gitUnpushedCountOf(f)} 个提交未推送到远程:点击查看清单并推送;栏头「一键推送」可一并处理所有目录`"
            @click="openGitPush(f)"
          >未推送 {{ gitUnpushedCountOf(f) }}</button>
          <!-- 自动提交失败:对端提交的内容已落地,但本机镜像提交没成功。徽标是入口:
               点开看失败原因、删残留锁、立即重试。该错误不会再渲染下面的通用横幅 -->
          <button
            v-if="hasGitCommitFailure(f)"
            type="button"
            class="float-badge git-commit-fail-float"
            title="自动提交失败:内容已同步到本机,但镜像提交没有成功(通知仍保留)。点击查看原因、删除残留锁或立即重试"
            @click="openGitCommitError(f)"
          >提交失败</button>
        </div>

        <div class="item-top">
          <span class="avatar" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
            </svg>
          </span>
          <span class="item-title">{{ f.path }}</span>
          <!-- 操作成组(.item-actions):窄屏下整组一起落到标题下一行,而不是逐个换行
               留单个按钮孤零零占一行 —— 与设备卡同一套策略。
               六个动作收成数据交给 ActionRail:收起只留一个「更多」占位图标,hover 卡片时摊开。 -->
          <div class="item-actions">
            <ActionRail
              :actions="folderActions(f)"
              :expanded="hoverFolderKey === folderKey(f) || railPinned === folderKey(f)"
              label="目录操作"
              :context="f.path"
              @update:expanded="onRailExpand($event, folderKey(f))"
            />
          </div>
        </div>

        <!-- 目录 ID:跨机同步需两边配置同一 ID 才能对上 -->
        <div class="fid-row">
          <span class="fid-label">目录 ID</span>
          <code class="fid-code break">{{ f.id ?? f.path }}</code>
          <n-tooltip trigger="hover" :style="{ maxWidth: '280px' }">
            <template #trigger>
              <span class="icon-btn">
                <n-button size="tiny" quaternary circle @click="copy(f.id ?? f.path)">
                  <template #icon>
                    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <rect x="9" y="9" width="11" height="11" rx="2" />
                      <path d="M5 15V5a2 2 0 0 1 2-2h10" />
                    </svg>
                  </template>
                </n-button>
              </span>
            </template>
            复制目录 ID
          </n-tooltip>
          <!-- 复制路径:标题行的路径在 hover 时会被 ActionRail 展开的浮层盖住,没法直接选中复制,
               所以在这里(浮层覆盖区之外)给一个同款复制按钮,点一下即复制完整路径 -->
          <n-tooltip trigger="hover" :style="{ maxWidth: '280px' }">
            <template #trigger>
              <span class="icon-btn">
                <n-button size="tiny" quaternary circle @click="copy(f.path)">
                  <template #icon>
                    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                    </svg>
                  </template>
                </n-button>
              </span>
            </template>
            复制目录路径
          </n-tooltip>
        </div>

        <!-- 同步错误横幅:该目录最近一次同步失败的原因(扫描干净后自动消失)。
             自动提交失败不在这里:它有自己的「提交失败」徽标 + 弹窗(原因全文、
             删除残留锁、立即重试都在那边),横幅只会在卡上重复一段没法操作的长文。 -->
        <div v-if="folderErrorOf(f) && !hasGitCommitFailure(f)" class="folder-error" :class="{ 'folder-error--identity': folderErrorOf(f)!.kind?.startsWith('identity') }" role="alert">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" class="folder-error__icon">
            <path d="M12 3 2.5 20h19z" />
            <line x1="12" y1="10" x2="12" y2="14" />
            <line x1="12" y1="17" x2="12" y2="17.1" />
          </svg>
          <div class="folder-error__body">
            <div class="folder-error__msg break">{{ folderErrorOf(f)!.message }}</div>
            <!-- 指纹对照:结构化字段渲染(旧值划掉、新值加粗),比正文里一串数字好找 -->
            <div v-if="identityChangeRows(f).length" class="folder-error__change">
              <span v-for="row in identityChangeRows(f)" :key="row.label" class="folder-error__change-row">
                <span class="folder-error__change-label">{{ row.label }}</span>
                <template v-if="row.same">
                  <span class="folder-error__change-same">{{ row.to }}</span>
                  <span class="folder-error__change-note">未变</span>
                </template>
                <template v-else-if="row.to === undefined">
                  <span class="folder-error__change-old">{{ row.from }}</span>
                  <span class="folder-error__change-arrow">→</span>
                  <span class="folder-error__change-note">读不到</span>
                </template>
                <template v-else>
                  <span class="folder-error__change-old">{{ row.from }}</span>
                  <span class="folder-error__change-arrow">→</span>
                  <span class="folder-error__change-new">{{ row.to }}</span>
                </template>
              </span>
            </div>
            <div class="folder-error__time">
              {{ fmtTime(folderErrorOf(f)!.ts) }} ·
              {{ folderErrorOf(f)!.kind === 'identity-missing' ? '接回正确的盘后下一轮扫描自动恢复' : folderErrorOf(f)!.kind?.startsWith('identity') ? '需人工确认,不会自动恢复' : folderErrorOf(f)!.kind === 'disk-space' ? '释放磁盘空间后自动恢复接收' : '下一轮扫描成功后自动清除' }}
            </div>
          </div>
          <!-- 身份不符(非"目录读不到")才给轻量恢复入口:只更新指纹、不动索引;
               missing 挂的可能是空目录/别的盘,绝不能一键确认,接回正确的盘自愈 -->
          <n-button
            v-if="folderErrorOf(f)!.kind === 'identity-changed' || folderErrorOf(f)!.kind === 'identity-remounted'"
            size="tiny"
            class="folder-error__adopt"
            :disabled="busy"
            @click="askReAdopt(f)"
          >
            <!-- 盾牌与栏头「批量重新采集身份」同款:一眼对上"这俩是一件事" -->
            <template #icon>
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M12 3l7 3v5c0 4.4-2.9 7.9-7 9.4C7.9 18.9 5 15.4 5 11V6l7-3z" />
                <path d="M9 11.5l2 2 4-4" />
              </svg>
            </template>
            重新采集身份
          </n-button>
        </div>

        <!-- 按目录指派可同步的设备:卡片上只读展示,点「编辑」弹窗修改后显式保存 -->
        <div class="fid-devices">
          <div class="device-tags">
            <n-tooltip v-for="d in f.devices" :key="d" trigger="hover" :style="{ maxWidth: '280px' }">
              <template #trigger>
                <span class="device-tag mono" :class="`is-${deviceTagStatus(f, d).key}`">{{ d }}</span>
              </template>
              {{ deviceTagTip(f, d) }}
            </n-tooltip>
            <span v-if="f.devices.length === 0" class="device-tag device-tag-empty">未指派设备</span>
          </div>
          <n-tooltip trigger="hover" :style="{ maxWidth: '280px' }">
            <template #trigger>
              <span class="icon-btn">
                <n-button size="tiny" quaternary circle :disabled="busy" @click="openEditDevices(f)">
                  <template #icon>
                    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <line x1="4" y1="8" x2="20" y2="8" />
                      <circle cx="9" cy="8" r="2" />
                      <line x1="4" y1="16" x2="20" y2="16" />
                      <circle cx="15" cy="16" r="2" />
                    </svg>
                  </template>
                </n-button>
              </span>
            </template>
            编辑设备指派
          </n-tooltip>
        </div>

        <div v-if="progressOf(f)" class="item-progress">
          <div class="progress-bar">
            <div
              class="progress-fill"
              :class="{ 'is-flowing': isActive(progressOf(f)!) }"
              :style="isActive(progressOf(f)!) ? '' : 'width:100%'"
            ></div>
          </div>
          <div class="item-sub">{{ progressText(progressOf(f)!) }}</div>
          <ul v-if="progressOf(f)!.files && progressOf(f)!.files!.length" class="xfer-files">
            <li v-for="tf in visibleFiles(f)" :key="tf.path" class="xfer-file">
              <span class="xfer-file__dir" :title="tf.direction === 'receive' ? '下载中' : '上传中'">{{ tf.direction === 'receive' ? '↓' : '↑' }}</span>
              <span class="xfer-file__name" :title="tf.path">{{ basename(tf.path) }}</span>
              <span class="xfer-file__pct">{{ filePercent(tf) }}%</span>
              <!-- 「优先同步」:让对端把该文件的块插到其限速发送队列最前(幂等,仅接收方向可提) -->
              <button
                v-if="tf.direction === 'receive'"
                class="xfer-file__prio"
                :class="{ 'is-on': tf.priority }"
                :title="tf.priority ? '已优先:对端正把它的块插队发送' : '优先同步:插队到对端发送队列最前'"
                :aria-label="tf.priority ? '已优先同步' : '优先同步'"
                @click="prioritizeFile(f, tf.path)"
              >▲</button>
              <div class="progress-bar xfer-file__bar">
                <div class="progress-fill" :style="{ width: filePercent(tf) + '%' }"></div>
              </div>
            </li>
          </ul>
          <!-- 超过 5 条才出现:收起时只展示前 5 条,避免长列表把卡片撑高、把并列的设备列甩出屏幕 -->
          <n-button
            v-if="progressOf(f)!.files && progressOf(f)!.files!.length > XFER_FILE_LIMIT"
            size="tiny"
            quaternary
            class="xfer-more"
            :aria-expanded="isXferExpanded(f)"
            @click="toggleXferExpand(f)"
          >
            {{ isXferExpanded(f) ? '收起' : `查看全部 ${progressOf(f)!.files!.length} 个文件` }}
            <span class="xfer-more__chev" :class="{ 'is-open': isXferExpanded(f) }" aria-hidden="true">
              <svg viewBox="0 0 12 12" width="10" height="10" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                <path d="M2.5 4.5 6 8l3.5-3.5" />
              </svg>
            </span>
          </n-button>
        </div>
      </div>
    </div>
  </section>

  <!-- 同步周报:入口在栏头动作;弹窗本体就近挂在组件尾(ModalShell 自带遮罩定位) -->
  <WeeklyReportModal :open="reportOpen" @close="reportOpen = false" />
  <GitChangesModal :folder="gitChangesFolder" @close="gitChangesFolder = null" />
  <GitCommitErrorModal :folder="gitCommitErrorFolder" @close="gitCommitErrorFolder = null" />
  <GitLogModal :folder="gitLogFolder" @close="gitLogFolder = null" />
  <GitPushModal :scope="gitPushScope" @close="gitPushScope = null" />
  <EmptyDirsModal :folder="emptyDirsFolder" @close="emptyDirsFolder = null" />
</template>

<style scoped>
/* 目录卡高度压缩:只收留白与行内控件,字号/行高不动。
   `.item-card` 是两栏共用的骨架(写在 style.css),设备卡已按「四连按钮不换行」收过一档,
   这里不能回改骨架 —— 那会把右栏设备卡一起压。scoped 给选择器多挂一个 [data-v],
   稳定压过 style.css 的单类,胜负不依赖样式注入顺序(AGENTS.md 的覆盖约定)。
   逐项:卡片上下内衬 14→10、卡内行距 8→6、标题行图标 30→28(行高由它与
   ActionRail 的 28px「更多」钮决定),目录 ID / 设备指派两行的圆钮已在模板里收成
   tiny(22px;原先 small 28px 的按钮把这两行各自顶到 28),设备行多余的 2px 顶距归零。 */
.item-card {
  gap: 6px;
  padding: 10px 16px;
}

/* `.item-card .item-top` 而不是裸 `.item-top`:style.css 里有 (0,2,0) 的
   `.col--folders .item-top { row-gap: 8px }`,scoped 的单类是 (0,2,0),与它打平后
   会输给「后注入的 style.css」—— 多挂一层类抬到 (0,3,0),靠特异度稳赢。 */
.item-card .item-top {
  row-gap: 6px;
}

.avatar {
  width: 28px;
  height: 28px;
}

.fid-devices {
  margin-top: 0;
}

/* 手机再把目录卡与栏头按钮各收一档:卡内衬 10/16 → 8/12、行距 6 → 5,
   「＋ 添加」34 → 28(与栏头「更多」钮同高,标题行不再被它顶高一截)。 */
@media (max-width: 600px) {
  .item-card {
    gap: 5px;
    padding: 8px 12px;
  }

  /* 行内横向间距同步收窄:卡片窄了,10/8 的缝看起来比桌面宽。
     只动 column-gap,换行时的 row-gap 仍是上面那条 6px。 */
  .item-top {
    column-gap: 8px;
  }

  .fid-row {
    gap: 6px;
  }

  .fid-devices {
    gap: 8px;
  }

  .col-head .add-toggle {
    --n-height: 28px !important;
    font-size: 13px !important;
  }

  /* ---- 添加目录表单:让整张表单落在一屏内 ----
     五台设备的两行勾选项曾把「接收模式」和操作行顶出屏幕。 */
  .add-form {
    padding: 12px;
    gap: 6px;
  }

  /* 设备多选限高滚动:设备再多也只在这块内部滚,不再撑长表单 */
  .add-form .device-checks {
    max-height: 140px;
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: 6px 8px;
    gap: 2px;
  }

  .add-form .device-checks .n-checkbox {
    padding: 2px 0;
  }

  .add-form .device-check-text {
    line-height: 1.3;
  }

  .add-form .device-check-meta {
    font-size: 11px;
  }

  /* 兜底:小屏 + 软键盘/错误行仍比可视区高时,操作行钉在滚动区底部,
     「添加 / 取消」始终可点;不溢出时 sticky 不生效,与普通行外观一致。
     负边距让底色与上边线铺满表单内衬,半透明卡面下用磨砂兜底玻璃档。 */
  .add-form .add-form-actions {
    position: sticky;
    bottom: 0;
    z-index: 1;
    margin: 2px -12px -12px;
    padding: 8px 12px;
    background: var(--card);
    backdrop-filter: var(--glass-blur, none);
    border-top: 1px solid var(--border);
    border-radius: 0 0 var(--radius) var(--radius);
  }
}
</style>
