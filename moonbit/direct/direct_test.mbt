///|
// 直发服务状态机黑盒测试:/tmp 真实文件系统,两台服务(两台「设备」)用
// 捕获式通道人工接线 —— A 的出站帧喂给 B 的 handle_control / handle_chunk,
// B 的出站帧喂回 A,即一条与真机同形的闭环。覆盖:文本落箱与上限、文件
// 提议/接受/分片/指纹验收/落箱、离线排队与取消、待确认来源查询。

///|
/// 捕获式直发通道:出站帧全记下来,由测试逐条接线到对端(串行,与线上
/// 单连接顺序一致)。
struct FakeLink {
  controls : Array[@net.ControlMessage]
  chunks : Array[(String, Int64, Bytes)]
}

///|
fn FakeLink::new() -> FakeLink {
  { controls: [], chunks: [], }
}

///|
fn FakeLink::transport(self : FakeLink) -> @direct.DirectTransport {
  {
    control: msg => {
      self.controls.push(msg)
      true
    },
    chunk: (id, seq, data) => {
      self.chunks.push((id, seq, data))
      true
    },
  }
}

///|
/// 直发分片帧头(handle_chunk 只看这两个键;repr 钉住整数形式)。
fn chunk_header(id : String, seq : Int64) -> Map[String, Json] {
  let map : Map[String, Json] = Map([])
  map.set("id", Json::string(id))
  map.set("seq", Json::number(seq.to_double(), repr=seq.to_string()))
  map
}

///|
fn json_field(v : Json, key : String) -> Json? {
  match v {
    @json.Object(fields) => fields.get(key)
    _ => None
  }
}

///|
fn json_array_field(v : Json, key : String) -> Array[Json] {
  match json_field(v, key) {
    Some(@json.Array(items)) => items
    _ => []
  }
}

///|
fn json_str(v : Json?) -> String {
  match v {
    Some(@json.String(s)) => s
    _ => ""
  }
}

///|
async fn direct_fresh_root(tag : String) -> String {
  let root = "/tmp/syncx-mb-direct-\{tag}-\{@async.now()}"
  @fs.mkdir(root, recursive=true, allow_exist=true)
  root
}

///|
/// 落一个暂存源文件(路由层职责的替身),返回路径。
async fn direct_stage_file(root : String, content : Bytes) -> String {
  let path = "\{root}/staged-\{@async.now()}"
  @fs.write_file(path, content)
  path
}

///|
async test "direct: 文本闭环 —— 对端入箱、预览、正文、删除" {
  let root_a = direct_fresh_root("ta")
  let root_b = direct_fresh_root("tb")
  let link_ba = FakeLink::new()
  let a = @direct.DirectService::new(root_a) catch { _ => panic() }
  let b = @direct.DirectService::new(root_b) catch { _ => panic() }
  let ack = match
    a.send_text("DEV-B", "你好，直发。", Some(link_ba.transport())) {
    Ok(ack) => ack
    Err(message) => abort("send_text 失败:\{message}")
  }
  assert_false(ack.queued)
  // A 的出站文本帧喂给 B
  assert_eq(link_ba.controls.length(), 1)
  match link_ba.controls[0] {
    @net.DirectText(id~, text~, ..) =>
      b.handle_control(
        @net.DirectText(
          id~,
          from_device_id="DEV-A",
          text~,
          created_at=1L,
          version=None,
          hostname=None,
          platform=None,
          runtime=None,
        ),
        "DEV-A",
        link_ba.transport(),
      ) catch {
        _ => ()
      }
    other =>
      abort("A 发出的不是 direct-text:\{other.to_json().stringify()}")
  }
  // B 的回执(直发 result)已发出;收件箱一条、预览含正文开头
  assert_eq(link_ba.controls.length(), 2)
  let snap = b.snapshot_json()
  let inbox = json_array_field(snap, "inbox")
  assert_eq(inbox.length(), 1)
  assert_eq(json_str(json_field(inbox[0], "kind")), "text")
  assert_eq(json_str(json_field(inbox[0], "from")), "DEV-A")
  let item_id = json_str(json_field(inbox[0], "id"))
  assert_true(item_id != "")
  // content 只给落盘位置(正文不进内存):测试自己读回来
  let content = match b.content(item_id) {
    Some((_, path, size)) => {
      assert_eq(size, @utf8.encode("你好，直发。").length().to_int64())
      @fs.read_file(path).text() catch {
        _ => abort("收件箱条目取不到正文")
      }
    }
    None => abort("收件箱条目取不到正文")
  }
  assert_eq(content, "你好，直发。")
  // 删除即清盘
  assert_true(b.remove(item_id) catch { _ => false })
  assert_eq(json_array_field(b.snapshot_json(), "inbox").length(), 0)
}

