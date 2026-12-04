///|
// 配置契约测试:未知键往返、逐字段清洗、formatVersion 闸门。
test "未知键在读写往返中原样保留" {
  let raw = "{\"sharedFolders\":[{\"path\":\"/data\",\"id\":\"f1\",\"futureField\":{\"a\":1},\"anotherNew\":true}],\"futureTopLevel\":[1,2,3]}"
  let config = @core.parse_config(raw)
  assert_eq(config.shared_folders.length(), 1)
  let folder = config.shared_folders[0]
  assert_eq(folder.path, "/data")
  assert_eq(folder.id, Some("f1"))
  // 未知键进 extra,序列化时原样铺回
  assert_true(folder.extra.get("futureField") != None)
  assert_true(folder.extra.get("anotherNew") != None)
  assert_true(config.extra.get("futureTopLevel") != None)
  let json = config.to_json()
  let text = json.stringify()
  assert_true(text.contains("futureField"))
  assert_true(text.contains("anotherNew"))
  assert_true(text.contains("futureTopLevel"))
}

///|
test "坏字段只影响它自己,整份不失败" {
  let raw = "{\"maxSendKbps\":\"not-a-number\",\"paused\":true,\"sharedFolders\":[{\"path\":\"/a\"},{\"noPath\":1}]}"
  let config = @core.parse_config(raw)
  // maxSendKbps 非法 → 缺省;paused 合法 → 保留
  assert_eq(config.max_send_kbps, None)
  assert_eq(config.paused, Some(true))
  // 没 path 的目录整条丢弃
  assert_eq(config.shared_folders.length(), 1)
  assert_eq(config.shared_folders[0].path, "/a")
}

///|
test "非 JSON 整体退回默认配置" {
  let config = @core.parse_config("THIS IS NOT JSON{{{")
  assert_eq(config.shared_folders.length(), 0)
  assert_eq(config.format_version, @core.FORMAT_VERSION)
}

///|
/// mDNS 自动建连与热重载拆线共用这道闸:共享目录 devices 或 knownDevices
/// 任一命中即允许,空 id 永远不允许。
test "isPeerAllowed:共享目录 devices 与 knownDevices 同源" {
  let config = @core.parse_config(
    "{\"sharedFolders\":[{\"path\":\"/a\",\"devices\":[\"FOLDERDEV\"]}],\"knownDevices\":[{\"id\":\"KNOWNDEV\"}]}",
  )
  assert_true(config.is_peer_allowed("FOLDERDEV"))
  assert_true(config.is_peer_allowed("KNOWNDEV"))
  assert_false(config.is_peer_allowed("OTHERDEV"))
  assert_false(config.is_peer_allowed(""))
}

///|
test "formatVersion 闸门" {
  // 缺失/0 = 第 1 代,合法
  @core.assert_format_version(0)
  @core.assert_format_version(1)
  // 高于支持上限 → 抛错
  let failed = try {
    @core.assert_format_version(2)
    false
  } catch {
    Found(found, supported) => {
      assert_eq(found, 2)
      assert_eq(supported, 1)
      true
    }
  }
  assert_eq(failed, true)
}

///|
test "folder_id 与 index_key 的回退关系" {
  let raw = "{\"sharedFolders\":[{\"path\":\"/data\"},{\"path\":\"/two\",\"id\":\"f2\"},{\"path\":\"/three\",\"id\":\"f3\",\"instanceId\":\"i9\"}]}"
  let config = @core.parse_config(raw)
  assert_eq(config.shared_folders[0].folder_id(), "/data")
  assert_eq(config.shared_folders[1].folder_id(), "f2")
  // 没有 instanceId 时 index_key 回退到 folder_id
  assert_eq(config.shared_folders[1].index_key(), "f2")
  assert_eq(config.shared_folders[2].index_key(), "i9")
}

///|
test "peers 规范化:v4-mapped 前缀剥离 + 去重" {
  let raw = "{\"peers\":[\"ws://[::ffff:10.0.0.2]:22000\",\"ws://10.0.0.2:22000\",\"WS://HOST.example:23000\"]}"
  let config = @core.parse_config(raw)
  // 两条等价记录归一后只剩一条
  assert_eq(config.peers.length(), 2)
  assert_eq(config.peers[0], "ws://10.0.0.2:22000")
  assert_eq(config.peers[1], "ws://host.example:23000")
}

///|
test "已知设备地址:配对登记落盘 + 编辑换地址不改 ID + peers 换血" {
  let config = @core.Config::new()

  // 添加带地址:knownDevices.address 登记(对齐 Node addKnownDevice:不动 peers,
  // peers 由调用方 addPeer 负责)
  assert_true(config.add_known_device("DEV1", Some("ws://10.0.0.5:22000")))
  assert_eq(config.known_devices[0].address, Some("ws://10.0.0.5:22000"))
  // 幂等:同地址重复添加无变更
  assert_false(config.add_known_device("DEV1", Some("ws://10.0.0.5:22000")))

  // 编辑:换地址,设备 ID 不变,旧地址从 peers 摘除,返回旧地址
  let (changed, prev) = config.set_known_device_address("DEV1", "ws://10.0.0.9:22100")
  assert_true(changed)
  assert_eq(prev, Some("ws://10.0.0.5:22000"))
  assert_eq(config.known_devices[0].id, "DEV1")
  assert_eq(config.known_devices[0].address, Some("ws://10.0.0.9:22100"))
  assert_true(config.peers.contains("ws://10.0.0.9:22100"))
  assert_false(config.peers.contains("ws://10.0.0.5:22000"))

  // 地址未变:无写盘级变更
  let (changed, prev) = config.set_known_device_address("DEV1", "ws://10.0.0.9:22100")
  assert_false(changed)
  assert_eq(prev, Some("ws://10.0.0.9:22100"))

  // 只被目录指派、未显式配对的设备:编辑时补一条,prev 为 None
  let (changed, prev) = config.set_known_device_address("DEV2", "ws://10.0.0.7:22000")
  assert_true(changed)
  assert_eq(prev, None)
  assert_eq(config.known_devices[1].address, Some("ws://10.0.0.7:22000"))
}

