///|
/// 接收认领台账(见 ledger.mbt)。夹具与断言都走公开命令面:Cmd::PeerOpen /
/// PeerMessage / ApplyPlan / Snapshot,与驱动层同一路径。
///
/// 放在独立文件里而不是并进 actor_test.mbt,是因为这几条用例的主题是「目录级
/// 共享事实」—— 同一个目录挂两条会话,而不是一条会话的状态机推进。

///|
/// 同时挂两条对端会话,消费掉首帧索引指纹(每建一条会话各发一帧),
/// 返回两条会话的出站队列。
async fn ledger_open_two(
  handle : @daemon.ActorHandle,
  device_a : String,
  device_b : String,
) -> (@async.Queue[@daemon.Outbound], @async.Queue[@daemon.Outbound]) {
  let sink_a : @async.Queue[@daemon.Outbound] = @async.Queue(kind=Unbounded)
  let sink_b : @async.Queue[@daemon.Outbound] = @async.Queue(kind=Unbounded)
  let _ = handle.send(
    @daemon.Cmd::PeerOpen(folder="f1", remote_device_id=device_a, sink=sink_a),
  )
  let _ = handle.send(
    @daemon.Cmd::PeerOpen(folder="f1", remote_device_id=device_b, sink=sink_b),
  )
  // 挂上会话必发一帧本机索引指纹:阻塞取走它,后面的断言才只看规划产物
  let _ = sink_a.get()
  let _ = sink_b.get()
  (sink_a, sink_b)
}

///|
/// 取走队列里第一条块请求(没有则 None,同时把非块请求的残留帧吃掉)。
fn ledger_take_request(
  sink : @async.Queue[@daemon.Outbound],
) -> @net.WireBlockRequest? {
  let mut found : @net.WireBlockRequest? = None
  while true {
    match actor_try_peek(sink) {
      Some(BlockRequest(request)) =>
        if found is None {
          found = Some(request)
        }
      Some(_) => ()
      None => break
    }
  }
  found
}

///|
/// 同一路径的同一版本被两台对端同时宣告:只有一条会话能认领并拉块。
/// 两条都拉 = 两份中间态各自 rename、两边索引各记一份版本向量,
/// 落地的是「谁的块先齐」的那份 —— 静默永久分叉。
async test "ledger: 两条会话对同一版本只规划一份接收" {
  let root = actor_fresh_root("ledger-dup")
  let spec = actor_make_spec(root)
  @async.with_task_group() <| group => {
    let handle = @daemon.start_session_actor(group, "dev-a", [spec])
    let (sink_b, sink_c) = ledger_open_two(handle, "dev-b", "dev-c")
    // 两台对端宣告同一份内容(版本向量各自带自己,但指纹只看内容)
    let from_b : Array[@net.WireEntry] = [
      actor_wire_entry("dup.txt", "same-content", [("dev-b", 1L)]),
    ]
    let from_c : Array[@net.WireEntry] = [
      actor_wire_entry("dup.txt", "same-content", [("dev-c", 1L)]),
    ]
    let _ = handle.send(
      @daemon.Cmd::PeerMessage(
        folder="f1",
        remote_device_id="dev-b",
        message=actor_index_message("f1", from_b, full=true),
      ),
    )
    let _ = handle.send(
      @daemon.Cmd::PeerMessage(
        folder="f1",
        remote_device_id="dev-c",
        message=actor_index_message("f1", from_c, full=true),
      ),
    )
    let _ = handle.send(@daemon.Cmd::ApplyPlan("f1"))
    // 屏障:ApplyPlan 是异步消化的,取快照即此前的命令都已处理完
    let snap = handle.sync_snapshot()
    // 只认领一份:在途接收计数取自台账(见 ledger.mbt 的 fresh_claim_count)
    assert_eq(snap.folders[0].in_flight_receives, 1)
    let request_b = ledger_take_request(sink_b)
    let request_c = ledger_take_request(sink_c)
    // 恰好一侧拿到块请求:谁来收由规划先后决定,不稳定,只断「有且只有一条」
    let only_one = match (request_b, request_c) {
      (Some(_), None) => true
      (None, Some(_)) => false
      _ => fail("同版本应恰好一条会话拉块")
    }
    let request = match (request_b, request_c) {
      (Some(r), _) => r
      (_, Some(r)) => r
      _ => fail("应有块请求")
    }
    assert_eq(request.path, "dup.txt")
    // 收回块 → 落地;认领随落地交还(在途归零)
    let owner = if only_one { "dev-b" } else { "dev-c" }
    let _ = handle.send(
      @daemon.Cmd::PeerMessage(
        folder="f1",
        remote_device_id=owner,
        message=actor_block_response(
          "f1", "dup.txt", request.hash, "same-content",
        ),
      ),
    )
    let snap2 = handle.sync_snapshot()
    assert_eq(snap2.folders[0].entries, 1L)
    assert_eq(snap2.folders[0].in_flight_receives, 0)
    assert_eq(actor_read_text("\{root}/dup.txt"), "same-content")
    let _ = handle.send(@daemon.Cmd::Shutdown)
  }
}