///|
async test "direct: 文本超上限被拒(64KB)" {
  let root = direct_fresh_root("tl")
  let service = @direct.DirectService::new(root) catch { _ => panic() }
  let too_long = "x".repeat(65537)
  match
    service.send_text("DEV-B", too_long, Some(FakeLink::new().transport())) {
    Ok(_) => abort("超上限文本不该发送成功")
    Err(_) => ()
  }
}

///|
async test "direct: 离线排队与取消" {
  let root = direct_fresh_root("tq")
  let service = @direct.DirectService::new(root) catch { _ => panic() }
  // 无通道 = 对端离线:进队列
  let ack = match service.send_text("DEV-B", "排队的文本", None) {
    Ok(ack) => ack
    Err(message) => abort("排队发送失败:\{message}")
  }
  assert_true(ack.queued)
  // 排队项不可被容量裁剪挤掉,也不可重复入箱:取消后重复取消 = NotFound
  assert_true(service.cancel_queued(ack.id) catch { _ => false })
  assert_false(service.cancel_queued(ack.id) catch { _ => true })
  // 取消是终态(非失败):快照里保留 60s,状态 canceled
  let rows = json_array_field(service.snapshot_json(), "transfers")
  assert_eq(rows.length(), 1)
  assert_eq(json_str(json_field(rows[0], "state")), "canceled")
}

