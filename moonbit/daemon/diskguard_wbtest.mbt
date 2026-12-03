///|
/// 磁盘守卫白盒单测:判定表、中间态已收字节的扣减口径、本轮净需预估。
///
/// 为什么不测「真的把盘写满」:守卫只看**声明尺寸**与 manifest 位图,不看
/// 真实字节,所以这三段都能在几毫秒里精确断言;端到端的「拦下 → 恢复 → 重放」
/// 由 `diskguard_test.mbt` 用一个声明 1 PiB 的条目走真实 actor。

///|
/// 造一条声明尺寸的条目(内容哈希用占位串:守卫不读 tmp,只读 manifest)。
fn guard_entry(
  path : String,
  size : Int64,
  blocks : Array[String],
  deleted~ : Bool = false,
) -> Entry {
  {
    path,
    version: Map([("dev-b", 1L)]),
    size,
    deleted,
    blocks,
    cdh: None,
    clens: None,
    mtime: None,
    placeholder: false,
  }
}

///|
test "disk_allows: 量不到就放行,够不够看「需求 + 水位」" {
  let min = DISK_GUARD_MIN_FREE_BYTES
  // 量不到盘(Windows / 路径不可读):放行 —— 守卫不能因为自己失明更糟
  assert_true(disk_allows(None, 1024L))
  assert_true(disk_allows(None, min * 4096L))
  // 刚好覆盖需求 + 水位:放行
  assert_true(disk_allows(Some(1024L + min), 1024L))
  // 差一字节:拦
  assert_false(disk_allows(Some(1024L + min - 1L), 1024L))
  // 无需求时只看水位(复检走这条)
  assert_true(disk_allows(Some(min), 0L))
  assert_false(disk_allows(Some(min - 1L), 0L))
}

///|
/// free_bytes_at:真实路径量得出正数;不存在的路径量不到(None)= 上层放行。
test "free_bytes_at: 真实路径有值,查不到回 None" {
  match free_bytes_at("/tmp") {
    Some(bytes) => assert_true(bytes > 0L)
    None => fail("statvfs /tmp 应当成功")
  }
  assert_true(free_bytes_at("/tmp/syncx-mb-no-such-dir-\{now_ms()}") is None)
}

///|
async test "partial_received_bytes: 只按 manifest 位图算,指纹不符归零" {
  let root = "/tmp/syncx-mb-guard-partial-\{now_ms()}"
  @fs.mkdir(root, recursive=true, allow_exist=true)
  let block = @core.BLOCK_SIZE.to_int64()
  let entry = guard_entry("big.bin", block * 2L, ["aa", "bb"])
  let paths = partial_paths("\{root}/big.bin")
  // 位图与 tmp 必须成对:tmp 不在时守卫记 0(begin 会整对作废重来)
  @fs.write_file(paths.tmp, b"", create_mode=CreateOrTruncate)
  // 只收了第一块:位图置 0 号槽
  let bitmap = SlotBitmap::new(2)
  bitmap.set(0)
  write_manifest(
    paths.manifest,
    {
      v: 1,
      fingerprint: entry_fingerprint(entry),
      cdc: false,
      slots: 2,
      bitmap: bitmap.to_base64(),
      started_at: 0L,
      updated_at: 0L,
    },
  ) catch {
    e => fail("写 manifest 失败:\{@debug.to_string(e)}")
  }
  assert_eq(partial_received_bytes(root, entry, false), block)
  // 指纹不符(内容变了):中间态整份作废,记 0 而不是把旧字节算进来
  let other = guard_entry("big.bin", block * 2L, ["cc", "dd"])
  assert_eq(partial_received_bytes(root, other, false), 0L)
  // 没有中间态
  assert_eq(partial_received_bytes(root, guard_entry("none.bin", 8L, ["ee"]), false), 0L)
  // 只有位图、tmp 没了:不扣(否则会低估需求,放行一次注定写失败的接收)
  @fs.remove(paths.tmp)
  assert_eq(partial_received_bytes(root, entry, false), 0L)
}

///|
async test "estimate_inbound_bytes: 扣本地释放与在途中间态,send/delete 不计" {
  let root = "/tmp/syncx-mb-guard-est-\{now_ms()}"
  @fs.mkdir(root, recursive=true, allow_exist=true)
  let block = @core.BLOCK_SIZE.to_int64()
  let remote_entry = guard_entry("big.bin", block * 2L, ["aa", "bb"])
  // 盘上已收第一块(与上一条测试同款 manifest)
  let bitmap = SlotBitmap::new(2)
  bitmap.set(0)
  @fs.write_file(
    partial_paths("\{root}/big.bin").tmp,
    b"",
    create_mode=CreateOrTruncate,
  )
  write_manifest(
    partial_paths("\{root}/big.bin").manifest,
    {
      v: 1,
      fingerprint: entry_fingerprint(remote_entry),
      cdc: false,
      slots: 2,
      bitmap: bitmap.to_base64(),
      started_at: 0L,
      updated_at: 0L,
    },
  ) catch {
    e => fail("写 manifest 失败:\{@debug.to_string(e)}")
  }
  let remote : Map[String, Entry] = Map([("big.bin", remote_entry)])
  let receive : Array[@core.PlanAction] = [
    @core.PlanAction::Receive(path="big.bin", entry=core_of(remote_entry)),
  ]
  // 本地无该文件:需求 = 2 块 - 已收 1 块
  assert_eq(
    estimate_inbound_bytes(root, Map([]), remote, receive),
    block,
  )
  // 本地有 1 块活条目(将被覆盖、释放):需求 = 2 - 1 - 1 = 0
  let local_live : Map[String, Entry] = Map([
    ("big.bin", guard_entry("big.bin", block, ["aa"])),
  ])
  assert_eq(estimate_inbound_bytes(root, local_live, remote, receive), 0L)
  // 本地是墓碑:不释放空间,需求仍是 1 块
  let local_tomb : Map[String, Entry] = Map([
    ("big.bin", guard_entry("big.bin", block, [], deleted=true)),
  ])
  assert_eq(estimate_inbound_bytes(root, local_tomb, remote, receive), block)
  // 只有外推/删除的轮次不占本机盘
  let others : Array[@core.PlanAction] = [
    @core.PlanAction::Send(path="big.bin", entry=core_of(remote_entry)),
    @core.PlanAction::Delete(path="big.bin"),
  ]
  assert_eq(estimate_inbound_bytes(root, Map([]), remote, others), 0L)
  // 冲突也要算(远端那份同样要落盘)
  let conflict : Array[@core.PlanAction] = [
    @core.PlanAction::Conflict(
      path="big.bin",
      local_entry=core_of(guard_entry("big.bin", block, ["aa"])),
      remote_entry=core_of(remote_entry),
    ),
  ]
  assert_eq(estimate_inbound_bytes(root, Map([]), remote, conflict), block)
}
