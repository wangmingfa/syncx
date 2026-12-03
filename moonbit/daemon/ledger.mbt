///|
/// 接收认领台账(目录级共享):同一路径的同一版本在同一时刻只归一条会话来收。
/// 对应 Node `peer.ts` 的 `receiveLedger` 与 Rust `SharedLedger`。
///
/// 为什么必须有它:同一份内容常有两条来路 —— 两台对端同时宣告同一版本、
/// 同一台对端的两条 transport、或中转来的并发副本。没有台账,两条管线各写
/// 各的中间态、各自 rename,落地的是「谁的块先齐」的那份,而两边索引各记
/// 一份版本向量:静默永久分叉,全程无报错。台账把「这个版本我已经在收了」
/// 变成目录级事实,后来的会话直接跳过规划。
///
/// 三条硬口径:
///  - 只对**同一版本**去重:指纹 = 尺寸 + 定长块哈希 + CDC 块哈希的摘要。
///    任何真实改动指纹即变,新版本照常规划,绝不会被旧认领挡住。
///  - **自己放行**:同一会话重认领同版本(重复增量 / 断点续传 / 上一轮遗留)
///    不该被自己的认领挡住 —— 判据是「持有者是别人」,不是「已有认领」。
///  - **拆除即交还**:死管线不交还的话,活连接对同版本会一直跳到保鲜期过,
///    一次普通断开就演变成分钟级收敛延迟。会话拆除必须调 release_claims。

///|
/// 认领保鲜期(毫秒):超过这么久没续期的认领视作死认领,不再挡别的会话。
/// 取值须大于一条健康接收的最坏时长(块级 5s × 3 次重试 ≈ 20 秒,再给大文件
/// 收块与落地留余量);健康接收每收下一块就续期,慢链路不会被误判。
pub const RECEIVE_CLAIM_TTL_MS : Int64 = 5 * 60_000

///|
/// 镜像提交 drain 闸的「在途」判据(毫秒):比保鲜期短得多 —— 闸门只需要知道
/// 「此刻还有没有人在写盘」,认领躺着不动 60 秒就不值得再等它(对齐 Node
/// `CLAIM_IDLE_MAX_MS`)。认领本身仍保留到保鲜期,防止另一条管线插进来。
pub const CLAIM_IDLE_MAX_MS : Int64 = 60_000

///|
/// 台账里的一条认领。`claim_id` 标识持有者 —— 交还时只摘自己的:台账可能
/// 已被别的新版本覆盖,那条属于新持有者,不能连坐。
priv struct ReceiveClaim {
  claim_id : Int32
  /// 版本指纹(见 version_key),只用于「是否同一版本」的相等比较。
  key : String
  /// 最近一次续期时刻(毫秒;块响应到达时刷新,见 touch_claim)。
  ts : Int64
}

///|
/// 认领者 id 的发号器(单线程事件循环内自增,不需要原子)。
priv struct ClaimIdCell {
  mut next : Int32
}

///|
let claim_id_cell : ClaimIdCell = { next: 1 }

///|
/// 取一个新认领者 id(每建一条会话一个,同会话内跨路径复用 —— 判据是
/// 「是不是同一个认领者」,不是「哪一轮规划」)。
fn next_claim_id() -> Int32 {
  let id = claim_id_cell.next
  claim_id_cell.next = id + 1
  id
}

///|
/// 条目的版本指纹:尺寸 + 定长块哈希 + CDC 块哈希的摘要(材料串与 Node
/// `versionKey` / Rust `version_key` 同构)。台账是进程内的、不跨后端,选摘要
/// 只为省内存 —— 一个几千块的大文件,裸材料串就是几十 KB。
/// 墓碑一律同一个指纹:去重看的是「对端已删」这个事实,不看是哪一轮的墓碑。
fn version_key(entry : Entry) -> String {
  if entry.deleted {
    return "tombstone"
  }
  let cdh = match entry.cdh {
    Some(h) => h.join(",")
    None => ""
  }
  @core.hash_block(@utf8.encode("\{entry.size}|\{entry.blocks.join(",")}|\{cdh}"))
}

///|
/// 单飞闸门:该路径的这个版本若已被**另一条会话**认领且仍在保鲜期,返回
/// false —— 调用方跳过规划,杜绝双份落地互相覆盖;否则(无人认领 / 是自己 /
/// 认领已过期)认领并返回 true。不同版本直接覆盖认领,台账里每路径至多
/// 一条新鲜认领。
fn try_claim(
  ledger : Map[String, ReceiveClaim],
  session : PeerSession,
  entry : Entry,
) -> Bool {
  let key = version_key(entry)
  let now = now_ms()
  match ledger.get(entry.path) {
    Some(holder) =>
      if holder.claim_id != session.claim_id &&
        holder.key == key &&
        now - holder.ts < RECEIVE_CLAIM_TTL_MS {
        return false
      }
    None => ()
  }
  ledger.set(entry.path, { claim_id: session.claim_id, key, ts: now })
  session.claims.set(entry.path, ())
  true
}

///|
/// 交还本会话对该路径的认领(接收有了确定结局:落地 / 中止 / 放弃,或短动作
/// 的即时交还)。台账已被别的会话的新版本认领覆盖时不动它 —— 那条属于新持有者。
fn release_claim(
  ledger : Map[String, ReceiveClaim],
  session : PeerSession,
  path : String,
) -> Unit {
  if !session.claims.contains(path) {
    return
  }
  let _ = session.claims.remove(path)
  match ledger.get(path) {
    Some(holder) =>
      if holder.claim_id == session.claim_id {
        let _ = ledger.remove(path)
      }
    None => ()
  }
}

///|
/// 交还本会话的**全部**认领(会话拆除 / 被同设备的新连接顶掉时调用)。
/// 先按本会话自己的持仓清单走,不是遍历整张台账 —— 台账里有别人的认领。
fn release_claims(
  ledger : Map[String, ReceiveClaim],
  session : PeerSession,
) -> Unit {
  let held : Array[String] = []
  for path, _ in session.claims {
    held.push(path)
  }
  for path in held {
    release_claim(ledger, session, path)
  }
}

///|
/// 块响应落地后给认领续期:健康的长传输靠它保住「在途」身份 —— 否则镜像
/// 提交的 drain 闸会在 60 秒处把一份还在收的大文件当成停滞。
fn touch_claim(
  ledger : Map[String, ReceiveClaim],
  session : PeerSession,
  path : String,
  now : Int64,
) -> Unit {
  match ledger.get(path) {
    Some(holder) =>
      if holder.claim_id == session.claim_id {
        ledger.set(path, {
          claim_id: holder.claim_id,
          key: holder.key,
          ts: now,
        })
      }
    None => ()
  }
}

///|
/// 目录级「在途接收」计数(镜像提交 drain 闸的判据,对齐 Node 用台账而不是
/// 各会话的 pending 表):只数新鲜认领 —— 认领可能先于 pending 存在(认领
/// 成功但中间态句柄没开出来),陈旧认领不该把结算永久挂死。
fn fresh_claim_count(ledger : Map[String, ReceiveClaim], now : Int64) -> Int32 {
  let mut count = 0
  for _, claim in ledger {
    if now - claim.ts < CLAIM_IDLE_MAX_MS {
      count += 1
    }
  }
  count
}
