///|
/// 磁盘守卫的端到端黑盒测试:不真的把盘写满 —— 守卫只看条目**声明尺寸**,
/// 所以让对端宣告一个 1 PiB 的文件,任何机器都会被拦下来。

///|
/// 构造一条「声明尺寸巨大、内容不可得」的远端条目(守卫拦下后不会去拉块,
/// 所以块哈希用占位串即可)。
fn guard_huge_entry(path : String, version : Int64) -> @net.WireEntry {
  {
    path,
    version: [("dev-b", version)],
    size: @daemon.DISK_GUARD_MIN_FREE_BYTES * 4096L,
    deleted: false,
    blocks: ["aa"],
    mtime: 0.0,
    cdh: None,
    clens: None,
  }
}

///|
async test "actor: 盘装不下就整轮拦下接收,改小后自动恢复" {
  let root = actor_fresh_root("guard")
  let spec = actor_make_spec(root)
  @async.with_task_group() <| group => {
    let handle = @daemon.start_session_actor(group, "dev-a", [spec])
    let sink : @async.Queue[@daemon.Outbound] = @async.Queue(kind=Unbounded)
    let _ = handle.send(
      @daemon.Cmd::PeerOpen(folder="f1", remote_device_id="dev-b", sink~),
    )
    let _ = sink.get() // 首帧是本机索引指纹
    // 对端宣告一个 1 PiB 的文件:预估净需远超可用空间 → 整轮拦下
    let huge : Array[@net.WireEntry] = [guard_huge_entry("huge.bin", 1L)]
    let _ = handle.send(
      @daemon.Cmd::PeerMessage(
        folder="f1",
        remote_device_id="dev-b",
        message=actor_index_message("f1", huge, full=true),
      ),
    )
    let _ = handle.send(@daemon.Cmd::ApplyPlan("f1"))
    // 一条块请求都不该发出(不写半截文件),状态标上「盘快满」并带住证据
    assert_true(actor_try_peek(sink) is None)
    let snap = handle.sync_snapshot()
    let info = match snap.folders[0].disk_blocked {
      Some(info) => info
      None => fail("磁盘守卫应拦下整轮接收")
    }
    assert_true(info.needed > 0L)
    assert_true(info.ts > 0L)
    // 对端改小成真正 8 字节的内容:需求 8 字节 < 水位 → 恢复接收
    let small : Array[@net.WireEntry] = [
      actor_wire_entry("huge.bin", "12345678", [("dev-b", 2L)]),
    ]
    let _ = handle.send(
      @daemon.Cmd::PeerMessage(
        folder="f1",
        remote_device_id="dev-b",
        message=actor_index_message("f1", small),
      ),
    )
    let _ = handle.send(@daemon.Cmd::ApplyPlan("f1"))
    let snap = handle.sync_snapshot()
    assert_false(match snap.folders[0].disk_blocked {
      Some(_) => true
      None => false
    })
    let request = match sink.get() {
      BlockRequest(req) => req
      _ => fail("恢复后应发出块请求")
    }
    assert_eq(request.path, "huge.bin")
    let _ = handle.send(@daemon.Cmd::Shutdown)
    ()
  }
}