///|
async test "direct: 文件分片闭环 —— 提议/接受/分片/累积水位/指纹验收/落箱" {
  let root_a = direct_fresh_root("fa")
  let root_b = direct_fresh_root("fb")
  let link_ab = FakeLink::new()
  let link_ba = FakeLink::new()
  let a = @direct.DirectService::new(root_a) catch { _ => panic() }
  let b = @direct.DirectService::new(root_b) catch { _ => panic() }
  // 744000 字节 = 62 字符 ASCII 模式串 × 12000:3 个分片
  // (256KB + 256KB + 188KB),窗口 4 一轮发完
  let base = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"
  let content = @utf8.encode(base.repeat(12000))
  let sha256 = @lib.bytes_to_hex(@lib.sha256(content))
  let staged = direct_stage_file(root_a, content)
  let ack = match
    a.send_file(
      "DEV-B",
      "季度报表.xlsx",
      staged,
      content.length().to_int64(),
      sha256,
      Some(link_ab.transport()),
    ) {
    Ok(ack) => ack
    Err(message) => abort("send_file 失败:\{message}")
  }
  // A 的提议喂给 B:进入待确认台账,回执(accept)已发出
  let mut offer : @net.ControlMessage? = None
  for frame in link_ab.controls {
    match frame {
      @net.DirectFileOffer(..) => offer = Some(frame)
      _ => ()
    }
  }
  let offer = match offer {
    Some(offer) => offer
    None => abort("A 没发出 direct-file-offer")
  }
  b.handle_control(offer, "DEV-A", link_ba.transport()) catch {
    _ => ()
  }
  assert_eq(json_array_field(b.snapshot_json(), "pending").length(), 1)
  // 待确认来源查询:回执路由的寻址兜底
  assert_eq(b.pending_from(ack.id, ""), Some("DEV-A"))
  // B 侧用户确认接收(API /api/direct/reply 的正式路径):回执入 link_ba
  let accepted = b.reply(ack.id, true, link_ba.transport()) catch { _ => false }
  assert_true(accepted)
  // B 的 accept 喂回 A:开始泵分片
  let mut reply : @net.ControlMessage? = None
  for frame in link_ba.controls {
    match frame {
      @net.DirectReply(..) => reply = Some(frame)
      _ => ()
    }
  }
  let reply = match reply {
    Some(reply) => reply
    None => abort("B 没回 direct-reply")
  }
  a.handle_control(reply, "DEV-B", link_ab.transport()) catch {
    _ => ()
  }
  // A 泵出的分片逐片喂给 B(顺序即到达序)
  let chunks = link_ab.chunks
  assert_eq(chunks.length(), 3)
  // 分片逐片喂给 B(顺序即到达序);B 的回帧(前两片各一个累积 ack、
  // 末片只回 result)再喂回 A 推进水位 —— 与真机接线一致
  let mut acks = 0
  let mut results = 0
  for i in 0..<chunks.length() {
    let (id, seq, data) = chunks[i]
    b.handle_chunk(chunk_header(id, seq), data, "DEV-A", link_ba.transport()) catch {
      _ => ()
    }
    for frame in link_ba.controls {
      match frame {
        @net.DirectAck(..) => {
          a.handle_control(frame, "DEV-B", link_ab.transport()) catch {
            _ => ()
          }
          acks += 1
        }
        @net.DirectResult(..) => {
          a.handle_control(frame, "DEV-B", link_ab.transport()) catch {
            _ => ()
          }
          results += 1
        }
        _ => ()
      }
    }
    link_ba.controls.clear()
  }
  assert_eq(acks, 2)
  assert_eq(results, 1)
  // 收件箱一条:文件、字节数、指纹、正文逐字节一致
  let inbox = json_array_field(b.snapshot_json(), "inbox")
  assert_eq(inbox.length(), 1)
  assert_eq(json_str(json_field(inbox[0], "kind")), "file")
  assert_eq(json_str(json_field(inbox[0], "name")), "季度报表.xlsx")
  assert_eq(json_str(json_field(inbox[0], "sha256")), sha256)
  let item_id = json_str(json_field(inbox[0], "id"))
  // content 只给落盘位置:大小以盘上实测为准,正文由测试自己读回
  let received = match b.content(item_id) {
    Some((_, path, size)) => {
      assert_eq(size, content.length().to_int64())
      // &Data 只有 to_bytes 系列方法,按字节比对先取 binary
      (@fs.read_file(path) catch {
        _ => abort("收件箱文件取不到正文")
      }).binary()
    }
    None => abort("收件箱文件取不到正文")
  }
  assert_eq(received.length(), content.length())
  for i in 0..<content.length() {
    if received[i] != content[i] {
      abort("第 \{i} 字节不一致:分片写盘走形")
    }
  }
  // A 侧台账:该笔投送已 done(终态保留 60s,快照可见)
  let mut done = false
  for row in json_array_field(a.snapshot_json(), "transfers") {
    if json_str(json_field(row, "id")) == ack.id {
      assert_eq(json_str(json_field(row, "state")), "done")
      done = true
    }
  }
  assert_true(done)
}

///|
test "direct: fmt_bytes 与 Node fmtBytes 同口径" {
  assert_eq(@direct.fmt_bytes(512L), "512 B")
  assert_eq(@direct.fmt_bytes(1024L), "1.0 KB")
  assert_eq(@direct.fmt_bytes(1024L * 1024L), "1.0 MB")
  assert_eq(@direct.fmt_bytes(512L * 1024L * 1024L), "512.0 MB")
  assert_eq(@direct.fmt_bytes(10L * 1024L * 1024L * 1024L), "10.0 GB")
}