///|
/// 会话拆除必须交还认领:否则另一条会话对同一版本要干等到保鲜期过,
/// 一次普通断开就演变成分钟级收敛延迟。
async test "ledger: 会话拆除后另一条会话立刻能接手" {
  let root = actor_fresh_root("ledger-close")
  let spec = actor_make_spec(root)
  @async.with_task_group() <| group => {
    let handle = @daemon.start_session_actor(group, "dev-a", [spec])
    let (sink_b, _) = ledger_open_two(handle, "dev-b", "dev-c")
    let entries : Array[@net.WireEntry] = [
      actor_wire_entry("handover.txt", "abc", [("dev-b", 1L)]),
    ]
    let _ = handle.send(
      @daemon.Cmd::PeerMessage(
        folder="f1",
        remote_device_id="dev-b",
        message=actor_index_message("f1", entries, full=true),
      ),
    )
    let _ = handle.send(@daemon.Cmd::ApplyPlan("f1"))
    let _ = handle.sync_snapshot()
    assert_true(ledger_take_request(sink_b) is Some(_))
    // 拆掉持有认领的会话(回块之前),再让第三条会话宣告同一版本
    let _ = handle.send(
      @daemon.Cmd::PeerClose(folder="f1", remote_device_id="dev-b"),
    )
    let sink_d : @async.Queue[@daemon.Outbound] = @async.Queue(kind=Unbounded)
    let _ = handle.send(
      @daemon.Cmd::PeerOpen(folder="f1", remote_device_id="dev-d", sink=sink_d),
    )
    let _ = handle.sync_snapshot()
    let _ = actor_try_peek(sink_d) // 首帧指纹
    let _ = handle.send(
      @daemon.Cmd::PeerMessage(
        folder="f1",
        remote_device_id="dev-d",
        message=actor_index_message("f1", entries, full=true),
      ),
    )
    let _ = handle.send(@daemon.Cmd::ApplyPlan("f1"))
    let _ = handle.sync_snapshot()
    assert_true(ledger_take_request(sink_d) is Some(_))
    let _ = handle.send(@daemon.Cmd::Shutdown)
  }
}

///|
/// 不同版本不被挡:认领只对「同一版本」去重,对端推来新内容照常规划
/// (否则一次失败认领会让这条路径在整个保鲜期内都收不到更新)。
async test "ledger: 同路径不同版本照常规划" {
  let root = actor_fresh_root("ledger-newver")
  let spec = actor_make_spec(root)
  @async.with_task_group() <| group => {
    let handle = @daemon.start_session_actor(group, "dev-a", [spec])
    let (sink_b, sink_c) = ledger_open_two(handle, "dev-b", "dev-c")
    let old : Array[@net.WireEntry] = [
      actor_wire_entry("v.txt", "version-one", [("dev-b", 1L)]),
    ]
    let _ = handle.send(
      @daemon.Cmd::PeerMessage(
        folder="f1",
        remote_device_id="dev-b",
        message=actor_index_message("f1", old, full=true),
      ),
    )
    let _ = handle.send(@daemon.Cmd::ApplyPlan("f1"))
    let _ = handle.sync_snapshot()
    assert_true(ledger_take_request(sink_b) is Some(_))
    // 另一台对端宣告的是更新内容:指纹不同,不该被上一份认领挡住
    let fresh : Array[@net.WireEntry] = [
      actor_wire_entry("v.txt", "version-two", [("dev-c", 1L)]),
    ]
    let _ = handle.send(
      @daemon.Cmd::PeerMessage(
        folder="f1",
        remote_device_id="dev-c",
        message=actor_index_message("f1", fresh, full=true),
      ),
    )
    let _ = handle.send(@daemon.Cmd::ApplyPlan("f1"))
    let _ = handle.sync_snapshot()
    let request = match ledger_take_request(sink_c) {
      Some(r) => r
      None => fail("新版本应照常规划接收")
    }
    assert_eq(request.path, "v.txt")
    let _ = handle.send(@daemon.Cmd::Shutdown)
  }
}
