/// drift 哨兵纯判定的白盒测试(验收盘口径与抽样几何;e2e 见 drift_test.mbt)。

///|
/// 造一条索引条目。默认版本 {dev-a: 1}(两台对端宣告同一份内容时版本相等,
/// 这正是漂移检查的前提)。
fn drift_entry(
  path : String,
  size : Int64,
  blocks : Array[String],
  cdh~ : Array[String]? = None,
  clens~ : Array[Int64]? = None,
  deleted~ : Bool = false,
  placeholder~ : Bool = false,
  mtime~ : Int64? = None,
) -> Entry {
  {
    path,
    version: Map([("dev-a", 1L)]),
    size,
    deleted,
    blocks,
    cdh,
    clens,
    mtime,
    placeholder,
  }
}

///|
test "drift: declared_drift(尺寸 / 定长块 / CDC 三套口径)" {
  let hash_a = @core.hash_block(@utf8.encode("aaa"))
  let hash_b = @core.hash_block(@utf8.encode("bbb"))
  let local_entry = drift_entry("a.txt", 3L, [hash_a])
  // 版本相等(调用方已确认)但尺寸不同:整体性不符,slot = -1
  match declared_drift(local_entry, drift_entry("a.txt", 4L, [hash_a])) {
    Some((detail, slot)) => {
      assert_true(detail.contains("size 3 != 4"), msg=detail)
      assert_eq(slot, -1)
    }
    None => fail("尺寸不同必须检出")
  }
  // 定长块第 0 块不同
  match declared_drift(local_entry, drift_entry("a.txt", 3L, [hash_b])) {
    Some((detail, slot)) => {
      assert_true(detail.contains("blocks[0]"), msg=detail)
      assert_eq(slot, 0)
    }
    None => fail("块哈希不同必须检出")
  }
  // 块列表长度不同
  match declared_drift(local_entry, drift_entry("a.txt", 3L, [hash_a, hash_b])) {
    Some((detail, _)) => assert_true(detail.contains("blocks length 1 != 2"), msg=detail)
    None => fail("块数不同必须检出")
  }
  // 完全一致
  match declared_drift(local_entry, drift_entry("a.txt", 3L, [hash_a])) {
    None => ()
    Some((detail, _)) => fail("一致时不应检出: \{detail}")
  }
  // 双方都有 CDC 视图:比 cdh,报第 1 块
  let cdc_local = drift_entry(
    "b.bin",
    6L,
    [hash_a],
    cdh=Some([hash_a, hash_b]),
    clens=Some([3L, 3L]),
  )
  let cdc_remote = drift_entry(
    "b.bin",
    6L,
    [hash_a],
    cdh=Some([hash_a, hash_a]),
    clens=Some([3L, 3L]),
  )
  match declared_drift(cdc_local, cdc_remote) {
    Some((detail, slot)) => {
      assert_true(detail.contains("cdh[1]"), msg=detail)
      assert_eq(slot, 1)
    }
    None => fail("CDC 视图下的内容差异必须检出")
  }
  // CDC 分块长度不同(粒度变了):整体性不符
  let cdc_split = drift_entry(
    "b.bin",
    6L,
    [hash_a],
    cdh=Some([hash_a, hash_b, hash_a]),
    clens=Some([2L, 2L, 2L]),
  )
  match declared_drift(cdc_local, cdc_split) {
    Some((detail, slot)) => {
      assert_true(detail.contains("chunk lengths differ (2 vs 3"), msg=detail)
      assert_eq(slot, -1)
    }
    None => fail("分块长度不同必须检出")
  }
}

///|
test "drift: stride_sample 轮转覆盖(第 k 轮换起点)" {
  let items : Array[Int] = []
  for i in 0..<10 {
    items.push(i)
  }
  let first = stride_sample(items, 3, 0)
  let second = stride_sample(items, 3, 1)
  // 10 条抽 3 条:步长 ceil(10/3) = 4 → 第 0 轮 0/4/8,第 1 轮 1/5/9
  assert_eq(first.length(), 3)
  assert_eq(second.length(), 3)
  assert_eq(first[0], 0)
  assert_eq(second[0], 1)
  assert_eq(first[2], 8)
  assert_eq(second[2], 9)
  // n ≥ 条数 = 全抽(测试与「一次跑干净」的断言都靠这条)
  assert_eq(stride_sample(items, 20, 0).length(), 10)
  // 关掉整道检查
  assert_eq(stride_sample(items, 0, 0).length(), 0)
  // 空集不炸
  let empty : Array[Int] = []
  assert_eq(stride_sample(empty, 8, 3).length(), 0)
}

///|
test "drift: pick_slot 确定性且随轮次换槽" {
  assert_eq(pick_slot("a.txt:1", 8), pick_slot("a.txt:1", 8))
  // 单槽 / 无槽恒 0
  assert_eq(pick_slot("a.txt:1", 1), 0)
  assert_eq(pick_slot("a.txt:1", 0), 0)
  // 同一文件跨轮次不该永远落在同一个槽(固定第 0 块只覆盖文件开头)
  let seen : Map[Int, Unit] = Map([])
  for round in 0..<10 {
    seen.set(pick_slot("a.txt:\{round}", 64), ())
  }
  assert_true(seen.length() > 1, msg="轮次进散列后槽位必须轮换")
}

