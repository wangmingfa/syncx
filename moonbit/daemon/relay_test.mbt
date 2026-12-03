///|
/// 中转(ADR-0014)黑盒测试:一个 hub 目录挂两条会话(dev-c 与 dev-a),
/// C 推来的增量落地后应当被转给 A;全量轮次与接收模式都不转。
///
/// 拓扑:A–hub–C(A 与 C 之间没有连接)。只靠本机扫描,hub 永远不会为 C 的
/// 改动生成「本地事件」,所以不中转时 A 要等到重连做 full 交换才看得到。

///|
/// 挂两条会话并取走各自的索引指纹帧。
async fn relay_open_pair(
  handle : @daemon.ActorHandle,
  sink_a : @async.Queue[@daemon.Outbound],
  sink_c : @async.Queue[@daemon.Outbound],
) -> Unit {
  let _ = handle.send(
    @daemon.Cmd::PeerOpen(folder="f1", remote_device_id="dev-a", sink=sink_a),
  )
  let _ = handle.send(
    @daemon.Cmd::PeerOpen(folder="f1", remote_device_id="dev-c", sink=sink_c),
  )
  // 挂上会话必发一帧本机索引指纹:阻塞取走,后面的断言才只看中转产物
  let _ = sink_a.get()
  let _ = sink_c.get()
}

///|
/// 走一遍「C 推增量 → hub 拉块 → 回块落地」,返回 hub 发给 C 的块请求。
async fn relay_push_from_c(
  handle : @daemon.ActorHandle,
  sink_c : @async.Queue[@daemon.Outbound],
  path : String,
  content : String,
  full~ : Bool = false,
) -> @net.WireBlockRequest {
  let _ = handle.send(
    @daemon.Cmd::PeerMessage(
      folder="f1",
      remote_device_id="dev-c",
      message=actor_index_message(
        "f1",
        [actor_wire_entry(path, content, [("dev-c", 1L)])],
        full~,
      ),
    ),
  )
  let _ = handle.send(@daemon.Cmd::ApplyPlan("f1"))
  let request = match sink_c.get() {
    BlockRequest(req) => req
    _ => fail("hub 应向 C 拉块")
  }
  let _ = handle.send(
    @daemon.Cmd::PeerMessage(
      folder="f1",
      remote_device_id="dev-c",
      message=actor_block_response("f1", path, request.hash, content),
    ),
  )
  request
}

///|
async test "relay: 增量落地后转给同目录其它对端,来源端不收" {
  let root = actor_fresh_root("relay")
  let spec = actor_make_spec(root)
  @async.with_task_group() <| group => {
    let handle = @daemon.start_session_actor(group, "hub", [spec])
    let sink_a : @async.Queue[@daemon.Outbound] = @async.Queue(kind=Unbounded)
    let sink_c : @async.Queue[@daemon.Outbound] = @async.Queue(kind=Unbounded)
    relay_open_pair(handle, sink_a, sink_c)
    let _ = relay_push_from_c(handle, sink_c, "c.txt", "hello", full=false)
    // A 收到中转帧:delta + relayed,内容就是 C 的那条(带原作者的计数器)
    let (entries, full, relayed) = match sink_a.get() {
      Entries(entries~, full~, relayed~) => (entries, full, relayed)
      _ => fail("A 应收到中转帧")
    }
    assert_false(full)
    assert_true(relayed)
    assert_eq(entries.length(), 1)
    assert_eq(entries[0].path, "c.txt")
    assert_eq(entries[0].version, [("dev-c", 1L)])
    // 来源端 C 不该收到回弹:它刚发过,中转排除了来源会话
    let _ = handle.sync_snapshot() // 屏障:此前命令都已消化
    assert_true(actor_try_peek(sink_c) is None)
    let _ = handle.send(@daemon.Cmd::Shutdown)
    ()
  }
}

///|
async test "relay: 全量轮次不中转(重连时的全量交换本来就带全量版本)" {
  let root = actor_fresh_root("relay-full")
  let spec = actor_make_spec(root)
  @async.with_task_group() <| group => {
    let handle = @daemon.start_session_actor(group, "hub", [spec])
    let sink_a : @async.Queue[@daemon.Outbound] = @async.Queue(kind=Unbounded)
    let sink_c : @async.Queue[@daemon.Outbound] = @async.Queue(kind=Unbounded)
    relay_open_pair(handle, sink_a, sink_c)
    let _ = relay_push_from_c(handle, sink_c, "c.txt", "hello", full=true)
    let snap = handle.sync_snapshot()
    assert_eq(snap.folders[0].entries, 1L) // 文件确实落地了
    assert_true(actor_try_peek(sink_a) is None) // 只是不中转
    let _ = handle.send(@daemon.Cmd::Shutdown)
    ()
  }
}

///|
async test "relay: 接收模式不中转(它的契约就是不往外推索引帧)" {
  let root = actor_fresh_root("relay-ro")
  let spec = actor_make_spec(root, receive_only=true)
  @async.with_task_group() <| group => {
    let handle = @daemon.start_session_actor(group, "hub", [spec])
    let sink_a : @async.Queue[@daemon.Outbound] = @async.Queue(kind=Unbounded)
    let sink_c : @async.Queue[@daemon.Outbound] = @async.Queue(kind=Unbounded)
    relay_open_pair(handle, sink_a, sink_c)
    let _ = relay_push_from_c(handle, sink_c, "c.txt", "hello", full=false)
    let snap = handle.sync_snapshot()
    assert_eq(snap.folders[0].entries, 1L)
    assert_true(actor_try_peek(sink_a) is None)
    let _ = handle.send(@daemon.Cmd::Shutdown)
    ()
  }
}

///|
async test "relay: 应用对端墓碑也转(否则兄弟端要等到重连才补删)" {
  let root = actor_fresh_root("relay-del")
  // 先让 hub 手上有 f.txt(本地扫描建条目),再让 C 宣告它的墓碑
  let _ = actor_write_file(root, "f.txt", "hello")
  let spec = actor_make_spec(root)
  @async.with_task_group() <| group => {
    let handle = @daemon.start_session_actor(group, "hub", [spec])
    let _ = handle.send(@daemon.Cmd::ScanFolder("f1"))
    let sink_a : @async.Queue[@daemon.Outbound] = @async.Queue(kind=Unbounded)
    let sink_c : @async.Queue[@daemon.Outbound] = @async.Queue(kind=Unbounded)
    relay_open_pair(handle, sink_a, sink_c)
    // C 的墓碑版本更大(本机扫描建的是 {hub:1},这里 {hub:2} 严格更新)
    // → hub 走 delete 分支应用删除,并把这条墓碑转给 A
    let _ = handle.send(
      @daemon.Cmd::PeerMessage(
        folder="f1",
        remote_device_id="dev-c",
        message=actor_index_message("f1", [
          actor_wire_entry("f.txt", "", [("hub", 2L)], deleted=true),
        ]),
      ),
    )
    let _ = handle.send(@daemon.Cmd::ApplyPlan("f1"))
    let (entries, relayed) = match sink_a.get() {
      Entries(entries~, relayed~, ..) => (entries, relayed)
      _ => fail("墓碑也要中转给 A")
    }
    assert_true(relayed)
    assert_eq(entries.length(), 1)
    assert_eq(entries[0].path, "f.txt")
    assert_true(entries[0].deleted)
    let _ = handle.send(@daemon.Cmd::Shutdown)
    ()
  }
}
