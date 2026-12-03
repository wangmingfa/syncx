import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ControlServerDeps } from '../deps.js';
import type { SyncAction, SyncDirection, SyncHistoryFilter } from '../../history.js';
import { getHistoryMaxEvents } from '../../history.js';
import { EMPTY_DIRS_MAX } from '../../empty-dirs.js';
import { GIT_LOG_LIMIT, MAX_GIT_LOG_LIMIT } from '../../git-monitor.js';
import { pathname, readBody, redirect, sendJson } from '../helpers.js';

/** fallback 版本页的 HTML 转义(与 ui-fallback 的 escapeHtml 同款)。 */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * 解析历史查询的公共参数(GET /api/folders/history 与 GET /api/history 共用):
 * limit(clamp 到保留上限)、direction、device、action、q。
 * 非法取值返回 { error } 而不是默默忽略 —— 参数打错时静默等于全量,比报错更难查。
 */
function parseHistoryQuery(
  url: URL,
): { error: string } | { limit?: number; filter: SyncHistoryFilter } {
  let limit: number | undefined;
  const rawLimit = url.searchParams.get('limit');
  if (rawLimit !== null && rawLimit !== '') {
    const n = Number(rawLimit);
    if (!Number.isFinite(n) || n < 1) {
      return { error: 'limit must be a positive integer' };
    }
    limit = Math.min(Math.floor(n), getHistoryMaxEvents());
  }
  const directionRaw = url.searchParams.get('direction');
  const actionRaw = url.searchParams.get('action');
  const bad: string[] = [];
  if (directionRaw && directionRaw !== 'local' && directionRaw !== 'remote') bad.push('direction');
  if (actionRaw && !['add', 'update', 'delete', 'conflict', 'drift'].includes(actionRaw)) bad.push('action');
  if (bad.length > 0) {
    return { error: `invalid ${bad.join(', ')} parameter` };
  }
  return {
    limit,
    filter: {
      direction: (directionRaw || undefined) as SyncDirection | undefined,
      action: (actionRaw || undefined) as SyncAction | undefined,
      deviceId: url.searchParams.get('device') || undefined,
      query: url.searchParams.get('q') || undefined,
    },
  };
}