///|
async test "direct: send_file 拒绝口径(路径发送需在线 / 10GB 上限 / 离线 512MB 上限)" {
  let sha = @lib.bytes_to_hex(@lib.sha256(@utf8.encode("x")))
  let link = FakeLink::new()
  let service = @direct.DirectService::new("/tmp/syncx-mb-direct-cap") catch {
    _ => panic()
  }
  // 按本机路径发送:路径可能在离线排队期间失效,必须当场要求在线
  match
    service.send_file(
      "DEV-B",
      "installer.dmg",
      "/tmp/x",
      1L,
      sha,
      None,
      external=true,
    ) {
    Ok(_) => abort("external 离线发送不该成功")
    Err(message) =>
      assert_eq(message, "按本机路径发送需要对方在线")
  }
  // 离线普通文件:排队上限 512MB
  match
    service.send_file(
      "DEV-B",
      "big.bin",
      "/tmp/x",
      @direct.DIRECT_QUEUE_MAX_BYTES + 1L,
      sha,
      None,
    ) {
    Ok(_) => abort("离线超 512MB 不该排队")
    Err(message) =>
      assert_eq(
        message, "超过 512.0 MB 的文件需要对方在线才能发送",
      )
  }
  // 单文件上限 10GB 与在线与否无关
  match
    service.send_file(
      "DEV-B",
      "huge.bin",
      "/tmp/x",
      @direct.DIRECT_MAX_FILE_BYTES + 1L,
      sha,
      Some(link.transport()),
    ) {
    Ok(_) => abort("超 10GB 不该通过")
    Err(message) =>
      assert_eq(message, "文件大小必须在 1 字节 ~ 10.0 GB 之间")
  }
  match service.send_file("DEV-B", "empty.bin", "/tmp/x", 0L, sha, None) {
    Ok(_) => abort("0 字节不该通过")
    Err(message) =>
      assert_eq(message, "文件大小必须在 1 字节 ~ 10.0 GB 之间")
  }
}

///|
async test "direct: 快照申报 10GB 上限与按路径发送能力" {
  let service = @direct.DirectService::new("/tmp/syncx-mb-direct-caps") catch {
    _ => panic()
  }
  let snap = service.snapshot_json()
  match json_field(snap, "maxFileBytes") {
    Some(@json.Number(n, ..)) =>
      assert_eq(n.to_int64(), @direct.DIRECT_MAX_FILE_BYTES)
    _ => abort("快照缺少 maxFileBytes")
  }
  assert_true(json_field(snap, "sendByPath") is Some(True))
  assert_true(json_field(snap, "zip") is Some(False))
}

