///|
/// mDNS 拨号决策的纯单测:不发网络、不起 daemon,直接钉住守卫顺序与地址
/// 选择口径(源 IP 优先,SRV target 兜底)。

fn dd_peer(
  device_id~ : String = "DEVAAAAAAA",
  host~ : String = "node.local",
  port~ : Int32 = 22000,
  address~ : String = "192.168.1.9",
) -> @net.DiscoveredPeer {
  { device_id, host, port, address }
}

///|
test "mdns 决策:自身/未授权/已连接/拨号中逐级跳过" {
  let peer = dd_peer()
  assert_true(plan_mdns_dial(peer, "DEVAAAAAAA", true, false, false) is SkipSelf)
  assert_true(plan_mdns_dial(peer, "OTHERDEV001", false, false, false) is SkipNotAllowed)
  assert_true(plan_mdns_dial(peer, "OTHERDEV001", true, true, false) is SkipConnected)
  assert_true(plan_mdns_dial(peer, "OTHERDEV001", true, false, true) is SkipDialing)
}

///|
test "mdns 决策:源 IP 优先,SRV target 兜底,坏端口跳过" {
  match plan_mdns_dial(dd_peer(), "OTHERDEV001", true, false, false) {
    Dial(url) => assert_eq(url, "ws://192.168.1.9:22000")
    _ => panic()
  }
  match plan_mdns_dial(dd_peer(address=""), "OTHERDEV001", true, false, false) {
    Dial(url) => assert_eq(url, "ws://node.local:22000")
    _ => panic()
  }
  assert_true(
    plan_mdns_dial(dd_peer(port=0), "OTHERDEV001", true, false, false)
      is SkipBadAddress,
  )
  assert_true(
    plan_mdns_dial(dd_peer(port=70000), "OTHERDEV001", true, false, false)
      is SkipBadAddress,
  )
}
