///|
/// 接收侧磁盘空间守卫:本轮入向净需字节装不下就整轮拦下 receive/conflict,
/// 等空间恢复后重放 —— 宁可推迟,也不要写到一半失败。
///
/// 与 Node `src/disk.ts` + `peer.ts` 的 checkDiskSpace、Rust `peer.rs` 的
/// check_disk_space 同口径:
///  - 水位 256MB:同步器写失败最伤的不是「这次没收下」,而是半截文件与反复
///    重试继续压盘 —— 留出系统/索引/日志的余量,让失败提前到预估阶段;
///  - 预估扣掉「将被覆盖的本地文件释放的体积」与「盘上已在的中间态字节」
///    (不扣的话,已经收到一半的大文件会被当成新一轮需求,连着传几个就误报);
///  - 量不到盘(平台不支持 / 路径暂不可读)= 放行:守卫不能因为自己失明而比
///    没有守卫时更糟,真写失败仍走 apply* 的既有错误通道。
///
/// 只拦「往本机写」的动作:删除照常应用(它是释放空间的方向),外推照常
/// (推出去不占本机盘)。被拦下的那轮索引原文挂在会话上,扫描心跳复检
/// 空间恢复后由 actor 重放(见 SessionActor::retry_disk_blocked)。

///|
/// 保留水位(与 Node `DISK_GUARD_MIN_FREE_BYTES`、Rust 直发服务同值)。
pub const DISK_GUARD_MIN_FREE_BYTES : Int64 = 256L * 1024L * 1024L

///|
/// 量盘(实现见 disk.c):statvfs 的 f_bavail * f_frsize,即非特权进程还能写
/// 多少字节。
#borrow(path)
extern "C" fn c_free_bytes_at(path : Bytes, len : Int32) -> Int64 = "syncx_daemon_free_bytes_at"

///|
/// 目录所在分区的可用字节。取不到(statvfs 失败 / Windows 未实现)= None,
/// 调用方必须按「无意见」放行 —— 与 Node `freeBytesAt` 返回 undefined 同口径。
pub fn free_bytes_at(dir : String) -> Int64? {
  let bytes = @utf8.encode(dir)
  let value = c_free_bytes_at(bytes, bytes.length())
  if value < 0L {
    None
  } else {
    Some(value)
  }
}

///|
/// 守卫判定:可用空间必须同时覆盖本轮需求并留下水位。量不到 = 放行。
pub fn disk_allows(free : Int64?, needed : Int64) -> Bool {
  match free {
    None => true
    Some(available) => available >= needed + DISK_GUARD_MIN_FREE_BYTES
  }
}

///|
/// 该路径的中间态里已经收下多少字节。
///
/// 只读 manifest + 位图,**不校验块内容** —— 与 Node `executor.partialBytes`
/// 同口径:守卫要的是「还有多少要写」的量级,不是一份可信的续传状态;真续传
/// 时 PartialStore::begin 会逐槽回读验哈希。位图在、tmp 不在则记 0(begin
/// 会把这对中间态整份作废重来,那部分字节不构成「已经占掉的空间」)。
///
/// 块口径必须与 open_receive 同一个 plan_cdc:口径不同则指纹与槽位数都不同,
/// manifest 读不出来,这段扣减就白做(偏保守:多算需求,不会写坏数据)。
async fn partial_received_bytes(
  root : String,
  entry : Entry,
  cdc : Bool,
) -> Int64 {
  let target = resolve_share_path(root, entry.path, false) catch {
    _ => return 0L
  }
  let paths = partial_paths(target)
  // 位图在、tmp 不在 = 没有字节可扣(begin 会把这对中间态整份作废重来)。
  // 先 stat 一次:全量首同步时绝大多数条目根本没有中间态,省掉一次 open 失败。
  let has_tmp = @fs.exists(paths.tmp) catch { _ => false }
  if !has_tmp {
    return 0L
  }
  let hashes = slot_hashes(entry, cdc) catch { _ => return 0L }
  let slots = hashes.length()
  if slots == 0 {
    return 0L
  }
  let manifest = match
    read_manifest(
      paths.manifest,
      fingerprint=entry_fingerprint(entry),
      cdc~,
      slots~,
    ) {
    Some(m) => m
    None => return 0L
  }
  let bitmap = SlotBitmap::from_base64(slots, manifest.bitmap) catch {
    _ => return 0L
  }
  let (_, lengths) = slot_layout(entry, cdc, slots) catch { _ => return 0L }
  let mut total = 0L
  for i in 0..<slots {
    if bitmap.has(i) {
      total += lengths[i]
    }
  }
  total
}

///|
/// 本轮入向净需字节(= Σ max(0, 目标尺寸 - 被覆盖的本地尺寸 - 盘上已收))。
///
/// 只算 receive / conflict;按需同步占位在 MoonBit 侧尚未接线(见
/// `LocalExecutor::apply_placeholder` 没有调用方),所以这里没有 Node 那条
/// 「按需 receive 不占盘」的排除项 —— 真要接上时,判据必须跟 open_receive
/// 用的是同一个。
async fn estimate_inbound_bytes(
  root : String,
  local_index : Map[String, Entry],
  remote : Map[String, Entry],
  actions : Array[@core.PlanAction],
) -> Int64 {
  let mut needed = 0L
  for action in actions {
    let incoming = match action {
      Receive(..) | Conflict(..) => remote.get(action.path())
      _ => None
    }
    let incoming = match incoming {
      Some(entry) => entry
      None => continue
    }
    let local_now = local_index.get(incoming.path)
    let cdc = plan_cdc(incoming, local_now)
    let release = match local_now {
      Some(l) => if l.deleted { 0L } else { l.size }
      None => 0L
    }
    let already = partial_received_bytes(root, incoming, cdc)
    let net = incoming.size - release - already
    if net > 0L {
      needed += net
    }
  }
  needed
}