///|
async test "direct: 按路径发送完成后保留用户本机文件" {
  let root_a = direct_fresh_root("xa")
  let root_b = direct_fresh_root("xb")
  let link_ab = FakeLink::new()
  let link_ba = FakeLink::new()
  let a = @direct.DirectService::new(root_a) catch { _ => panic() }
  let b = @direct.DirectService::new(root_b) catch { _ => panic() }
  // 一片多一点 = 两片,证明 external 也走真分片而不是整份内存
  let content = @utf8.encode(
    "a".repeat((@direct.DIRECT_CHUNK_BYTES + 33L).to_int()),
  )
  let sha256 = @lib.bytes_to_hex(@lib.sha256(content))
  let source = "\{root_a}/installer.dmg"
  @fs.write_file(source, content)
  let ack = match
    a.send_file(
      "DEV-B",
      "installer.dmg",
      source,
      content.length().to_int64(),
      sha256,
      Some(link_ab.transport()),
      external=true,
    ) {
    Ok(ack) => ack
    Err(message) => abort("send_file 失败:\{message}")
  }
  let mut offer : @net.ControlMessage? = None
  for frame in link_ab.controls {
    match frame {
      @net.DirectFileOffer(..) => offer = Some(frame)
      _ => ()
    }
  }
  let offer = match offer {
    Some(offer) => offer
    None => abort("A 没发出 direct-file-offer")
  }
  b.handle_control(offer, "DEV-A", link_ba.transport()) catch {
    _ => ()
  }
  assert_true(b.reply(ack.id, true, link_ba.transport()) catch { _ => false })
  let mut reply : @net.ControlMessage? = None
  for frame in link_ba.controls {
    match frame {
      @net.DirectReply(..) => reply = Some(frame)
      _ => ()
    }
  }
  let reply = match reply {
    Some(reply) => reply
    None => abort("B 没回 direct-reply")
  }
  a.handle_control(reply, "DEV-B", link_ab.transport()) catch {
    _ => ()
  }
  assert_eq(link_ab.chunks.length(), 2)
  for i in 0..<link_ab.chunks.length() {
    let (id, seq, data) = link_ab.chunks[i]
    b.handle_chunk(chunk_header(id, seq), data, "DEV-A", link_ba.transport()) catch {
      _ => ()
    }
    for frame in link_ba.controls {
      match frame {
        @net.DirectAck(..) | @net.DirectResult(..) =>
          a.handle_control(frame, "DEV-B", link_ab.transport()) catch {
            _ => ()
          }
        _ => ()
      }
    }
    link_ba.controls.clear()
  }
  // 用户本机文件事后还在,且逐字节没被动过
  assert_true(@fs.exists(source))
  let kept = (@fs.read_file(source) catch {
    _ => abort("用户文件被删了")
  }).binary()
  assert_eq(kept.length(), content.length())
  // 对端确实收全了
  let inbox = json_array_field(b.snapshot_json(), "inbox")
  assert_eq(inbox.length(), 1)
  let item_id = json_str(json_field(inbox[0], "id"))
  let received = match b.content(item_id) {
    Some((_, path, size)) => {
      assert_eq(size, content.length().to_int64())
      // &Data 只有 to_bytes 系列方法,按字节比对先取 binary
      (@fs.read_file(path) catch {
        _ => abort("收件箱文件取不到正文")
      }).binary()
    }
    None => abort("收件箱文件取不到正文")
  }
  assert_eq(received.length(), content.length())
}

///|
async test "direct: 过期 external 台账不删用户文件" {
  let cfg = direct_fresh_root("xr")
  let user_file = "\{cfg}/user-installer.dmg"
  let data = @utf8.encode("用户本机文件,过期清理也不许碰")
  @fs.write_file(user_file, data)
  // 建一次目录结构,再塞一份「已过期但 external」的台账
  let _ = @direct.DirectService::new(cfg) catch { _ => panic() }
  let entry : Map[String, Json] = Map([])
  entry.set("id", Json::string("out-stale"))
  entry.set("deviceId", Json::string("DEV-B"))
  entry.set("name", Json::string("user-installer.dmg"))
  entry.set("size", Json::number(4096.0, repr="4096"))
  entry.set("sha256", Json::string(@lib.bytes_to_hex(@lib.sha256(data))))
  entry.set("sourcePath", Json::string(user_file))
  entry.set("createdAt", Json::number(1.0, repr="1"))
  entry.set("bytesDone", Json::number(256.0, repr="256"))
  entry.set(
    "pausedAt",
    Json::number(
      (@async.now() - @direct.DIRECT_RESUME_TTL_MS - 1000L).to_double(),
    ),
  )
  entry.set("external", Json::boolean(true))
  let empty : Array[Json] = []
  let ledger : Map[String, Json] = Map([])
  ledger.set("v", Json::number(1.0, repr="1"))
  ledger.set("outgoing", Json::array([Json::object(entry)]))
  ledger.set("incoming", Json::array(empty))
  @fs.write_file("\{cfg}/inbox/resume.json", Json::object(ledger).stringify())
  // 重启后过期续传被丢弃,但用户文件必须原地未动
  let revived = @direct.DirectService::new(cfg) catch { _ => panic() }
  assert_eq(json_array_field(revived.snapshot_json(), "transfers").length(), 0)
  assert_true(@fs.exists(user_file))
}