///|
test "drift: drift_slot_layout(定长与 CDC 的偏移算术)" {
  let block = @core.BLOCK_SIZE.to_int64()
  let fixed = drift_entry(
    "f.bin",
    block * 2L + 100L,
    ["a", "b", "c"],
  )
  let (o0, l0) = drift_slot_layout(fixed, false, 0)
  assert_eq(o0, 0L)
  assert_eq(l0, @core.BLOCK_SIZE)
  let (o1, l1) = drift_slot_layout(fixed, false, 1)
  assert_eq(o1, block)
  assert_eq(l1, @core.BLOCK_SIZE)
  // 最后一块只取剩余字节(多读一段会拿不存在的字节去哈希)
  let (o2, l2) = drift_slot_layout(fixed, false, 2)
  assert_eq(o2, block * 2L)
  assert_eq(l2, 100)
  let cdc = drift_entry(
    "c.bin",
    60L,
    ["a"],
    cdh=Some(["a", "b", "c"]),
    clens=Some([10L, 20L, 30L]),
  )
  let (c0, cl0) = drift_slot_layout(cdc, true, 0)
  assert_eq(c0, 0L)
  assert_eq(cl0, 10)
  let (c1, cl1) = drift_slot_layout(cdc, true, 1)
  assert_eq(c1, 10L)
  assert_eq(cl1, 20)
  let (c2, cl2) = drift_slot_layout(cdc, true, 2)
  assert_eq(c2, 30L)
  assert_eq(cl2, 30)
}

///|
test "drift: local_audit_candidates 过滤墓碑 / 占位 / 零视图" {
  let entries : Array[Entry] = [
    drift_entry("live.bin", 3L, ["aaa"]),
    drift_entry("gone.bin", 0L, [], deleted=true),
    drift_entry("lazy.bin", 3L, ["aaa"], placeholder=true),
    drift_entry("empty.bin", 0L, []),
    drift_entry(
      "cdc.bin",
      6L,
      ["aaa"],
      cdh=Some(["aaa", "bbb"]),
      clens=Some([3L, 3L]),
    ),
  ]
  let candidates = local_audit_candidates(entries)
  assert_eq(candidates.length(), 2, msg="只有活条目 + 有视图的条目能验")
  let samples = plan_local_samples(candidates, 8, 0)
  assert_eq(samples.length(), 2)
  for sample in samples {
    assert_true(sample.length > 0)
    assert_true(sample.declared.length() > 0)
  }
  // CDC 优先:cdc.bin 走 CDC 口径,槽位落在 0..1
  let cdc_sample = samples.filter(fn(s : SlotSample) { s.entry.path == "cdc.bin" })[0]
  assert_true(cdc_sample.cdc)
  assert_true(cdc_sample.slot >= 0 && cdc_sample.slot < 2)
}

///|
test "drift: judge_slot(一致 / 盘上不符 / 读不出)" {
  let content = "hello"
  let sample : SlotSample = {
    entry: drift_entry("a.txt", 5L, [@core.hash_block(@utf8.encode(content))]),
    cdc: false,
    slot: 0,
    offset: 0L,
    length: 5,
    declared: @core.hash_block(@utf8.encode(content)),
  }
  match judge_slot(sample, Some(@utf8.encode(content))) {
    None => ()
    Some(finding) => fail("一致时不应检出: \{finding.detail}")
  }
  match judge_slot(sample, Some(@utf8.encode("world"))) {
    Some(finding) => {
      assert_eq(finding.kind, "disk")
      assert_eq(finding.slot, 0)
      assert_true(finding.detail.contains("declared"), msg=finding.detail)
      assert_true(finding.detail.contains("on disk"), msg=finding.detail)
    }
    None => fail("内容不符必须检出")
  }
  // 读不出来不是漂移
  match judge_slot(sample, None) {
    Some(finding) => assert_eq(finding.kind, "unreadable")
    None => fail("读不出要报 unreadable")
  }
}

///|
test "drift: 指纹去重(unreadable 不入指纹,同处连续命中只报一次)" {
  let drift : DriftFinding = {
    kind: "disk",
    path: "a.txt",
    slot: 0,
    detail: "slot[0] declared aa… != on disk bb…",
  }
  let noise : DriftFinding = {
    kind: "unreadable",
    path: "b.txt",
    slot: 0,
    detail: "file absent",
  }
  let prints = drift_fingerprints([drift, noise])
  assert_eq(prints.length(), 1, msg="unreadable 不进指纹集")
  assert_true(prints.contains(drift_fingerprint(drift)))
  // 同一检出连续两轮:第二轮不算新
  assert_eq(new_drift_findings(prints, [drift, noise]).length(), 0)
  // 消失后再出现要重新入库(上一轮没有它)
  let empty : Map[String, Unit] = Map([])
  assert_eq(new_drift_findings(empty, [drift]).length(), 1)
}