///|
test "已知设备地址:to_json/parse 往返保留 address" {
  let config = @core.Config::new()
  let _ = config.add_known_device("DEV1", Some("ws://10.0.0.5:22000"))
  let round = @core.parse_config(config.to_json().stringify())
  assert_eq(round.known_devices[0].address, Some("ws://10.0.0.5:22000"))
}

///|
test "日历覆盖清洗:非法日期与非法值剔除" {
  let raw = "{\"calendarOverrides\":{\"2026-10-01\":\"workday\",\"2026-02-30\":\"workday\",\"bad-key\":\"holiday\",\"2026-10-02\":\"nonsense\"}}"
  let config = @core.parse_config(raw)
  match config.calendar_overrides {
    Some(map) => {
      assert_eq(map.length(), 1)
      assert_eq(map.get("2026-10-01"), Some("workday"))
    }
    _ => panic()
  }
}

///|
test "分享记录清洗:时间倒挂的条目丢弃" {
  let raw = "{\"shares\":[{\"id\":\"s1\",\"folderId\":\"f\",\"path\":\"/p\",\"createdAt\":100,\"expiresAt\":200},{\"id\":\"s2\",\"folderId\":\"f\",\"path\":\"/p\",\"createdAt\":300,\"expiresAt\":200}]}"
  let config = @core.parse_config(raw)
  match config.shares {
    Some(records) => assert_eq(records.length(), 1)
    _ => panic()
  }
}

///|
test "gitStripCoAuthored:旧 JSON 无字段兼容 + 清洗往返" {
  // 旧配置没有该字段:缺省 None(= 行为不变),往返不新增键
  let legacy = @core.parse_config(
    "{\"sharedFolders\":[{\"path\":\"/data\",\"gitSync\":\"full\"}]}",
  )
  let folder = legacy.shared_folders[0]
  assert_eq(folder.git_sync, Some("full"))
  assert_eq(folder.strip_co_authored, None)
  let legacy_text = legacy.to_json().stringify()
  assert_false(legacy_text.contains("gitStripCoAuthored"))
  // 开启:Some(true),往返保留
  let on = @core.parse_config(
    "{\"sharedFolders\":[{\"path\":\"/data\",\"gitStripCoAuthored\":true}]}",
  )
  assert_eq(on.shared_folders[0].strip_co_authored, Some(true))
  assert_true(on.to_json().stringify().contains("\"gitStripCoAuthored\":true"))
  // 显式 false:照常保留(false 语义与缺省一致,落盘形态忠实)
  let off = @core.parse_config(
    "{\"sharedFolders\":[{\"path\":\"/data\",\"gitStripCoAuthored\":false}]}",
  )
  assert_eq(off.shared_folders[0].strip_co_authored, Some(false))
  assert_true(
    off.to_json().stringify().contains("\"gitStripCoAuthored\":false"),
  )
  // 非布尔垃圾 → 缺省(坏字段只影响它自己)
  let junk = @core.parse_config(
    "{\"sharedFolders\":[{\"path\":\"/data\",\"gitStripCoAuthored\":\"yes\",\"gitSync\":\"send\"}]}",
  )
  assert_eq(junk.shared_folders[0].strip_co_authored, None)
  assert_eq(junk.shared_folders[0].git_sync, Some("send"))
  assert_false(junk.to_json().stringify().contains("gitStripCoAuthored"))
}

///|
test "fsWatch 配置:缺省值、清洗与往返" {
  // 旧配置没有这两个字段:缺省开 + 600s,序列化不新增键(与 holidayAutoFetch 同口径)
  let legacy = @core.parse_config("{}")
  assert_true(legacy.fs_watch_enabled())
  assert_eq(legacy.fs_watch_fallback_scan_secs(), 600)
  assert_false(legacy.to_json().stringify().contains("fsWatch"))
  // 显式关闭与合法秒数:原样保留并往返落盘
  let custom = @core.parse_config(
    "{\"fsWatchEnabled\":false,\"fsWatchFallbackScanSecs\":900}",
  )
  assert_false(custom.fs_watch_enabled())
  assert_eq(custom.fs_watch_fallback_scan_secs(), 900)
  let text = custom.to_json().stringify()
  assert_true(text.contains("\"fsWatchEnabled\":false"))
  assert_true(text.contains("\"fsWatchFallbackScanSecs\":900"))
  // 坏字段只影响自己:开关非显式 false 视同缺省,秒数非法(< 1 / 非数)回缺省
  let bad = @core.parse_config(
    "{\"fsWatchEnabled\":\"yes\",\"fsWatchFallbackScanSecs\":-5}",
  )
  assert_true(bad.fs_watch_enabled())
  assert_eq(bad.fs_watch_fallback_scan_secs(), 600)
  // 未知字段保留规则不受影响
  let with_extra = @core.parse_config(
    "{\"fsWatchEnabled\":false,\"futureSetting\":42}",
  )
  assert_false(with_extra.fs_watch_enabled())
  assert_true(with_extra.to_json().stringify().contains("futureSetting"))
}