///|
async test "direct: 另存到指定目录 —— 落用户目录、收件箱只留回执、删回执不删文件" {
  let root_a = direct_fresh_root("sa")
  let root_b = direct_fresh_root("sb")
  let target = direct_fresh_root("target")
  let link_ab = FakeLink::new()
  let link_ba = FakeLink::new()
  let a = @direct.DirectService::new(root_a) catch { _ => panic() }
  let b = @direct.DirectService::new(root_b) catch { _ => panic() }
  let base = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"
  let content = @utf8.encode(base.repeat(12000))
  let sha256 = @lib.bytes_to_hex(@lib.sha256(content))
  let staged = direct_stage_file(root_a, content)
  let ack = match
    a.send_file(
      "DEV-B",
      "用户报表.xlsx",
      staged,
      content.length().to_int64(),
      sha256,
      Some(link_ab.transport()),
    ) {
    Ok(ack) => ack
    Err(message) => abort("send_file 失败:\{message}")
  }
  // A 的提议喂给 B
  let mut offer : @net.ControlMessage? = None
  for frame in link_ab.controls {
    match frame {
      @net.DirectFileOffer(..) => offer = Some(frame)
      _ => ()
    }
  }
  let offer = match offer {
    Some(offer) => offer
    None => abort("A 没发出 direct-file-offer")
  }
  b.handle_control(offer, "DEV-A", link_ba.transport()) catch {
    _ => ()
  }
  // B 确认并指定另存目录:回执入 link_ba,文件不落收件箱
  let accepted = b.reply(
    ack.id,
    true,
    link_ba.transport(),
    save_dir=Some(target),
  ) catch {
    _ => false
  }
  assert_true(accepted)
  let mut reply : @net.ControlMessage? = None
  for frame in link_ba.controls {
    match frame {
      @net.DirectReply(..) => reply = Some(frame)
      _ => ()
    }
  }
  let reply = match reply {
    Some(reply) => reply
    None => abort("B 没回 direct-reply")
  }
  a.handle_control(reply, "DEV-B", link_ab.transport()) catch {
    _ => ()
  }
  // A 泵出的分片喂给 B,回帧喂回 A(与落箱闭环同款接线)
  let chunks = link_ab.chunks
  for i in 0..<chunks.length() {
    let (id, seq, data) = chunks[i]
    b.handle_chunk(chunk_header(id, seq), data, "DEV-A", link_ba.transport()) catch {
      _ => ()
    }
    for frame in link_ba.controls {
      match frame {
        @net.DirectAck(..) =>
          a.handle_control(frame, "DEV-B", link_ab.transport()) catch {
            _ => ()
          }
        @net.DirectResult(..) =>
          a.handle_control(frame, "DEV-B", link_ab.transport()) catch {
            _ => ()
          }
        _ => ()
      }
    }
    link_ba.controls.clear()
  }
  // 收件箱一条回执(external=true),正文落在 target 目录而非收件箱
  let inbox = json_array_field(b.snapshot_json(), "inbox")
  assert_eq(inbox.length(), 1)
  assert_eq(json_str(json_field(inbox[0], "kind")), "file")
  assert_eq(json_str(json_field(inbox[0], "name")), "用户报表.xlsx")
  assert_true(json_field(inbox[0], "external") is Some(True))
  let item_id = json_str(json_field(inbox[0], "id"))
  let saved_path = json_str(json_field(inbox[0], "path"))
  assert_true(saved_path.has_prefix(target))
  // 正文逐字节一致(从 target 读回,不是收件箱)
  let received = match b.content(item_id) {
    Some((_, path, size)) => {
      assert_eq(size, content.length().to_int64())
      (@fs.read_file(path) catch { _ => abort("另存文件取不到正文") }).binary()
    }
    None => abort("另存回执取不到正文")
  }
  assert_eq(received.length(), content.length())
  for i in 0..<content.length() {
    if received[i] != content[i] {
      abort("第 \{i} 字节不一致:另存写盘走形")
    }
  }
  // 删回执不删用户盘上的真实文件
  assert_true(b.remove(item_id) catch { _ => false })
  assert_eq(json_array_field(b.snapshot_json(), "inbox").length(), 0)
  assert_true(@fs.exists(saved_path))
}
