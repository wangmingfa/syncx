///|
/// 中转(relay,ADR-0014):把一条会话刚落地的条目转发给同目录的**其它**会话,
/// 让 A–B–C 这种链式拓扑也像网状一样收敛 —— 那条「C 的改动到了 B 就停住」的
/// 老行为,在用户眼里就是「hub 不转发」。
///
/// 关键护栏(与 Node `src/relay.ts` 同款):
///  - **排除来源会话**:绝不原路弹回。第二道闸在接收端 —— 来源端对「自己刚发来
///    的版本」判 `equal` 直接空操作(中转保留原作者的计数器,不伪造成「B 的新
///    编辑」),两道闸叠加,版本向量一旦全网一致,消息图自然静止。
///  - **只发 delta + relayed 标记**:收到的增量绝不能当全量发出去(那会诱使接收
///    端为「它没提到的本地条目」回推,两端互为回声,2026-09-16 事故形态)。
///    `relayed` 让接收端能区分「并发版本 = 兄弟真改过(保留冲突副本)」与
///    「并发版本 = 兄弟只是陈旧同步副本(直接覆盖,不刷 .sync-conflict)」。
///  - **每台设备至多一份**:MoonBit 每目录每设备本就只有一条会话,天然满足。
///
/// 与 Node 的**刻意差异**:Node 在 openPending 时就把索引转出去(它的块重试额度
/// 23 次足以覆盖「对端还没落地」那段空窗);MoonBit 的块重试只有 3 次 / 15 秒,
/// 提前转会令兄弟端在空窗里耗尽重试、整条接收被放弃。所以这里等**真正落地**
/// 后再转:链条是串行的(代价),但每条转发都立刻供得出内容。
/// 是否允许转发由落地那一刻的 `PendingReceive.relay` 决定(全量轮次与接收模式
/// 都不转,见 actor.mbt 的 open_receive)。
fn relay_landed(folder : Folder, session : PeerSession) -> Unit {
  if session.relay_pending.length() == 0 {
    return
  }
  let wire : Array[@net.WireEntry] = []
  for entry in session.relay_pending {
    wire.push(entry)
  }
  session.relay_pending.clear()
  for device, other in folder.peers {
    if device == session.remote_device_id {
      continue // 绝不原路弹回来源端
    }
    push_outbound(other, Entries(entries=wire, full=false, relayed=true))
  }
}
