///|
/// mDNS 发现 → 是否拨号的纯决策面。
///
/// 回调在发现层的轮询循环里同步执行,不能在里面 await,也不能直接碰账本
/// 之外的状态。这里把「自身 / 允许列表 / 已连接 / 拨号中 / 地址形状」全部
/// 收敛成一个纯函数,装配层只按结果改 `mdns_urls` 名册,真正的网络动作交给
/// 已有的出站拨号循环 —— 这样所有守卫都能无网络单测。
///
/// 与 Node `src/cli.ts` 的 mDNS 回调同口径:未授权对端绝不拨号,否则移除
/// 设备后 mDNS 会立刻把它连回来,形成「在线但不同步」的误导状态。

///|
pub enum MdnsDialDecision {
  /// 允许拨号,载荷是 `ws://host:port`。
  Dial(String)
  /// 自身设备或空 deviceId(发现层已挡一次,这里再挡直调)。
  SkipSelf
  /// 既不在任何共享目录的 devices,也不在 knownDevices。
  SkipNotAllowed
  /// 会话注册表里已有该设备。
  SkipConnected
  /// 名册里已有该设备的拨号循环,避免每 2s 重复起任务。
  SkipDialing
  /// 端口越界或 host/address 都为空。
  SkipBadAddress
}

///|
/// 选拨号地址:优先组播包的源 IP(`address`),取不到才回退 SRV target。
/// Node 用 SRV target,MoonBit 的 `host` 注释明说「不保证可解析」,所以这里
/// 反过来 —— 两者都能拨通,但源 IP 在局域网里更可靠。
fn mdns_dial_url(peer : @net.DiscoveredPeer) -> String? {
  if peer.port < 1 || peer.port > 65535 {
    return None
  }
  let host = if peer.address == "" { peer.host } else { peer.address }
  if host == "" {
    return None
  }
  Some("ws://\{host}:\{peer.port}")
}

///|
/// 决策顺序即开销顺序:身份与策略先看,再查会话/名册,最后才拼 URL。
pub fn plan_mdns_dial(
  peer : @net.DiscoveredPeer,
  self_device_id : String,
  allowed : Bool,
  connected : Bool,
  dialing : Bool,
) -> MdnsDialDecision {
  if peer.device_id == "" || peer.device_id == self_device_id {
    return SkipSelf
  }
  if !allowed {
    return SkipNotAllowed
  }
  if connected {
    return SkipConnected
  }
  if dialing {
    return SkipDialing
  }
  match mdns_dial_url(peer) {
    Some(url) => Dial(url)
    None => SkipBadAddress
  }
}