/** 目录域:目录增删(表单 + JSON API)、设备指派、gitignore 开关、同步记录查询。 */
export async function tryFolderRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ControlServerDeps,
): Promise<boolean> {
  const { addFolder, removeFolder, setFolderDevices, setFolderUseGitignore, setFolderPaused, setFolderFilePaused, setFolderSchedule, setFolderGitSync, setFolderConflictPolicy, setFolderGitStripCoAuthored, setFolderE2E, setFolderOnDemand, setFolderOnDemandDir, prioritizeTransfer, materializeFile, getFolderIgnoreInfo, setFolderIgnoreLines, testFolderIgnore, reAdoptFolderIdentity, reAdoptAllIdentities, getFolderHistory, getGlobalHistory, getWeeklyReport, clearFolderHistory, listFolderConflicts, resolveFolderConflict, conflictFilePair, applyConflictMerge, cleanIdenticalConflicts, diffFolder, compareFolder, readFilePair, applyFileSync, listFolderVersions, restoreFolderVersion, deleteFolderVersion, getFolderVersionContent, rollbackFolder, setScheduleOverride, setCalendarOverride, getCalendar, listGitChanges, readGitDiff, listGitLog, listGitCommitFiles, readGitCommitDiff, listUnpushedByFolder, pushGitFolder, stripGitCoAuthoredUnpushed, getGitAutoCommitStatus, deleteGitIndexLock, retryGitAutoCommit, listEmptyDirs, deleteEmptyDirs } = deps;
  const path = req.url ? pathname(req.url) : '/';

  // Form POST /folders : add or (via _method=DELETE) remove a folder
  if (req.method === 'POST' && path === '/folders') {
    const params = new URLSearchParams(await readBody(req));
    const method = params.get('_method');
    if (method === 'DELETE' && removeFolder) {
      const p = params.get('path');
      if (p) removeFolder(p, { purgeIndex: params.get('purgeIndex') === '1' });
      redirect(res, '/');
      return true;
    }
    const p = params.get('path') ?? '';
    const devicesRaw = params.get('devices') ?? '';
    const devices = devicesRaw.split(',').map((s) => s.trim()).filter(Boolean);
    const receiveOnly = params.get('receiveOnly') === '1' || params.get('receiveOnly') === 'true';
    if (p && addFolder) {
      addFolder(p, devices, undefined, receiveOnly);
      redirect(res, '/?msg=shared folder added');
      return true;
    }
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'path is required' }));
    return true;
  }

  // Legacy JSON API: POST /api/folders
  if (req.method === 'POST' && path === '/api/folders' && addFolder) {
    try {
      const raw = await readBody(req);
      const body = raw === '' ? {} : JSON.parse(raw);
      if (typeof (body as any).path !== 'string' || (body as any).path === '') {
        sendJson(res, 400, { error: 'path is required' });
        return true;
      }
      const devices = ((body as any).devices ?? []).filter((d: unknown): d is string => typeof d === 'string');
      const id = typeof (body as any).id === 'string' && (body as any).id !== '' ? (body as any).id : undefined;
      const receiveOnly = (body as any).receiveOnly === true;
      const created = addFolder((body as any).path, devices, id, receiveOnly);
      sendJson(res, 201, { ok: true, created });
    } catch {
      sendJson(res, 400, { error: 'invalid json body' });
    }
    return true;
  }

  // POST /api/folders/devices : 精确设置某目录的设备列表(按目录多选设备)
  if (req.method === 'POST' && path === '/api/folders/devices' && setFolderDevices) {
    try {
      const raw = await readBody(req);
      const body = raw === '' ? {} : JSON.parse(raw);
      if (typeof (body as any).path !== 'string' || (body as any).path === '') {
        sendJson(res, 400, { error: 'path is required' });
        return true;
      }
      const devices = ((body as any).devices ?? []).filter((d: unknown): d is string => typeof d === 'string');
      setFolderDevices((body as any).path, devices);
      sendJson(res, 200, { ok: true });
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : 'invalid json body' });
    }
    return true;
  }

  // POST /api/folders/gitignore : 设置某目录是否遵循 .gitignore 忽略规则
  if (req.method === 'POST' && path === '/api/folders/gitignore' && setFolderUseGitignore) {
    try {
      const raw = await readBody(req);
      const body = raw === '' ? {} : JSON.parse(raw);
      if (typeof (body as any).path !== 'string' || (body as any).path === '') {
        sendJson(res, 400, { error: 'path is required' });
        return true;
      }
      setFolderUseGitignore((body as any).path, (body as any).enabled !== false);
      sendJson(res, 200, { ok: true });
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : 'invalid json body' });
    }
    return true;
  }

  // POST /api/folders/pause : 设置某目录是否暂停同步(数据面停摆,控制面照常)
  if (req.method === 'POST' && path === '/api/folders/pause' && setFolderPaused) {
    try {
      const raw = await readBody(req);
      const body = raw === '' ? {} : JSON.parse(raw);
      if (typeof (body as any).folderId !== 'string' || (body as any).folderId === '') {
        sendJson(res, 400, { error: 'folderId is required' });
        return true;
      }
      setFolderPaused((body as any).folderId, (body as any).paused === true);
      sendJson(res, 200, { ok: true });
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : 'invalid json body' });
    }
    return true;
  }

  // POST /api/folders/schedule { folderId, schedule } : 设置某目录的同步时段。
  // schedule 是规则数组(见 schedule.ts),兼容旧的 `HH:MM-HH:MM` 字符串;
  // null/空 = 清除(全天同步)。结构不合法的片段由后端 normalizeSchedule 丢弃并回退
  // 「不设限」—— 时段是节流手段,坏数据绝不把目录锁死。
  if (req.method === 'POST' && path === '/api/folders/schedule' && setFolderSchedule) {
    try {
      const raw = await readBody(req);
      const body = raw === '' ? {} : JSON.parse(raw);
      const folderId = (body as { folderId?: unknown }).folderId;
      const schedule = (body as { schedule?: unknown }).schedule;
      if (typeof folderId !== 'string' || folderId === '') {
        sendJson(res, 400, { error: 'folderId is required' });
        return true;
      }
      if (schedule !== null && schedule !== undefined && typeof schedule !== 'string' && !Array.isArray(schedule)) {
        sendJson(res, 400, { error: 'schedule must be a rule array (or legacy "HH:MM-HH:MM" string), null to clear' });
        return true;
      }
      setFolderSchedule(folderId, schedule ?? null);
      sendJson(res, 200, { ok: true });
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '设置同步时段失败' });
    }
    return true;
  }

  // POST /api/schedule/override { minutes } : 临时放行时段约束(全域生效,minutes ≤ 0 = 取消)。
  // 只解时段,不解手动暂停与电源守卫;到期时刻落盘,重启不失控。
  if (req.method === 'POST' && path === '/api/schedule/override' && setScheduleOverride) {
    try {
      const raw = await readBody(req);
      const body = raw === '' ? {} : (JSON.parse(raw) as { minutes?: unknown });
      const minutes = body.minutes;
      if (typeof minutes !== 'number' || !Number.isFinite(minutes)) {
        sendJson(res, 400, { error: 'minutes must be a number (<= 0 to cancel)' });
        return true;
      }
      const until = setScheduleOverride(minutes);
      sendJson(res, 200, { ok: true, until });
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '临时放行失败' });
    }
    return true;
  }

  // POST /api/calendar/override { date, type } : 手动覆盖某天的日历身份(公司假 / 补班)。
  // type = 'workday' | 'holiday' | null(撤销覆盖);覆盖优先于自动拉取的数据。
  if (req.method === 'POST' && path === '/api/calendar/override' && setCalendarOverride) {
    try {
      const raw = await readBody(req);
      const body = raw === '' ? {} : (JSON.parse(raw) as { date?: unknown; type?: unknown });
      if (typeof body.date !== 'string') {
        sendJson(res, 400, { error: 'date must be a string (YYYY-MM-DD)' });
        return true;
      }
      if (body.type !== null && body.type !== 'workday' && body.type !== 'holiday') {
        sendJson(res, 400, { error: "type must be 'workday' | 'holiday' | null" });
        return true;
      }
      setCalendarOverride(body.date, body.type as 'workday' | 'holiday' | null);
      sendJson(res, 200, { ok: true });
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '日历覆盖失败' });
    }
    return true;
  }

  // GET /api/calendar?year=YYYY : 某年日历(自动拉取数据 + 手动覆盖),供日历面板渲染。
  if (req.method === 'GET' && path === '/api/calendar' && getCalendar) {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const rawYear = url.searchParams.get('year');
      const year = rawYear === null || rawYear === '' ? new Date().getFullYear() : Number(rawYear);
      if (!Number.isInteger(year) || year < 1970 || year > 2100) {
        sendJson(res, 400, { error: 'year must be an integer between 1970 and 2100' });
        return true;
      }
      sendJson(res, 200, getCalendar(year));
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '读取日历失败' });
    }
    return true;
  }

  // POST /api/folders/git-sync { folderId, mode } : 设置某目录的 git 提交同步模式。
  // mode 取 off / send / receive / full;非法值 400。
  if (req.method === 'POST' && path === '/api/folders/git-sync' && setFolderGitSync) {
    try {
      const raw = await readBody(req);
      const body = raw === '' ? {} : JSON.parse(raw);
      const folderId = (body as { folderId?: unknown }).folderId;
      const mode = (body as { mode?: unknown }).mode;
      if (typeof folderId !== 'string' || folderId === '') {
        sendJson(res, 400, { error: 'folderId is required' });
        return true;
      }
      if (mode !== 'off' && mode !== 'send' && mode !== 'receive' && mode !== 'full') {
        sendJson(res, 400, { error: 'mode must be one of: off, send, receive, full' });
        return true;
      }
      setFolderGitSync(folderId, mode);
      sendJson(res, 200, { ok: true });
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '设置 git 同步模式失败' });
    }
    return true;
  }

  // POST /api/folders/conflict-policy { folderId, policy } : 设置某目录的冲突自动处理策略。
  // policy 取 keep-both / newest-wins / local-wins;非法值 400。
  if (req.method === 'POST' && path === '/api/folders/conflict-policy' && setFolderConflictPolicy) {
    try {
      const raw = await readBody(req);
      const body = raw === '' ? {} : JSON.parse(raw);
      const folderId = (body as { folderId?: unknown }).folderId;
      const policy = (body as { policy?: unknown }).policy;
      if (typeof folderId !== 'string' || folderId === '') {
        sendJson(res, 400, { error: 'folderId is required' });
        return true;
      }
      if (policy !== 'keep-both' && policy !== 'newest-wins' && policy !== 'local-wins') {
        sendJson(res, 400, { error: 'policy must be one of: keep-both, newest-wins, local-wins' });
        return true;
      }
      setFolderConflictPolicy(folderId, policy);
      sendJson(res, 200, { ok: true });
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '设置冲突策略失败' });
    }
    return true;
  }

  // POST /api/folders/git-strip-co-authored { folderId, on } : 镜像提交剔除 Co-Authored-By 行。
  // on 必须是布尔(与 onDemand/paused 同款严格校验);开启只影响本机**之后**落库的镜像
  // 提交信息,历史提交与中继给其余对端的原始通知都不动。
  if (req.method === 'POST' && path === '/api/folders/git-strip-co-authored' && setFolderGitStripCoAuthored) {
    try {
      const raw = await readBody(req);
      const body = raw === '' ? {} : JSON.parse(raw);
      const folderId = (body as { folderId?: unknown }).folderId;
      const on = (body as { on?: unknown }).on;
      if (typeof folderId !== 'string' || folderId === '') {
        sendJson(res, 400, { error: 'folderId is required' });
        return true;
      }
      if (typeof on !== 'boolean') {
        sendJson(res, 400, { error: 'on must be a boolean' });
        return true;
      }
      setFolderGitStripCoAuthored(folderId, on);
      sendJson(res, 200, { ok: true });
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '设置 Co-Authored-By 剔除失败' });
    }
    return true;
  }

  // POST /api/folders/e2e { folderId, passphrase?, untrusted? } : 端到端加密口令 / 不可信名单。
  // 键出现才改:passphrase 传新口令(≥4 字符)或 null/'' 清除;untrusted 传字符串数组或 null 清空。
  // 口令校验/名单校验(须在 devices 内)在 devices.setFolderE2E,错误原样透出 400。
  if (req.method === 'POST' && path === '/api/folders/e2e' && setFolderE2E) {
    try {
      const raw = await readBody(req);
      const body = raw === '' ? {} : (JSON.parse(raw) as Record<string, unknown>);
      const folderId = body.folderId;
      if (typeof folderId !== 'string' || folderId === '') {
        sendJson(res, 400, { error: 'folderId is required' });
        return true;
      }
      const patch: { passphrase?: string | null; untrusted?: string[] | null } = {};
      if ('passphrase' in body) {
        const p = body.passphrase;
        if (p !== null && typeof p !== 'string') {
          sendJson(res, 400, { error: 'passphrase must be a string or null' });
          return true;
        }
        patch.passphrase = p === null ? '' : p;
      }
      if ('untrusted' in body) {
        const u = body.untrusted;
        if (u !== null && (!Array.isArray(u) || u.some((x) => typeof x !== 'string'))) {
          sendJson(res, 400, { error: 'untrusted must be an array of device ids or null' });
          return true;
        }
        patch.untrusted = u === null ? null : (u as string[]);
      }
      setFolderE2E(folderId, patch);
      sendJson(res, 200, { ok: true });
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '设置端到端加密失败' });
    }
    return true;
  }

  // POST /api/folders/on-demand { folderId, onDemand } : 按需同步开关(稀疏文件)。
  // onDemand 必须是布尔(与 receiveOnly/paused 同款严格校验);开=之后对端非空文件
  // 只记占位不落盘,已占位的文件在文件管理器里点「下载」拉回。
  if (req.method === 'POST' && path === '/api/folders/on-demand' && setFolderOnDemand) {
    try {
      const raw = await readBody(req);
      const body = raw === '' ? {} : JSON.parse(raw);
      const folderId = (body as { folderId?: unknown }).folderId;
      const on = (body as { onDemand?: unknown }).onDemand;
      if (typeof folderId !== 'string' || folderId === '') {
        sendJson(res, 400, { error: 'folderId is required' });
        return true;
      }
      if (typeof on !== 'boolean') {
        sendJson(res, 400, { error: 'onDemand must be a boolean' });
        return true;
      }
      setFolderOnDemand(folderId, on);
      sendJson(res, 200, { ok: true });
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '设置按需同步失败' });
    }
    return true;
  }

  // POST /api/folders/on-demand-dir { folderId, path, onDemand } : 选择性同步 ——
  // 把某个子目录加入/移出按需前缀名单。命中的子树里对端非空文件只记占位、不落盘,
  // 在文件管理器里逐个点「下载」再拉回。path 为共享目录内相对路径(不含根),
  // onDemand=true 加入 / false 移出(幂等)。整目录开关走 /api/folders/on-demand。
  if (req.method === 'POST' && path === '/api/folders/on-demand-dir' && setFolderOnDemandDir) {
    try {
      const raw = await readBody(req);
      const body = raw === '' ? {} : JSON.parse(raw);
      const folderId = (body as { folderId?: unknown }).folderId;
      const p = (body as { path?: unknown }).path;
      const on = (body as { onDemand?: unknown }).onDemand;
      if (typeof folderId !== 'string' || folderId === '') {
        sendJson(res, 400, { error: 'folderId is required' });
        return true;
      }
      if (typeof p !== 'string' || p === '') {
        sendJson(res, 400, { error: 'path is required' });
        return true;
      }
      if (typeof on !== 'boolean') {
        sendJson(res, 400, { error: 'onDemand must be a boolean' });
        return true;
      }
      setFolderOnDemandDir(folderId, p, on);
      sendJson(res, 200, { ok: true });
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '设置子目录按需失败' });
    }
    return true;
  }

  // POST /api/folders/materialize { folderId, path } : 按需同步的「下载」——
  // 把一个占位文件真正拉回本地。返回 200 只代表**已开始拉取**(块收齐才落地),
  // 进度看传输统计,完成后该行自动从「未下载」变实体。
  if (req.method === 'POST' && path === '/api/folders/materialize' && materializeFile) {
    try {
      const raw = await readBody(req);
      const body = raw === '' ? {} : JSON.parse(raw);
      const folderId = (body as { folderId?: unknown }).folderId;
      const p = (body as { path?: unknown }).path;
      if (typeof folderId !== 'string' || folderId === '') {
        sendJson(res, 400, { error: 'folderId is required' });
        return true;
      }
      if (typeof p !== 'string' || p === '') {
        sendJson(res, 400, { error: 'path is required' });
        return true;
      }
      await materializeFile(folderId, p);
      sendJson(res, 200, { ok: true });
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '下载请求失败' });
    }
    return true;
  }

  // POST /api/folders/pause-file { folderId, path, paused } : 单文件暂停。
  // 冻结 = 该路径双向停摆(本机改动不外推、对端改动/删除不落地),文件留在盘上与索引里;
  // 与「忽略」不同:不删本地、不进 .syncxignore,恢复后下一轮索引交换自然收敛。
  if (req.method === 'POST' && path === '/api/folders/pause-file' && setFolderFilePaused) {
    try {
      const raw = await readBody(req);
      const body = raw === '' ? {} : JSON.parse(raw);
      const folderId = (body as { folderId?: unknown }).folderId;
      const p = (body as { path?: unknown }).path;
      const paused = (body as { paused?: unknown }).paused;
      if (typeof folderId !== 'string' || folderId === '') {
        sendJson(res, 400, { error: 'folderId is required' });
        return true;
      }
      if (typeof p !== 'string' || p === '') {
        sendJson(res, 400, { error: 'path is required' });
        return true;
      }
      if (typeof paused !== 'boolean') {
        sendJson(res, 400, { error: 'paused must be a boolean' });
        return true;
      }
      setFolderFilePaused(folderId, p, paused);
      sendJson(res, 200, { ok: true });
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '设置单文件暂停失败' });
    }
    return true;
  }

  // POST /api/folders/prioritize { folderId, path } : 「优先同步」某个在传文件。
  // 幂等:该文件此刻没在收就是空操作;在收则让对端发送队列把它的块插到最前。
  if (req.method === 'POST' && path === '/api/folders/prioritize' && prioritizeTransfer) {
    try {
      const raw = await readBody(req);
      const body = raw === '' ? {} : JSON.parse(raw);
      const folderId = (body as { folderId?: unknown }).folderId;
      const p = (body as { path?: unknown }).path;
      if (typeof folderId !== 'string' || folderId === '') {
        sendJson(res, 400, { error: 'folderId is required' });
        return true;
      }
      if (typeof p !== 'string' || p === '') {
        sendJson(res, 400, { error: 'path is required' });
        return true;
      }
      prioritizeTransfer(folderId, p);
      sendJson(res, 200, { ok: true });
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '优先同步请求失败' });
    }
    return true;
  }

  // GET /api/folders/ignore?folderId=xxx : 忽略规则编辑器数据(.syncxignore 原始行 +
  // 内置默认行 + useGitignore)。规则本体在磁盘上,这里只读不回写配置。
  if (req.method === 'GET' && req.url && path === '/api/folders/ignore' && getFolderIgnoreInfo) {
    const url = new URL(req.url, 'http://localhost');
    const folderId = url.searchParams.get('folderId');
    if (!folderId) {
      sendJson(res, 400, { error: 'folderId is required' });
      return true;
    }
    try {
      sendJson(res, 200, getFolderIgnoreInfo(folderId));
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '读取忽略规则失败' });
    }
    return true;
  }

  // POST /api/folders/ignore { folderId, lines } : 保存 .syncxignore 并立即生效。
  if (req.method === 'POST' && path === '/api/folders/ignore' && setFolderIgnoreLines) {
    try {
      const raw = await readBody(req);
      const body = raw === '' ? {} : JSON.parse(raw);
      const folderId = (body as { folderId?: unknown }).folderId;
      const lines = (body as { lines?: unknown }).lines;
      if (typeof folderId !== 'string' || folderId === '') {
        sendJson(res, 400, { error: 'folderId is required' });
        return true;
      }
      if (!Array.isArray(lines) || lines.some((l) => typeof l !== 'string')) {
        sendJson(res, 400, { error: 'lines must be an array of strings' });
        return true;
      }
      setFolderIgnoreLines(folderId, lines as string[]);
      sendJson(res, 200, { ok: true });
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '保存忽略规则失败' });
    }
    return true;
  }

  // POST /api/folders/ignore/test { folderId, path, lines? } : 实时测试器。
  // 带 lines(编辑器草稿)时预测「按这份规则保存后」的结果,不带则按磁盘现状。
  if (req.method === 'POST' && path === '/api/folders/ignore/test' && testFolderIgnore) {
    try {
      const raw = await readBody(req);
      const body = raw === '' ? {} : JSON.parse(raw);
      const folderId = (body as { folderId?: unknown }).folderId;
      const p = (body as { path?: unknown }).path;
      const lines = (body as { lines?: unknown }).lines;
      if (typeof folderId !== 'string' || folderId === '') {
        sendJson(res, 400, { error: 'folderId is required' });
        return true;
      }
      if (typeof p !== 'string' || p === '') {
        sendJson(res, 400, { error: 'path is required' });
        return true;
      }
      if (lines !== undefined && (!Array.isArray(lines) || lines.some((l) => typeof l !== 'string'))) {
        sendJson(res, 400, { error: 'lines must be an array of strings' });
        return true;
      }
      sendJson(res, 200, testFolderIgnore(folderId, p, lines as string[] | undefined));
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '忽略规则测试失败' });
    }
    return true;
  }

  // POST /api/folders/re-adopt-identity { folderId } : 「目录不可信」时重新采集身份指纹。
  // 仅更新 folderIdentity(索引/实例不动);目录不可读时后端拒绝(400 + 原因)。
  if (req.method === 'POST' && path === '/api/folders/re-adopt-identity' && reAdoptFolderIdentity) {
    try {
      const raw = await readBody(req);
      const body = raw === '' ? {} : JSON.parse(raw);
      const folderId = (body as { folderId?: unknown }).folderId;
      if (typeof folderId !== 'string' || folderId === '') {
        sendJson(res, 400, { error: 'folderId is required' });
        return true;
      }
      reAdoptFolderIdentity(folderId);
      sendJson(res, 200, { ok: true });
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '采集身份失败' });
    }
    return true;
  }

  // GET /api/folders/history?folderId=xxx[&limit=N][&direction=local|remote][&device=ID]
  //     [&action=add|update|delete|conflict|drift][&q=关键词]
  // : 读取某目录的同步记录(服务端筛选,倒序)。响应除事件外还带 total/matched/oldestTs/
  // maxRetention,前端「共 N 条 / 最早记录 / 加载更多」全靠这几个口径,不再靠猜加载长度。
  if (req.method === 'GET' && req.url && path === '/api/folders/history' && getFolderHistory) {
    const url = new URL(req.url, 'http://localhost');
    const folderId = url.searchParams.get('folderId');
    if (!folderId) {
      sendJson(res, 400, { error: 'folderId is required' });
      return true;
    }
    const parsed = parseHistoryQuery(url);
    if ('error' in parsed) {
      sendJson(res, 400, { error: parsed.error });
      return true;
    }
    sendJson(res, 200, getFolderHistory(folderId, parsed.limit, parsed.filter));
    return true;
  }

  // GET /api/report/weekly : 同步周报 —— 近 7 天变更/冲突/对端活跃度汇总(纯读)。
  if (req.method === 'GET' && path === '/api/report/weekly' && getWeeklyReport) {
    sendJson(res, 200, getWeeklyReport());
    return true;
  }

  // GET /api/history[&limit=..&direction=..&device=..&action=..&q=..]
  // : 全局时间线 —— 汇总各目录记录按时间归并(条目带 folderPath)。参数与单目录查询同义。
  if (req.method === 'GET' && req.url && path === '/api/history' && getGlobalHistory) {
    const url = new URL(req.url, 'http://localhost');
    const parsed = parseHistoryQuery(url);
    if ('error' in parsed) {
      sendJson(res, 400, { error: parsed.error });
      return true;
    }
    sendJson(res, 200, getGlobalHistory(parsed.limit, parsed.filter));
    return true;
  }

  // GET /history : 全局时间线页(fallback UI,服务端渲染、无 JS;只读,无表单动作)。
  if (req.method === 'GET' && req.url && path === '/history' && getGlobalHistory) {
    interface HistoryRow {
      ts: number;
      folderPath?: string;
      path: string;
      action: string;
      direction: string;
      deviceId?: string;
    }
    let events: HistoryRow[] = [];
    let errorText = '';
    try {
      const result = getGlobalHistory(200, {}) as { events?: HistoryRow[] };
      events = result.events ?? [];
    } catch (e) {
      errorText = e instanceof Error ? e.message : '读取同步记录失败';
    }
    const actionZh: Record<string, string> = { add: '新增', update: '修改', delete: '删除', conflict: '冲突', drift: '漂移' };
    const rows = events
      .map((ev) => {
        const dir = ev.direction === 'local' ? '本地' : `对端${ev.deviceId ? `:${escapeHtml(ev.deviceId)}` : ''}`;
        const conflict = ev.action === 'conflict' ? ' class="conflict"' : '';
        return (
          `<tr${conflict}><td>${escapeHtml(new Date(ev.ts).toLocaleString())}</td>` +
          `<td>${escapeHtml(ev.folderPath ?? '')}</td>` +
          `<td>${escapeHtml(actionZh[ev.action] ?? ev.action)}</td>` +
          `<td>${dir}</td>` +
          `<td>${escapeHtml(ev.path)}</td></tr>`
        );
      })
      .join('');
    const body = errorText
      ? `<p class="error">${escapeHtml(errorText)}</p>`
      : events.length === 0
        ? '<p class="muted">还没有同步记录</p>'
        : `<p class="muted">仅展示最近 200 条 · 各目录分别保留最近 2000 条</p>` +
          `<table><tr><th>时间</th><th>目录</th><th>动作</th><th>方向</th><th>路径</th></tr>${rows}</table>`;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<h1>同步记录 · 全部目录</h1>${body}<p><a href="/">← 返回</a></p>`);
    return true;
  }

  // GET /versions?folder=xxx : 某目录的文件版本页(fallback UI,服务端渲染)。
  // 恢复/删除经由 /actions 的表单提交(devices.ts),保持 fallback 全程无 JS。
  if (req.method === 'GET' && req.url && path === '/versions' && listFolderVersions) {
    const url = new URL(req.url, 'http://localhost');
    const folderId = url.searchParams.get('folder');
    if (!folderId) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<p>missing folder parameter</p><a href="/">返回</a>');
      return true;
    }
    let versions: Array<{ file: string; path: string; size: number; mtime: number }> = [];
    let errorText = '';
    try {
      const list = listFolderVersions(folderId) as { versions?: typeof versions };
      versions = list.versions ?? [];
    } catch (e) {
      errorText = e instanceof Error ? e.message : '读取版本失败';
    }
    const fmtSize = (n: number): string =>
      n >= 1073741824 ? `${(n / 1073741824).toFixed(1)} GB`
      : n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB`
      : n >= 1024 ? `${(n / 1024).toFixed(1)} KB`
      : `${n} B`;
    const rows = versions
      .map((v) => {
        const back = encodeURIComponent(`/versions?folder=${folderId}`);
        const restore =
          `<form method="post" action="/actions" style="display:inline">` +
          `<input type="hidden" name="action" value="restore-version">` +
          `<input type="hidden" name="folderId" value="${escapeHtml(folderId)}">` +
          `<input type="hidden" name="file" value="${escapeHtml(v.file)}">` +
          `<input type="hidden" name="back" value="${back}">` +
          `<button type="submit" class="btn-sm">恢复</button></form>`;
        const del =
          `<form method="post" action="/actions" style="display:inline">` +
          `<input type="hidden" name="action" value="delete-version">` +
          `<input type="hidden" name="folderId" value="${escapeHtml(folderId)}">` +
          `<input type="hidden" name="file" value="${escapeHtml(v.file)}">` +
          `<input type="hidden" name="back" value="${back}">` +
          `<button type="submit" class="btn-sm">删除</button></form>`;
        const time = new Date(v.mtime).toLocaleString();
        return `<tr><td>${escapeHtml(v.path)}</td><td>${fmtSize(v.size)}</td><td>${escapeHtml(time)}</td><td>${restore} ${del}</td></tr>`;
      })
      .join('');
    const body = errorText
      ? `<p class="error">${escapeHtml(errorText)}</p>`
      : versions.length === 0
        ? '<p class="muted">暂无版本留档(文件被对端覆盖修改时会自动留档旧内容)</p>'
        : `<table><tr><th>原始路径</th><th>大小</th><th>留档时间</th><th>操作</th></tr>${rows}</table>`;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(
      `<h1>文件版本 · ${escapeHtml(folderId)}</h1>${body}<p><a href="/">← 返回</a></p>`,
    );
    return true;
  }

  // GET /api/folders/versions?folderId=xxx : 某目录的文件版本列表
  // (对端覆盖修改前自动留档,见 executor 的 snapshotVersion)。
  if (req.method === 'GET' && req.url && path === '/api/folders/versions' && listFolderVersions) {
    const url = new URL(req.url, 'http://localhost');
    const folderId = url.searchParams.get('folderId');
    if (!folderId) {
      sendJson(res, 400, { error: 'folderId is required' });
      return true;
    }
    try {
      sendJson(res, 200, listFolderVersions(folderId));
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '读取版本失败' });
    }
    return true;
  }

  // POST /api/folders/versions/restore : 把某个版本恢复回共享目录原路径
  // (当前内容会先留档一份,恢复动作可逆)。
  if (req.method === 'POST' && path === '/api/folders/versions/restore' && restoreFolderVersion) {
    try {
      const raw = await readBody(req);
      const body = raw === '' ? {} : JSON.parse(raw);
      const folderId = (body as { folderId?: unknown }).folderId;
      const file = (body as { file?: unknown }).file;
      if (typeof folderId !== 'string' || folderId === '' || typeof file !== 'string' || file === '') {
        sendJson(res, 400, { error: 'folderId and file are required' });
        return true;
      }
      restoreFolderVersion(folderId, file);
      sendJson(res, 200, { ok: true });
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '恢复失败' });
    }
    return true;
  }

  // POST /api/folders/versions/delete : 删除单个版本文件(不可逆,需前端二次确认)。
  if (req.method === 'POST' && path === '/api/folders/versions/delete' && deleteFolderVersion) {
    try {
      const raw = await readBody(req);
      const body = raw === '' ? {} : JSON.parse(raw);
      const folderId = (body as { folderId?: unknown }).folderId;
      const file = (body as { file?: unknown }).file;
      if (typeof folderId !== 'string' || folderId === '' || typeof file !== 'string' || file === '') {
        sendJson(res, 400, { error: 'folderId and file are required' });
        return true;
      }
      deleteFolderVersion(folderId, file);
      sendJson(res, 200, { ok: true });
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '删除失败' });
    }
    return true;
  }

  // GET /api/folders/versions/content?folderId=xxx&file=yyy : 读取单个版本文件内容
  // (时间机器:任意两版对比)。超大/二进制只回状态不回内容,与文件对比页同一口径。
  if (req.method === 'GET' && req.url && path === '/api/folders/versions/content' && getFolderVersionContent) {
    const url = new URL(req.url, 'http://localhost');
    const folderId = url.searchParams.get('folderId');
    const file = url.searchParams.get('file');
    if (!folderId || !file) {
      sendJson(res, 400, { error: 'folderId and file are required' });
      return true;
    }
    try {
      sendJson(res, 200, getFolderVersionContent(folderId, file));
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '读取版本内容失败' });
    }
    return true;
  }

  // POST /api/folders/rollback : 文件时间机器 —— 整目录回滚到目标时刻。
  // dryRun(缺省即 true)只回计划;显式 dryRun:false 才执行。ts 为毫秒时间戳。
  if (req.method === 'POST' && path === '/api/folders/rollback' && rollbackFolder) {
    try {
      const raw = await readBody(req);
      const body = raw === '' ? {} : (JSON.parse(raw) as Record<string, unknown>);
      const folderId = body.folderId;
      const ts = body.ts;
      if (typeof folderId !== 'string' || folderId === '') {
        sendJson(res, 400, { error: 'folderId is required' });
        return true;
      }
      if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) {
        sendJson(res, 400, { error: 'ts must be a positive number (ms)' });
        return true;
      }
      if (ts > Date.now() + 60_000) {
        sendJson(res, 400, { error: '目标时间不能晚于现在' });
        return true;
      }
      const dryRun = body.dryRun !== false;
      sendJson(res, 200, rollbackFolder(folderId, ts, dryRun));
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '回滚失败' });
    }
    return true;
  }

  // GET /api/folders/diff?folderId=xxx&device=yyy : 与指定对端对比同一目录 id 的内容
  // (诊断用,只读:不改动任何一端的状态,见 docs/adr/0013)
  if (req.method === 'GET' && req.url && path === '/api/folders/diff' && diffFolder) {
    const url = new URL(req.url, 'http://localhost');
    const folderId = url.searchParams.get('folderId');
    const device = url.searchParams.get('device');
    if (!folderId || !device) {
      sendJson(res, 400, { error: 'folderId and device are required' });
      return true;
    }
    try {
      sendJson(res, 200, await diffFolder(folderId, device));
    } catch (e) {
      // 设备离线 / 对端版本过旧 / 目录未共享给它:都是「这次比不了」,如实回原因
      sendJson(res, 400, { error: e instanceof Error ? e.message : '对比失败' });
    }
    return true;
  }

  // GET /api/folders/compare?folderId=xxx&device=yyy : 双栏对比页的数据源 ——
  // 差异分类之外再带上两侧条目清单(目录结构对齐视图需要看到「两边都一样的那些」)。
  // 与 /api/folders/diff 同源、同样只读。
  if (req.method === 'GET' && req.url && path === '/api/folders/compare' && compareFolder) {
    const url = new URL(req.url, 'http://localhost');
    const folderId = url.searchParams.get('folderId');
    const device = url.searchParams.get('device');
    if (!folderId || !device) {
      sendJson(res, 400, { error: 'folderId and device are required' });
      return true;
    }
    try {
      sendJson(res, 200, await compareFolder(folderId, device));
    } catch (e) {
      // 设备离线 / 对端版本过旧 / 目录未共享给它:都是「这次比不了」,如实回原因
      sendJson(res, 400, { error: e instanceof Error ? e.message : '对比失败' });
    }
    return true;
  }

  // GET /api/folders/file?folderId=xxx&device=yyy&path=zzz : 同一个文件的两侧内容(只读)。
  if (req.method === 'GET' && req.url && path === '/api/folders/file' && readFilePair) {
    const url = new URL(req.url, 'http://localhost');
    const folderId = url.searchParams.get('folderId');
    const device = url.searchParams.get('device');
    const filePath = url.searchParams.get('path');
    if (!folderId || !device || !filePath) {
      sendJson(res, 400, { error: 'folderId, device and path are required' });
      return true;
    }
    try {
      sendJson(res, 200, await readFilePair(folderId, device, filePath));
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '读取文件失败' });
    }
    return true;
  }

  // POST /api/folders/file/sync : 把一侧文件的内容同步到另一侧(对比页逐块应用/整文件覆盖)。
  // content 省略 = 整文件照抄来源侧;给了则以给定内容为准(逐块应用后的结果)。
  if (req.method === 'POST' && path === '/api/folders/file/sync' && applyFileSync) {
    try {
      const raw = await readBody(req);
      const body = raw === '' ? {} : JSON.parse(raw);
      const folderId = (body as { folderId?: unknown }).folderId;
      const device = (body as { device?: unknown }).device;
      const filePath = (body as { path?: unknown }).path;
      const direction = (body as { direction?: unknown }).direction;
      const content = (body as { content?: unknown }).content;
      if (typeof folderId !== 'string' || folderId === '' ||
          typeof device !== 'string' || device === '' ||
          typeof filePath !== 'string' || filePath === '') {
        sendJson(res, 400, { error: 'folderId, device and path are required' });
        return true;
      }
      if (direction !== 'pull' && direction !== 'push') {
        sendJson(res, 400, { error: "direction must be 'pull' or 'push'" });
        return true;
      }
      await applyFileSync({
        folderId,
        deviceId: device,
        path: filePath,
        direction,
        ...(typeof content === 'string' ? { content } : {}),
      });
      sendJson(res, 200, { ok: true });
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '同步失败' });
    }
    return true;
  }

  // POST /api/folders/re-adopt-identity-all : 批量重新采集 —— 此刻校验失败
  // (changed/remounted)的目录全部更新指纹。missing 目录后端逐条拒绝并回报原因。
  if (req.method === 'POST' && path === '/api/folders/re-adopt-identity-all' && reAdoptAllIdentities) {
    try {
      sendJson(res, 200, reAdoptAllIdentities());
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '批量采集身份失败' });
    }
    return true;
  }

  // POST /api/folders/history/clear : 清空某目录的同步记录(不可逆,需前端二次确认)
  if (req.method === 'POST' && path === '/api/folders/history/clear' && clearFolderHistory) {
    try {
      const raw = await readBody(req);
      const body = raw === '' ? {} : JSON.parse(raw);
      const folderId = (body as { folderId?: unknown }).folderId;
      if (typeof folderId !== 'string' || folderId === '') {
        sendJson(res, 400, { error: 'folderId is required' });
        return true;
      }
      clearFolderHistory(folderId);
      sendJson(res, 200, { ok: true });
    } catch {
      sendJson(res, 400, { error: 'invalid json body' });
    }
    return true;
  }

  // GET /api/folders/conflicts?folderId=xxx : 冲突收件箱 —— 实时扫描目录内残留的
  // .sync-conflict-* 副本,返回 { conflicts: [...], truncated }。
  if (req.method === 'GET' && req.url && path === '/api/folders/conflicts' && listFolderConflicts) {
    const url = new URL(req.url, 'http://localhost');
    const folderId = url.searchParams.get('folderId');
    if (!folderId) {
      sendJson(res, 400, { error: 'folderId is required' });
      return true;
    }
    try {
      sendJson(res, 200, listFolderConflicts(folderId));
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '读取冲突列表失败' });
    }
    return true;
  }

  // POST /api/folders/conflicts/resolve { folderId, copyPath, choice }
  // : 处理一条冲突副本。choice=keep-local(副本覆盖回原路径,当前内容先留档)/ discard(副本进回收站)。
  if (req.method === 'POST' && path === '/api/folders/conflicts/resolve' && resolveFolderConflict) {
    try {
      const raw = await readBody(req);
      const body = raw === '' ? {} : JSON.parse(raw);
      const { folderId, copyPath, choice } = body as { folderId?: unknown; copyPath?: unknown; choice?: unknown };
      if (typeof folderId !== 'string' || folderId === '') {
        sendJson(res, 400, { error: 'folderId is required' });
        return true;
      }
      if (typeof copyPath !== 'string' || copyPath === '') {
        sendJson(res, 400, { error: 'copyPath is required' });
        return true;
      }
      if (choice !== 'keep-local' && choice !== 'discard') {
        sendJson(res, 400, { error: 'choice must be keep-local or discard' });
        return true;
      }
      resolveFolderConflict(folderId, copyPath, choice);
      sendJson(res, 200, { ok: true });
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '处理冲突失败' });
    }
    return true;
  }

  // GET /api/folders/conflicts/diff?folderId=xxx&copyPath=yyy : 冲突「查看对比」数据。
  // 返回与 /api/folders/file 同形状:{ path(原文件), local(原文件当前=对端版), remote(副本=本机旧版), deviceId }。
  if (req.method === 'GET' && req.url && path === '/api/folders/conflicts/diff' && conflictFilePair) {
    const url = new URL(req.url, 'http://localhost');
    const folderId = url.searchParams.get('folderId');
    const copyPath = url.searchParams.get('copyPath');
    if (!folderId || !copyPath) {
      sendJson(res, 400, { error: 'folderId and copyPath are required' });
      return true;
    }
    try {
      sendJson(res, 200, conflictFilePair(folderId, copyPath));
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '读取对比失败' });
    }
    return true;
  }

  // POST /api/folders/conflicts/merge { folderId, copyPath, content }
  // : 把逐块合并后的完整内容写回原文件(当前内容先留档,副本不动),随后触发扫描广播。
  if (req.method === 'POST' && path === '/api/folders/conflicts/merge' && applyConflictMerge) {
    try {
      const raw = await readBody(req);
      const body = raw === '' ? {} : JSON.parse(raw);
      const { folderId, copyPath, content } = body as { folderId?: unknown; copyPath?: unknown; content?: unknown };
      if (typeof folderId !== 'string' || folderId === '') {
        sendJson(res, 400, { error: 'folderId is required' });
        return true;
      }
      if (typeof copyPath !== 'string' || copyPath === '') {
        sendJson(res, 400, { error: 'copyPath is required' });
        return true;
      }
      if (typeof content !== 'string') {
        sendJson(res, 400, { error: 'content is required' });
        return true;
      }
      applyConflictMerge(folderId, copyPath, content);
      sendJson(res, 200, { ok: true });
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '合并写回失败' });
    }
    return true;
  }

  // POST /api/folders/conflicts/clean-identical { folderId } : 一键清理逐字节无差异的副本。
  if (req.method === 'POST' && path === '/api/folders/conflicts/clean-identical' && cleanIdenticalConflicts) {
    try {
      const raw = await readBody(req);
      const body = raw === '' ? {} : JSON.parse(raw);
      const folderId = (body as { folderId?: unknown }).folderId;
      if (typeof folderId !== 'string' || folderId === '') {
        sendJson(res, 400, { error: 'folderId is required' });
        return true;
      }
      sendJson(res, 200, cleanIdenticalConflicts(folderId));
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '清理失败' });
    }
    return true;
  }

  // GET /api/folders/git-changes?folderId=xxx : 工作区未提交变更清单(「Git 改动」弹窗)。
  // 现查 git status:徽标计数有一轮扫描的滞后,弹窗打开那一刻必须给准的。
  if (req.method === 'GET' && req.url && path === '/api/folders/git-changes' && listGitChanges) {
    const url = new URL(req.url, 'http://localhost');
    const folderId = url.searchParams.get('folderId');
    if (!folderId) {
      sendJson(res, 400, { error: 'folderId is required' });
      return true;
    }
    try {
      const result = await listGitChanges(folderId);
      // null = 不是 git 仓库:如实告诉前端(徽标不出现是配置问题,弹窗要能解释)
      sendJson(res, 200, result ?? { gitRepo: false });
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '读取改动清单失败' });
    }
    return true;
  }

  // GET /api/folders/git-diff?folderId=xxx&path=yyy : 工作区某文件 HEAD 版 vs 盘上当前
  // (「Git 改动」弹窗里双击文件的对比)。只读。
  if (req.method === 'GET' && req.url && path === '/api/folders/git-diff' && readGitDiff) {
    const url = new URL(req.url, 'http://localhost');
    const folderId = url.searchParams.get('folderId');
    const filePath = url.searchParams.get('path');
    if (!folderId || !filePath) {
      sendJson(res, 400, { error: 'folderId and path are required' });
      return true;
    }
    try {
      sendJson(res, 200, await readGitDiff(folderId, filePath));
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '读取变更对比失败' });
    }
    return true;
  }

  // GET /api/folders/git-log?folderId=xxx[&limit=&skip=] : 提交历史一页(「Git 提交历史」弹窗)。
  // limit 缺省 20,连续「查看更多」时带 skip 递增;limit 上限 clamp 到 MAX_GIT_LOG_LIMIT,
  // 防止手写请求一次读十万条。非法 limit/skip 回 400 而不是静默当默认值 —— 参数打错时
  // 静默等于「分页永远停在第一页」,比报错更难查。只读。
  if (req.method === 'GET' && req.url && path === '/api/folders/git-log' && listGitLog) {
    const url = new URL(req.url, 'http://localhost');
    const folderId = url.searchParams.get('folderId');
    if (!folderId) {
      sendJson(res, 400, { error: 'folderId is required' });
      return true;
    }
    const rawLimit = url.searchParams.get('limit');
    const rawSkip = url.searchParams.get('skip');
    const limit = rawLimit === null || rawLimit === '' ? GIT_LOG_LIMIT : Number(rawLimit);
    const skip = rawSkip === null || rawSkip === '' ? 0 : Number(rawSkip);
    if (!Number.isFinite(limit) || limit < 1 || !Number.isFinite(skip) || skip < 0) {
      sendJson(res, 400, { error: 'limit must be a positive integer and skip a non-negative integer' });
      return true;
    }
    try {
      const commits = await listGitLog(folderId, Math.min(Math.floor(limit), MAX_GIT_LOG_LIMIT), Math.floor(skip));
      // null = 不是 git 仓库:与 git-changes 同一约定,如实告诉前端
      sendJson(res, 200, commits === null ? { commits: [], gitRepo: false } : { commits, gitRepo: true });
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '读取提交历史失败' });
    }
    return true;
  }

  // GET /api/folders/git-commit-files?folderId=xxx&hash=yyy : 某笔提交动了哪些文件
  // (提交历史/推送弹窗里展开某笔提交)。只读。
  if (req.method === 'GET' && req.url && path === '/api/folders/git-commit-files' && listGitCommitFiles) {
    const url = new URL(req.url, 'http://localhost');
    const folderId = url.searchParams.get('folderId');
    const hash = url.searchParams.get('hash');
    if (!folderId || !hash) {
      sendJson(res, 400, { error: 'folderId and hash are required' });
      return true;
    }
    try {
      const files = await listGitCommitFiles(folderId, hash);
      // null = 不是 git 仓库:与 git-log 同一约定,如实告诉前端
      sendJson(res, 200, files === null ? { files: [], gitRepo: false } : { files, gitRepo: true });
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '读取提交文件清单失败' });
    }
    return true;
  }

  // GET /api/folders/git-commit-diff?folderId&hash&path[&origPath] : 某笔提交里某文件的
  // 「上一版(父提交) → 该提交」对比(提交展开双击文件)。origPath 是改名文件在父提交里的
  // 旧路径。只读。
  if (req.method === 'GET' && req.url && path === '/api/folders/git-commit-diff' && readGitCommitDiff) {
    const url = new URL(req.url, 'http://localhost');
    const folderId = url.searchParams.get('folderId');
    const hash = url.searchParams.get('hash');
    const filePath = url.searchParams.get('path');
    const origPath = url.searchParams.get('origPath') ?? undefined;
    if (!folderId || !hash || !filePath) {
      sendJson(res, 400, { error: 'folderId, hash and path are required' });
      return true;
    }
    try {
      sendJson(res, 200, await readGitCommitDiff(folderId, hash, filePath, origPath));
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '读取提交对比失败' });
    }
    return true;
  }

  // GET /api/folders/git-unpushed[?folderId=xxx] : 尚未推送到上游的提交(「Git 推送」弹窗)。
  // 只读盘上的 git(取本机记录的上游,绝不 fetch);只返回「此刻确实有未推送提交」的目录,
  // 每目录最多 50 条(截断标记)。folderId 缺省 = 全部共享目录(栏头入口),给了 = 只查该目录。
  if (req.method === 'GET' && req.url && path === '/api/folders/git-unpushed' && listUnpushedByFolder) {
    const url = new URL(req.url, 'http://localhost');
    // 空串视同缺省(全量):单目录调用方一律带非空 id,空串只可能来自手写请求
    const folderId = url.searchParams.get('folderId') || undefined;
    try {
      sendJson(res, 200, { folders: await listUnpushedByFolder(folderId) });
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '读取未推送提交失败' });
    }
    return true;
  }

  // POST /api/folders/git-push : 推送单个目录(「Git 推送」弹窗按目录顺序逐个调用)。
  // 网络操作:单目录最长 120s;已有推送进行中时抛错 → 400(前端记为该行失败)。
  if (req.method === 'POST' && path === '/api/folders/git-push' && pushGitFolder) {
    try {
      const raw = await readBody(req);
      const body = raw === '' ? {} : JSON.parse(raw);
      const folderId = (body as { folderId?: unknown }).folderId;
      if (typeof folderId !== 'string' || folderId === '') {
        sendJson(res, 400, { error: 'folderId is required' });
        return true;
      }
      sendJson(res, 200, await pushGitFolder(folderId));
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '推送失败' });
    }
    return true;
  }

  // POST /api/folders/git-strip-coauthored-unpushed { folderId } : 一键剔除未推送提交里的
  // Co-Authored-By 行(filter-branch 重写未推送区间的提交消息,哈希会变)。响应
  // { ok, stripped, rewritten };目录不存在 / 不是仓库 / 未设置上游 / 工作区不干净 /
  // 已有推送或剔除进行中 → 400 带原因;区间为空 → ok 且 0/0,不执行重写。
  if (req.method === 'POST' && path === '/api/folders/git-strip-coauthored-unpushed' && stripGitCoAuthoredUnpushed) {
    try {
      const raw = await readBody(req);
      const body = raw === '' ? {} : JSON.parse(raw);
      const folderId = (body as { folderId?: unknown }).folderId;
      if (typeof folderId !== 'string' || folderId === '') {
        sendJson(res, 400, { error: 'folderId is required' });
        return true;
      }
      sendJson(res, 200, await stripGitCoAuthoredUnpushed(folderId));
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '剔除提交信息失败' });
    }
    return true;
  }

  // GET /api/folders/git-commit-status?folderId=xxx : 「自动提交失败」弹窗的数据源。
  // 只读,但会现查 index.lock(打开弹窗 / 每次操作后都要反映盘上事实)。
  if (req.method === 'GET' && req.url && path === '/api/folders/git-commit-status' && getGitAutoCommitStatus) {
    const url = new URL(req.url, 'http://localhost');
    const folderId = url.searchParams.get('folderId');
    if (!folderId) {
      sendJson(res, 400, { error: 'folderId is required' });
      return true;
    }
    try {
      sendJson(res, 200, await getGitAutoCommitStatus(folderId));
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '读取自动提交状态失败' });
    }
    return true;
  }

  // POST /api/folders/git-index-lock/delete { folderId } : 删除残留的 index.lock。
  // 只删 git 指认的那一个文件;用户须先确认没有其它 git 进程在操作(弹窗里有二次确认)。
  if (req.method === 'POST' && path === '/api/folders/git-index-lock/delete' && deleteGitIndexLock) {
    try {
      const raw = await readBody(req);
      const body = raw === '' ? {} : JSON.parse(raw);
      const folderId = (body as { folderId?: unknown }).folderId;
      if (typeof folderId !== 'string' || folderId === '') {
        sendJson(res, 400, { error: 'folderId is required' });
        return true;
      }
      sendJson(res, 200, await deleteGitIndexLock(folderId));
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '删除锁文件失败' });
    }
    return true;
  }

  // POST /api/folders/git-commit-retry { folderId } : 手动重试自动提交。
  // 仍走完整结算闸门;被挡时返回 { ok:false, error:'仍被延后…' }。
  if (req.method === 'POST' && path === '/api/folders/git-commit-retry' && retryGitAutoCommit) {
    try {
      const raw = await readBody(req);
      const body = raw === '' ? {} : JSON.parse(raw);
      const folderId = (body as { folderId?: unknown }).folderId;
      if (typeof folderId !== 'string' || folderId === '') {
        sendJson(res, 400, { error: 'folderId is required' });
        return true;
      }
      sendJson(res, 200, await retryGitAutoCommit(folderId));
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '重试自动提交失败' });
    }
    return true;
  }

  // GET /api/folders/empty-dirs?folderId=xxx : 盘点空文件夹(「空文件夹」弹窗)。只读。
  if (req.method === 'GET' && req.url && path === '/api/folders/empty-dirs' && listEmptyDirs) {
    const url = new URL(req.url, 'http://localhost');
    const folderId = url.searchParams.get('folderId');
    if (!folderId) {
      sendJson(res, 400, { error: 'folderId is required' });
      return true;
    }
    try {
      sendJson(res, 200, listEmptyDirs(folderId));
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '盘点空文件夹失败' });
    }
    return true;
  }

  // POST /api/folders/empty-dirs/delete { folderId, paths } : 删除勾选的空文件夹。
  // 逐条结果(ok/reason);只 rmdir、绝不删文件,不触发扫描(目录不是同步实体)。
  if (req.method === 'POST' && path === '/api/folders/empty-dirs/delete' && deleteEmptyDirs) {
    try {
      const raw = await readBody(req);
      const body = raw === '' ? {} : JSON.parse(raw);
      const folderId = (body as { folderId?: unknown }).folderId;
      const paths = (body as { paths?: unknown }).paths;
      if (typeof folderId !== 'string' || folderId === '') {
        sendJson(res, 400, { error: 'folderId is required' });
        return true;
      }
      if (!Array.isArray(paths) || paths.length === 0 || paths.some((p) => typeof p !== 'string' || p === '')) {
        sendJson(res, 400, { error: 'paths must be a non-empty string array' });
        return true;
      }
      // 封顶与扫描上限同源:盘点最多列 EMPTY_DIRS_MAX 条,删除请求不会更多
      if (paths.length > EMPTY_DIRS_MAX) {
        sendJson(res, 400, { error: `too many paths (max ${EMPTY_DIRS_MAX})` });
        return true;
      }
      sendJson(res, 200, { results: deleteEmptyDirs(folderId, paths as string[]) });
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : '删除空文件夹失败' });
    }
    return true;
  }

  // Legacy JSON API: DELETE /api/folders
  if (req.method === 'DELETE' && req.url && path === '/api/folders' && removeFolder) {
    const url = new URL(req.url, 'http://localhost');
    const p = url.searchParams.get('path');
    if (p === null || p === '') {
      sendJson(res, 400, { error: 'path is required' });
      return true;
    }
    removeFolder(p, { purgeIndex: url.searchParams.get('purgeIndex') === '1' });
    sendJson(res, 200, { ok: true });
    return true;
  }

  return false;
}
