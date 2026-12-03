#!/usr/bin/env node
/**
 * 跨后端真 daemon 环回冒烟:两个不同后端的真实进程经环回建连,验握手能力宣告、
 * 双向文件同步与设备间直发文本。补 fixture 对拍无法覆盖的「活体进程接线」。
 *
 * 判据(同时成立才算过):
 *  1. 两侧 /api/status 里的对端 caps 都含 binary1 与 direct1 ——
 *     证明加密握手、能力协商与双向会话真的跑通了;
 *  2. A→B 与 B→A 各投一份确定性文件,两侧 sha256 一致 —— 验索引交换、块请求和落地;
 *  3. A 经 /api/direct/text 发一段带唯一标记的文本,B 的收件箱在时限内出现它 ——
 *     验直发控制消息、确认回执与收件箱落盘都跨后端可用;
 *  4. 两侧 /api/folders/history 都能查到「对端推来的那个文件」(direction=remote
 *     且 deviceId 指向对端)—— 验同步历史的写入、落盘路径与查询接口三端同源;
 *  5. 两侧 /api/report/weekly 都回得出一份「days 恒 7 格、逐日之和等于总数」的
 *     周报 —— 验周报路由与本地时区切日聚合在活体进程里真的接线了;
 *  6. 两侧 /history 都回得出渲染好的 HTML 表格 —— 验 fallback 页的路由与认证门;
 *  7. **声明了 drift 哨兵的后端**在活体进程里真的跑过一轮审计(日志里出现
 *     `audit folder=... peer=local`,本地巡检挂在扫描心跳尾,首扫必跑)。
 *
 * 用法(需先构建三后端产物):
 *   npm run smoke:backends -- node-moonbit
 *   npm run smoke:backends -- rust-moonbit
 *   npm run smoke:backends -- node-rust
 *
 * 产物:dist/syncx.js、rust/target/release/syncx-rs、
 *       moonbit/_build/native/release/build/cli/cli.exe。
 * 端口按 pair 固定分配(24800 起),config 目录在系统临时目录现造,子进程必在 finally 收掉。
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadOrCreateIdentity } from '../src/identity.js';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const log = (m) => console.log(`[crossbench] ${m}`);

const BINARIES = {
  node: join(REPO, 'dist', 'syncx.js'),
  rust: join(REPO, 'rust', 'target', 'release', 'syncx-rs'),
  moonbit: join(REPO, 'moonbit', '_build', 'native', 'release', 'build', 'cli', 'cli.exe'),
};
const PAIRS = {
  'node-moonbit': ['node', 'moonbit', 24800],
  'rust-moonbit': ['rust', 'moonbit', 24804],
  'node-rust': ['node', 'rust', 24808],
};

const pairName = process.argv[2] ?? 'node-moonbit';
const spec = PAIRS[pairName];
if (!spec) {
  console.error(`未知组合 ${pairName};可选:${Object.keys(PAIRS).join(', ')}`);
  process.exit(2);
}
const [backendA, backendB, basePort] = spec;
for (const backend of [backendA, backendB]) {
  if (!existsSync(BINARIES[backend])) {
    console.error(`缺少 ${backend} 产物:${BINARIES[backend]}`);
    process.exit(2);
  }
}

const PORT_A = basePort;
const PORT_B = basePort + 1;
const CTRL_A = basePort + 2;
const CTRL_B = basePort + 3;
const TOKEN_A = `crossbench-a-${basePort}`;
const TOKEN_B = `crossbench-b-${basePort}`;
const FILE_BYTES = 2 * 1024 * 1024;
const MARKER = `crossbench-${backendA}-${backendB}-${Date.now()}`;

const workDir = mkdtempSync(join(tmpdir(), 'syncx-crossbench-'));
const shareA = join(workDir, 'shareA');
const shareB = join(workDir, 'shareB');
const dirA = join(workDir, 'a');
const dirB = join(workDir, 'b');
const procs = new Map();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let v;
    try { v = await fn(); } catch { v = false; }
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`等待超时: ${what}`);
    await sleep(100);
  }
}
async function waitPort(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const ok = await new Promise((res) => {
      const s = net.connect(port, '127.0.0.1');
      s.once('connect', () => { s.destroy(); res(true); });
      s.once('error', () => { s.destroy(); res(false); });
    });
    if (ok) return;
    if (Date.now() > deadline) throw new Error(`控制端口 ${port} 等待超时`);
    await sleep(200);
  }
}
async function api(port, path, token, body) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Cookie: `syncx_session=${token}`,
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${path} 返回 ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}
function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}
function deterministicBuffer(name) {
  const buf = Buffer.alloc(FILE_BYTES);
  for (let i = 0; i < buf.length; i += 4) buf.writeUInt32LE((i * 2654435761 + name.length * 7919) >>> 0, i);
  return buf;
}
function dropInto(share, name) {
  const stage = join(workDir, 'stage');
  mkdirSync(stage, { recursive: true });
  const staged = join(stage, name);
  writeFileSync(staged, deterministicBuffer(name));
  renameSync(staged, join(share, name));
}
function spawnDaemon(backend, dir, port, controlPort) {
  const tail = [
    'start',
    '--config', join(dir, 'config.json'),
    '--port', String(port),
    '--control-port', String(controlPort),
    '--log-file', join(dir, 'daemon.log'),
  ];
  const cmd = backend === 'node' ? process.execPath : BINARIES[backend];
  const args = backend === 'node' ? [BINARIES.node, ...tail] : tail;
  const p = spawn(cmd, args, {
    cwd: REPO,
    env: { ...process.env, SYNCX_SCAN_INTERVAL_MS: '250' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  p.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  p.on('exit', (code) => { if (code !== null && code !== 0) log(`${backend} 退出码 ${code}: ${stderr.slice(-800)}`); });
  procs.set(backend, p);
  return p;
}

const run = async () => {
  for (const d of [shareA, shareB, dirA, dirB]) mkdirSync(d, { recursive: true });
  const aId = loadOrCreateIdentity(dirA);
  const bId = loadOrCreateIdentity(dirB);
  writeFileSync(join(dirA, 'control.token'), `${TOKEN_A}\n`, { mode: 0o600 });
  writeFileSync(join(dirB, 'control.token'), `${TOKEN_B}\n`, { mode: 0o600 });
  writeFileSync(join(dirA, 'config.json'), JSON.stringify({
    sharedFolders: [{ id: 'main', path: shareA, devices: [bId.deviceId] }],
    knownDevices: [{ id: bId.deviceId, address: `ws://127.0.0.1:${PORT_B}` }],
    peers: [],
  }));
  writeFileSync(join(dirB, 'config.json'), JSON.stringify({
    sharedFolders: [{ id: 'main', path: shareB, devices: [aId.deviceId] }],
    knownDevices: [{ id: aId.deviceId, address: `ws://127.0.0.1:${PORT_A}` }],
    peers: [`ws://127.0.0.1:${PORT_A}`],
  }));

  spawnDaemon(backendA, dirA, PORT_A, CTRL_A);
  await waitPort(CTRL_A, 30000);
  spawnDaemon(backendB, dirB, PORT_B, CTRL_B);
  await waitPort(CTRL_B, 30000);
  log(`组合=${pairName} A=${backendA}/${aId.deviceId} B=${backendB}/${bId.deviceId} 工作目录=${workDir}`);

  // 判据 1:两侧状态里的对端 caps 都含 binary1/direct1。
  const capsOk = async (port, token, peerId) => {
    const st = await api(port, '/api/status', token);
    const peer = (st.devices ?? []).find((d) => d.deviceId === peerId);
    return Boolean(peer?.caps?.includes('binary1') && peer?.caps?.includes('direct1'));
  };
  await waitFor(async () => {
    const [x, y] = await Promise.all([
      capsOk(CTRL_A, TOKEN_A, bId.deviceId),
      capsOk(CTRL_B, TOKEN_B, aId.deviceId),
    ]);
    return x && y;
  }, 40_000, '两向 hello 的 binary1/direct1 能力');
  log('判据 1 通过:两向握手与能力宣告正常');

  // 判据 2:双向文件同步,内容逐字节一致。
  const nameAB = 'from-a.bin';
  dropInto(shareA, nameAB);
  await waitFor(() => existsSync(join(shareB, nameAB)) && statSync(join(shareB, nameAB)).size === FILE_BYTES, 60_000, `${nameAB} 落地 B`);
  if (sha256File(join(shareA, nameAB)) !== sha256File(join(shareB, nameAB))) throw new Error('A→B 文件 sha256 不一致');
  const nameBA = 'from-b.bin';
  dropInto(shareB, nameBA);
  await waitFor(() => existsSync(join(shareA, nameBA)) && statSync(join(shareA, nameBA)).size === FILE_BYTES, 60_000, `${nameBA} 落地 A`);
  if (sha256File(join(shareB, nameBA)) !== sha256File(join(shareA, nameBA))) throw new Error('B→A 文件 sha256 不一致');
  log('判据 2 通过:双向文件同步且逐字节一致');

  // 判据 3:直发文本经真实会话到达对端收件箱。
  const sent = await api(CTRL_A, '/api/direct/text', TOKEN_A, { deviceId: bId.deviceId, text: MARKER });
  if (!sent || typeof sent !== 'object') throw new Error('直发响应格式异常');
  await waitFor(async () => {
    const snap = await api(CTRL_B, '/api/direct/inbox', TOKEN_B);
    return (snap.inbox ?? []).some((item) => item.kind === 'text' && (item.preview ?? '').includes(MARKER.slice(0, 8)));
  }, 40_000, '直发文本到达 B 收件箱');
  log('判据 3 通过:直发文本跨后端到达收件箱');

  // 判据 4:同步历史(三端共用 <configDir>/history/*.jsonl)。B 侧记的是
  // A 推来的文件(remote + A 的 deviceId),A 侧反之 —— 这条同时验了
  // 「接收路径确实写了历史」和「历史接口读得到、设备归属不错」。
  const historyHas = async (port, token, path, peerId) => {
    const res = await api(port, `/api/folders/history?folderId=main&q=${encodeURIComponent(path)}`, token);
    return (res.events ?? []).some(
      (ev) => ev.path === path && ev.direction === 'remote' && ev.deviceId === peerId,
    );
  };
  await waitFor(async () => {
    const [x, y] = await Promise.all([
      historyHas(CTRL_B, TOKEN_B, nameAB, aId.deviceId),
      historyHas(CTRL_A, TOKEN_A, nameBA, bId.deviceId),
    ]);
    return x && y;
  }, 40_000, '两侧同步历史记下对端推来的文件');
  log('判据 4 通过:同步历史跨后端可读且设备归属正确');

  // 判据 5:同步周报(同一份历史之上的聚合面)。只看结构与守恒关系 ——
  // days 恒 7 格、逐日之和 == totals.total、目录行里有本次同步的目录。
  // 切日按各端**本地时区**,具体日期键不该进判据(两台机器时区可以不同)。
  const reportOk = async (port, token) => {
    const rep = await api(port, '/api/report/weekly', token);
    const days = rep.days ?? [];
    if (days.length !== 7) return false;
    const sum = days.reduce(
      (acc, d) => acc + (d.add ?? 0) + (d.update ?? 0) + (d.delete ?? 0) + (d.conflict ?? 0),
      0,
    );
    if (sum !== rep.totals?.total) return false;
    // 至少有一条:窗口内确实读到历史。别要求「≥2」—— 首扫是基线、不计新增,
    // 谁先起谁自己投的文件可能整条不进历史,只剩对端落地那一条(实测 Rust 侧就是 1)。
    if (!((rep.totals?.total ?? 0) >= 1)) return false;
    return (rep.folders ?? []).some((folder) => folder.id === 'main');
  };
  await waitFor(async () => {
    const [x, y] = await Promise.all([reportOk(CTRL_A, TOKEN_A), reportOk(CTRL_B, TOKEN_B)]);
    return x && y;
  }, 40_000, '两侧同步周报可读且逐日守恒');
  log('判据 5 通过:同步周报跨后端可读');

  // 判据 6:服务端渲染的 /history 页(fallback UI)。只验「页面出得来且真的渲染了
  // 表格」—— 表格内容的口径由三端各自的单测钉住,这里证明的是活体进程里路由与
  // 认证门都接对了(Accept: text/html 拿到的是 HTML 而不是 JSON)。
  const pageOk = async (port, token) => {
    const res = await fetch(`http://127.0.0.1:${port}/history`, {
      headers: { Authorization: `Bearer ${token}`, Cookie: `syncx_session=${token}` },
    });
    if (!res.ok) return false;
    const html = await res.text();
    return html.includes('同步记录') && html.includes('<table>');
  };
  const [pageA, pageB] = await Promise.all([pageOk(CTRL_A, TOKEN_A), pageOk(CTRL_B, TOKEN_B)]);
  if (!pageA || !pageB) throw new Error('两侧 /history 页渲染失败');
  log('判据 6 通过:同步记录页服务端渲染正常');

  // 判据 7:drift 哨兵在活体进程里跑起来了(ADR-0022)。只对**有这道检查**的后端
  // 断言 —— MoonBit 的本地巡检挂在扫描心跳尾,首扫必然跑一轮,所以日志里必有
  // `audit folder=... peer=local`;Rust 目前两道都还没有,不对它断言。
  const driftOk = (backend, dir) => {
    if (backend !== 'moonbit') return true;
    const file = join(dir, 'daemon.log');
    if (!existsSync(file)) return false;
    const text = readFileSync(file, 'utf8');
    return text.includes('audit folder=') && text.includes('peer=local');
  };
  if (!driftOk(backendA, dirA) || !driftOk(backendB, dirB)) {
    throw new Error('MoonBit 侧的 drift 审计没有跑(日志里没有 audit 行)');
  }
  log('判据 7 通过:drift 哨兵在活体进程里跑过(本地巡检)');
  log(`全部通过:${pairName}`);
};

async function dumpFailure() {
  for (const [name, dir, port, token] of [['A', dirA, CTRL_A, TOKEN_A], ['B', dirB, CTRL_B, TOKEN_B]]) {
    try {
      const st = await api(port, '/api/status', token);
      console.error(`[crossbench] ${name} devices=${JSON.stringify(st.devices ?? [])}`);
    } catch (e) {
      console.error(`[crossbench] ${name} status 读取失败:${e.message}`);
    }
    const file = join(dir, 'daemon.log');
    if (existsSync(file)) {
      const lines = readFileSync(file, 'utf8').split('\n').slice(-25).join('\n');
      console.error(`[crossbench] ${name} 日志尾部:\n${lines}`);
    }
  }
}

let failed = false;
try {
  await run();
} catch (err) {
  failed = true;
  console.error(`[crossbench] 失败:${err.stack ?? err}`);
  await dumpFailure();
  process.exitCode = 1;
} finally {
  for (const [name, p] of procs) {
    if (p.exitCode === null) {
      p.kill('SIGTERM');
      await Promise.race([new Promise((r) => p.once('exit', r)), sleep(1500)]);
      if (p.exitCode === null) p.kill('SIGKILL');
    }
    log(`已收掉 ${name}`);
  }
  // 失败时留下现场(配置、共享目录、两侧日志)供事后看;成功即删,别在 /tmp 里堆残留。
  if (failed) log(`现场保留在 ${workDir}`);
  else rmSync(workDir, { recursive: true, force: true });
}
