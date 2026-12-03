/// drift 哨兵的端到端用例(纯判定见 drift_wbtest.mbt):
///  - A:对端宣告与本机**版本相等**而内容不同 → 记一条 `drift` 历史;
///  - B:盘上字节与本机索引宣告不符 → 本地巡检记一条 `drift` 历史。
///
/// 两例都靠默认旋钮(8 条 / 30 分钟)在**第一次**触发:节流状态初值是 0,
/// 所以首次规划 / 首次扫描必然放行。

///|
async test "drift: 版本相等而声明内容不同 → 记一条 drift 历史(A)" {
  let root = actor_fresh_root("drift-declared")
  let _ = actor_write_file(root, "a.txt", "hello")
  let spec = actor_make_spec(root)
  let hist_dir = @fs.tmpdir(prefix="syncx-mb-drift-declared-")
  @async.with_task_group() <| group => {
    let handle = @daemon.start_session_actor(
      group,
      "dev-a",
      [spec],
      history_dir=hist_dir,
      history_max=100,
    )
    let _ = handle.send(@daemon.Cmd::ScanFolder("f1"))
    let _ = handle.sync_snapshot()
    let sink : @async.Queue[@daemon.Outbound] = @async.Queue(kind=Unbounded)
    let _ = handle.send(
      @daemon.Cmd::PeerOpen(folder="f1", remote_device_id="dev-b", sink~),
    )
    let _ = sink.get() // 首帧:本机索引指纹
    // 对端宣告的版本与本机一样({dev-a:1})、尺寸也一样,只有块哈希不同 ——
    // 规划判 Equal、无动作,只有哨兵能看见它(静默分叉的形态)。
    let _ = handle.send(
      @daemon.Cmd::PeerMessage(
        folder="f1",
        remote_device_id="dev-b",
        message=actor_index_message("f1", [
          actor_wire_entry("a.txt", "world", [("dev-a", 1L)]),
        ]),
      ),
    )
    let _ = handle.send(@daemon.Cmd::ApplyPlan("f1"))
    let _ = handle.sync_snapshot()
    let recs = @daemon.history_read(hist_dir, "f1", 100)
    assert_eq(recs.length(), 1, msg="一条检出 = 一条历史")
    assert_eq(recs[0].action, "drift")
    assert_eq(recs[0].kind, Some("declared"))
    assert_eq(recs[0].path, "a.txt")
    assert_eq(recs[0].direction, "remote")
    assert_eq(recs[0].device_id, Some("dev-b"))
    assert_eq(recs[0].slot, Some(0))
    match recs[0].detail {
      Some(detail) => assert_true(detail.contains("blocks[0]"), msg=detail)
      None => fail("drift 记录必须带证据")
    }
    // 内容一个字节都不该动:哨兵只报不回修
    assert_eq(actor_read_text("\{root}/a.txt"), "hello")
    let _ = handle.send(@daemon.Cmd::Shutdown)
  }
}

///|
async test "drift: 盘上字节与索引宣告不符 → 本地巡检记一条 drift 历史(B)" {
  let root = actor_fresh_root("drift-disk")
  let _ = actor_write_file(root, "f.bin", "hello")
  let spec = actor_make_spec(root)
  let hist_dir = @fs.tmpdir(prefix="syncx-mb-drift-disk-")
  let abs = "\{root}/f.bin"
  // 播种:尺寸与 mtime 都与盘上一致,只有块哈希是另一份内容的 —— 扫描器的
  // 免哈希快速路径会原样保留它,这份谎会被本机外推给整个舰队。
  let stamp = match @daemon.mtime_ms(abs) {
    Some(value) => value
    None => fail("要能读到 mtime")
  }
  let store = @daemon.IndexStore::open(spec.index_path)
  store.save_entry({
    path: "f.bin",
    version: Map([("dev-a", 1L)]),
    size: 5L,
    deleted: false,
    blocks: [@core.hash_block(@utf8.encode("world"))],
    cdh: None,
    clens: None,
    mtime: Some(stamp),
    placeholder: false,
  })
  store.close()
  @async.with_task_group() <| group => {
    let handle = @daemon.start_session_actor(
      group,
      "dev-a",
      [spec],
      history_dir=hist_dir,
      history_max=100,
    )
    let _ = handle.send(@daemon.Cmd::ScanFolder("f1"))
    let _ = handle.sync_snapshot()
    let recs = @daemon.history_read(hist_dir, "f1", 100)
    assert_eq(recs.length(), 1, msg="扫描本身不改条目,历史里只该有审计那一条")
    assert_eq(recs[0].action, "drift")
    assert_eq(recs[0].kind, Some("disk"))
    assert_eq(recs[0].path, "f.bin")
    assert_eq(recs[0].direction, "local")
    assert_eq(recs[0].device_id, None)
    assert_eq(recs[0].slot, Some(0))
    match recs[0].detail {
      Some(detail) => assert_true(detail.contains("on disk"), msg=detail)
      None => fail("drift 记录必须带证据")
    }
    let _ = handle.send(@daemon.Cmd::Shutdown)
  }
}
