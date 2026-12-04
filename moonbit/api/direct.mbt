///|
using @mocket {trait Responder}

/// 设备间直发的 HTTP 面(ADR-0028):本机浏览器 → 本机 daemon → 已握手 P2P
/// 会话。语义与 Node `src/api/routes/direct.ts` 逐条对齐;差异(刻意):
///  - 打包投送分两步:每个文件先 `POST /api/direct/file?zip=<batch>` 落进
///    `<inbox>/.tmp/zip-<batch>/` 暂存,再由 `POST /api/direct/zip` 打成一个
///    store 包、按普通文件一次性投送(与 Node/Rust 同一套批次协议);
///  - 上传与下载都走流式(单文件上限 10GB,见 direct 包):
///    · `POST /api/direct/file` 由 `stream_direct_upload` 在 ws.mbt 的通用缓冲
///      之前接管 —— mocket 的请求体是整读进内存的,10GB 走那条路会直接 OOM;
///    · 收件箱正文用 `StreamFileBody` 按 1MB 分块写回,整份不进内存。
///    指纹仍是 daemon 边收边算(Node 同口径:LAN HTTP 下前端没有 crypto.subtle,
///    指纹本来就归 daemon 管)。
///  - 「按本机路径发送」(`POST /api/direct/send-path`)与「另存到指定目录」
///    (`saveTo`)都需要提权 cookie `syncx_su`:读任意文件再外发、往用户目录
///    写文件与删除同一条门。send-path 只做流式哈希 + 二次 stat 核对
///    (Node hashSendFile 同口径),绝不删用户的文件。

///|
/// 一次发送最多选 20 台:避免浏览器误点「全选」时把 daemon 打满。
const DIRECT_MAX_TARGETS : Int32 = 20

///|
/// 查询串里的重复键要全部收集(mocket 的 query() 会折叠重名,多设备投送
/// 靠重复的 deviceIds 参数,必须自己解析原始查询串)。
fn direct_query_values(query : String, key : String) -> Array[String] {
  let out : Array[String] = []
  for part in query.split("&") {
    let text = part.to_owned()
    let (k, v) = match text.find("=") {
      Some(idx) => (text[:idx].to_owned(), text[idx + 1:].to_owned())
      None => (text, "")
    }
    // 与 Node URLSearchParams 同口径:键值都做 URL 解码(文件名走查询串
    // 时是百分号编码)。键也解码,防误匹配。
    if v != "" && @mocket.url_decode(@utf8.encode(k)[:]) == key {
      out.push(@mocket.url_decode(@utf8.encode(v)[:]))
    }
  }
  out
}

///|
/// 目标设备去重:去空、按首现顺序保留。
fn dedup_targets(values : Array[String]) -> Array[String] {
  let ids : Array[String] = []
  let seen : Map[String, Bool] = Map([])
  for value in values {
    let id = value.trim().to_owned()
    if id == "" || seen.contains(id) {
      continue
    }
    seen.set(id, true)
    ids.push(id)
  }
  ids
}

///|
/// 兼容旧的单设备 deviceId 与新的多设备 deviceIds,去重并保持传入顺序。
fn parse_direct_targets(
  single : Array[String],
  many : Array[String],
) -> Array[String] {
  let all : Array[String] = []
  for value in single {
    all.push(value)
  }
  for value in many {
    all.push(value)
  }
  dedup_targets(all)
}

///|
/// 逐台投送:某台离线/旧版本不影响其它设备,失败原因随结果返回给 UI。
async fn dispatch_direct(
  ids : Array[String],
  transport_of : (String) -> @direct.DirectTransport?,
  send : async (String, @direct.DirectTransport?) -> Result[
    @direct.DirectSendAck,
    String,
  ],
) -> Array[Json] {
  let results : Array[Json] = []
  for device_id in ids {
    let row : Map[String, Json] = Map([])
    row.set("deviceId", Json::string(device_id))
    let outcome : Result[@direct.DirectSendAck, String] = send(
      device_id,
      transport_of(device_id),
    ) catch {
      e => Err("\{e}")
    }
    match outcome {
      Ok(ack) => {
        row.set("id", Json::string(ack.id))
        if ack.queued {
          row.set("queued", Json::boolean(true))
        }
      }
      Err(message) => row.set("error", Json::string(message))
    }
    results.push(Json::object(row))
  }
  results
}

///|
/// 批量投送的响应体:保留单设备响应里的 id,老前端拿到它就能继续工作。
fn send_batch_json(
  ids : Array[String],
  results : Array[Json],
) -> Map[String, Json] {
  let map : Map[String, Json] = Map([])
  for row in results {
    match row {
      Object(fields) =>
        match fields.get("id") {
          Some(id) => {
            map.set("id", id)
            break
          }
          None => ()
        }
      _ => ()
    }
  }
  let id_arr : Array[Json] = []
  for id in ids {
    id_arr.push(Json::string(id))
  }
  map.set("ids", Json::array(id_arr))
  map.set("results", Json::array(results))
  map
}

///|
/// 保留单设备响应里的 id,老前端拿到它就能继续工作。
/// `cookie` 给出时随成功响应下发一次 `Set-Cookie`(提权滑动续期,
/// 与 Node `reissueElevation` 同位置:只有真正处理过的请求才续期)。
fn send_direct_batch(
  ids : Array[String],
  results : Array[Json],
  cookie~ : String? = None,
) -> &Responder {
  let response = @mocket.HttpResponse(@mocket.OK).json(
    Json::object(send_batch_json(ids, results)),
  )
  match cookie {
    Some(value) =>
      response.headers.set(
        "Set-Cookie",
        cookie_header(ELEVATE_COOKIE, value, ELEVATE_TTL_MS / 1000L),
      )
    None => ()
  }
  response
}

///|
/// 路由注册用的小包装:mocket 的 handler 签名要求直接返回响应体,而
/// 分发器语义上可能「未命中」(理论不可达 —— 注册的模式已锁定前缀)。
async fn dispatch_direct_routes(
  options : ApiOptions,
  event : @mocket.MocketEvent,
) -> &Responder {
  let outcome = try_direct_routes(options, event) catch {
    _ =>
      Some(
        json_error(
          event,
          @mocket.InternalServerError,
          "直发请求处理失败",
        ),
      )
  }
  match outcome {
    Some(response) => response
    None => json_error(event, @mocket.NotFound, "not found")
  }
}

///|
/// 装配层注入的「现取直发通道」闭包(未注入 = 所有设备都按离线处理,
/// 文本/文件自动进离线队列,send-path 直接被「需要对方在线」拒掉)。
fn direct_transport_of(
  options : ApiOptions,
) -> (String) -> @direct.DirectTransport? {
  device_id => {
    match options.direct_transport {
      Some(f) => f(device_id)
      None => None
    }
  }
}

///|
/// 直发域分发器:各 /api/direct 路由都指向它,由它按 url 再细分。
/// 未命中返回 None 交还主分发(理论不可达 —— 路由模式已经锁定了前缀)。
pub async fn try_direct_routes(
  options : ApiOptions,
  event : @mocket.MocketEvent,
) -> &Responder? {
  let path = event.req.url
  if !path.has_prefix("/api/direct") {
    return None
  }
  let direct = match options.direct {
    Some(direct) => direct
    None =>
      return Some(
        json_error(
          event,
          @mocket.ServiceUnavailable,
          "当前后端不支持设备间直发",
        ),
      )
  }
  let transport_of = direct_transport_of(options)
  // GET /api/direct/inbox : 元数据快照(正文不进状态,按需另取)
  if path == "/api/direct/inbox" {
    return Some(@mocket.HttpResponse(@mocket.OK).json(direct.snapshot_json()))
  }
  // GET /api/direct/inbox/:id/content : 文本/文件正文(下载用)
  let inbox_prefix = "/api/direct/inbox/"
  if path.has_prefix(inbox_prefix) && path.has_suffix("/content") {
    let middle = path[inbox_prefix.length():path.length() - "/content".length()].to_owned()
    if middle == "" || middle.contains("/") || middle.contains("?") {
      return Some(
        json_error(event, @mocket.NotFound, "收件箱条目不存在"),
      )
    }
    match direct.content(middle) {
      Some((item, file_path, size)) => {
        let response = @mocket.HttpResponse(@mocket.OK)
        match item {
          TextItem(_) =>
            response.headers.set("Content-Type", "text/plain; charset=utf-8")
          FileItem(f) => {
            response.headers.set("Content-Type", "application/octet-stream")
            response.headers.set(
              "Content-Disposition",
              "attachment; filename*=UTF-8''\{encode_attachment_name(f.name)}",
            )
          }
        }
        // 整份正文不进内存:10GB 的单文件按 1MB 分块写,Content-Length 让浏览器
        // 能显示进度(moonbitlang/async 的 Sender 会按它校验实际写出字节数)。
        response.headers.set("Content-Length", size.to_string())
        response.headers.set("Cache-Control", "no-store")
        return Some(response.body(StreamFileBody::{ path: file_path, size, }))
      }
      None =>
        return Some(
          json_error(event, @mocket.NotFound, "收件箱条目不存在"),
        )
    }
  }
  // DELETE /api/direct/inbox/:id
  if path.has_prefix(inbox_prefix) {
    let id = path[inbox_prefix.length():].to_owned()
    if id != "" && !id.contains("/") && !id.contains("?") {
      let ok = direct.remove(id)
      if ok {
        let response = @mocket.HttpResponse(@mocket.OK).json(ok_true())
        return Some(response)
      }
      return Some(
        json_error(event, @mocket.NotFound, "收件箱条目不存在"),
      )
    }
    return Some(json_error(event, @mocket.NotFound, "收件箱条目不存在"))
  }
  // POST /api/direct/reply : 接收方确认/拒绝待确认文件(id 单条 / batchId 整组)
  if path == "/api/direct/reply" {
    return Some(handle_direct_reply(options, event, direct, transport_of))
  }
  // POST /api/direct/cancel : 取消一条仍在排队的投送(设备离线时才有)
  if path == "/api/direct/cancel" {
    return Some(handle_direct_cancel(event, direct))
  }
  // POST /api/direct/text : 发送一段文本(支持 deviceIds 多设备)
  if path == "/api/direct/text" {
    return Some(handle_direct_text(event, direct, transport_of))
  }
  // POST /api/direct/send-path : 按 daemon 本机路径直接投送(跳过浏览器上传)
  if path == "/api/direct/send-path" {
    return Some(handle_direct_send_path(options, event, direct, transport_of))
  }
  // POST /api/direct/file 不在这里:ws.mbt 在整读请求体之前把它分流给
  // stream_direct_upload(10GB 不能进 mocket 的缓冲)。
  // POST /api/direct/zip : 打包投送(把暂存的一批文件打成一个 store 包再发)
  if path == "/api/direct/zip" {
    return Some(handle_direct_zip(event, direct, transport_of))
  }
  None
}

///|
/// 解析 JSON 体并取对象(两条 POST 校验路由共用)。
async fn direct_json_object(event : @mocket.MocketEvent) -> Map[String, Json]? {
  let body = match parse_json_body(event) {
    Some(body) => body
    None => return None
  }
  match body {
    Object(obj) => Some(obj)
    _ => None
  }
}

///|
/// POST /api/direct/reply。
async fn handle_direct_reply(
  options : ApiOptions,
  event : @mocket.MocketEvent,
  direct : @direct.DirectService,
  transport_of : (String) -> @direct.DirectTransport?,
) -> &Responder {
  let parsed = direct_json_object(event) catch { _ => None }
  let obj = match parsed {
    Some(obj) => obj
    None => return json_error(event, @mocket.BadRequest, "invalid json body")
  }
  let accept = match obj.get("accept") {
    Some(True) => true
    Some(False) => false
    _ =>
      return json_error(
        event,
        @mocket.BadRequest,
        "需要 id 或 batchId（二者取其一）以及 accept",
      )
  }
  let id = match obj.get("id") {
    Some(String(raw)) => raw.trim().to_owned()
    _ => ""
  }
  let batch_id = match obj.get("batchId") {
    Some(String(raw)) => raw.trim().to_owned()
    _ => ""
  }
  // 二者取其一:id 是单条,batchId 是整组。同时给会让「到底处理了几条」变得含混。
  if (id == "" && batch_id == "") || (id != "" && batch_id != "") {
    return json_error(
      event,
      @mocket.BadRequest,
      "需要 id 或 batchId（二者取其一）以及 accept",
    )
  }
  // 「另存到指定目录」:普通「接收」落 daemon 收件箱,不需要提权;另存会写
  // 用户目录,与删除/终端同一条门。顺序与 Node 一致:先看 accept,再过提权,
  // 再校验类型,最后才解析并校验目录(校验通过才续期)。
  let mut save_dir : String? = None
  match obj.get("saveTo") {
    Some(_) => {
      if !accept {
        return json_error(
          event,
          @mocket.BadRequest,
          "只有接收文件时才能指定保存目录",
        )
      }
      let cookie = match event.req.get_cookie(ELEVATE_COOKIE) {
        Some(cookie) => cookie.value
        None => ""
      }
      let elevated = elevate_ok(
        cookie,
        options.control_token,
        options.auth_file,
      )
      if !elevated {
        return json_error(
          event,
          @mocket.Forbidden,
          "另存到指定目录需要验证:请用控制令牌或密码完成验证",
        )
      }
      let raw = match obj.get("saveTo") {
        Some(String(raw)) => raw
        _ =>
          return json_error(
            event,
            @mocket.BadRequest,
            "保存目录格式不正确",
          )
      }
      let resolved = resolve_direct_save_dir(raw, options.config_file)
      save_dir = match resolved {
        Ok(dir) => Some(dir)
        Err(message) => return json_error(event, @mocket.BadRequest, message)
      }
      // 校验通过才续期:失败的请求不该靠错误输入延长提权窗口。
      let renewed = elevation_cookie_value(
        options.control_token,
        options.auth_file,
      )
      event.res.headers.set(
        "Set-Cookie",
        cookie_header(ELEVATE_COOKIE, renewed, ELEVATE_TTL_MS / 1000L),
      )
    }
    None => ()
  }
  // 接收动作的回执通道按「这条提议的来源设备」寻址。body 里的 from 优先
  // (快照里给过前端);拿不到就按单条/批次台账里的来源(与 replyBatch 同口径)。
  let from = match obj.get("from") {
    Some(String(raw)) => raw.trim().to_owned()
    _ => ""
  }
  let from = if from != "" {
    from
  } else {
    match pending_from_of(direct, id, batch_id) {
      Some(from) => from
      None =>
        return json_error(
          event,
          @mocket.NotFound,
          "待确认项不存在或已处理",
        )
    }
  }
  let tx = match transport_of(from) {
    Some(tx) => tx
    None =>
      return json_error(
        event,
        @mocket.ServiceUnavailable,
        "该设备的会话已断开,无法回执",
      )
  }
  let reason = match obj.get("reason") {
    Some(String(raw)) => Some(raw)
    _ => None
  }
  if batch_id != "" {
    let count = direct.reply_batch(batch_id, accept, tx, reason~, save_dir~)
    if count > 0 {
      let map : Map[String, Json] = Map([])
      map.set("ok", Json::boolean(true))
      map.set("count", Json::number(count.to_double()))
      return @mocket.HttpResponse(@mocket.OK).json(Json::object(map))
    }
    return json_error(
      event,
      @mocket.NotFound,
      "该组待确认文件不存在或已处理",
    )
  }
  let ok = direct.reply(id, accept, tx, reason~, save_dir~)
  if ok {
    let map : Map[String, Json] = Map([])
    map.set("ok", Json::boolean(true))
    map.set("count", Json::number(1.0))
    return @mocket.HttpResponse(@mocket.OK).json(Json::object(map))
  }
  json_error(event, @mocket.NotFound, "待确认项不存在或已处理")
}

///|
/// 待确认项的来源设备:单条按 id 查,成组按 batchId 查(快照里的 from 就是它)。
fn pending_from_of(
  direct : @direct.DirectService,
  id : String,
  batch_id : String,
) -> String? {
  direct.pending_from(id, batch_id)
}

///|
/// POST /api/direct/cancel。
async fn handle_direct_cancel(
  event : @mocket.MocketEvent,
  direct : @direct.DirectService,
) -> &Responder {
  let parsed = direct_json_object(event) catch { _ => None }
  let obj = match parsed {
    Some(obj) => obj
    None => return json_error(event, @mocket.BadRequest, "invalid json body")
  }
  let id = match obj.get("id") {
    Some(String(raw)) => raw
    _ => return json_error(event, @mocket.BadRequest, "缺少投送 id")
  }
  let ok = direct.cancel_queued(id)
  if ok {
    return @mocket.HttpResponse(@mocket.OK).json(ok_true())
  }
  json_error(
    event,
    @mocket.NotFound,
    "该投送不在排队中(可能已发出或已结束)",
  )
}

///|
/// POST /api/direct/text。
async fn handle_direct_text(
  event : @mocket.MocketEvent,
  direct : @direct.DirectService,
  transport_of : (String) -> @direct.DirectTransport?,
) -> &Responder {
  let parsed = direct_json_object(event) catch { _ => None }
  let obj = match parsed {
    Some(obj) => obj
    None => return json_error(event, @mocket.BadRequest, "invalid json body")
  }
  let query = event.req.query
  let text = match obj.get("text") {
    Some(String(raw)) => raw
    _ => ""
  }
  // 正文走 JSON 体,deviceId/deviceIds 兼容两种位置(body 与查询串) ——
  // 前端 useDirect 发的是 body;查询串解析留给 curl 调试。合并后去重保序。
  let body_single : Array[String] = []
  match obj.get("deviceId") {
    Some(String(raw)) =>
      if raw.trim() != "" {
        body_single.push(raw.trim().to_owned())
      }
    _ => ()
  }
  let body_many : Array[String] = []
  match obj.get("deviceIds") {
    Some(Array(values)) =>
      for value in values {
        match value {
          String(raw) =>
            if raw.trim() != "" {
              body_many.push(raw.trim().to_owned())
            }
          _ => ()
        }
      }
    _ => ()
  }
  let combined : Array[String] = []
  for value in direct_query_values(query, "deviceId") {
    combined.push(value)
  }
  for value in body_single {
    combined.push(value)
  }
  for value in direct_query_values(query, "deviceIds") {
    combined.push(value)
  }
  for value in body_many {
    combined.push(value)
  }
  let ids = dedup_targets(combined)
  if text == "" || ids.length() == 0 || ids.length() > DIRECT_MAX_TARGETS {
    return json_error(
      event,
      @mocket.BadRequest,
      "需要 1 ~ 20 台目标设备和文本内容",
    )
  }
  let results = dispatch_direct(ids, transport_of, (device_id, tx) => {
    match direct.send_text(device_id, text, tx) {
      Ok(ack) => Ok(ack)
      Err(message) => Err(message)
    }
  })
  send_direct_batch(ids, results)
}

///|
/// 附件名编码:RFC 5987 的 filename*。按 UTF-8 字节流做百分号转义 ——
/// 非安全字符(含中文/emoji 的每个字节)逐字节转义,ASCII 安全字符原样。
/// 安全集 = Node `encodeURIComponent` 再补一轮 `['()]` 转义,即
/// `A-Za-z0-9-_.~!*`;`'()` 必须转义,否则引号会提前闭合 quoted-string。
fn encode_attachment_name(name : String) -> String {
  let sb = StringBuilder()
  for byte in @utf8.encode(name) {
    let code = byte.to_int()
    let unreserved = (code >= 'a' && code <= 'z') ||
      (code >= 'A' && code <= 'Z') ||
      (code >= '0' && code <= '9') ||
      code == '.' ||
      code == '-' ||
      code == '_' ||
      code == '~' ||
      code == '!' ||
      code == '*'
    if unreserved {
      // code 已确认是 ASCII 安全字符,to_char 必成功;失败兜底 '_'
      match code.to_char() {
        Some(ch) => sb.write_char(ch)
        None => sb.write_char('_')
      }
    } else {
      sb.write_string(percent_byte(code))
    }
  }
  sb.to_string()
}

///|
fn percent_byte(value : Int32) -> String {
  let digits = "0123456789ABCDEF"
  let hi = match digits.get_char((value >> 4) & 0xF) {
    Some(ch) => ch
    None => 'F'
  }
  let lo = match digits.get_char(value & 0xF) {
    Some(ch) => ch
    None => 'F'
  }
  "%\{hi}\{lo}"
}

// ---- 按本机路径发送(POST /api/direct/send-path)----------------------------

///|
/// 路径是否绝对:POSIX 看开头 `/`;Windows 看盘符 `X:/`、`X:\` 与 UNC
/// `\\server\share`。Node 用按平台判定的 `path.isAbsolute`,这里两种都认 ——
/// 多认的形态在 POSIX 上会被后面的 realpath 直接判成「不存在」,不会放行坏路径。
fn is_absolute_path(path : String) -> Bool {
  if path.has_prefix("/") || path.has_prefix("\\\\") {
    return true
  }
  let head : Array[Int32] = []
  for byte in @utf8.encode(path) {
    if head.length() >= 3 {
      break
    }
    head.push(byte.to_int())
  }
  if head.length() < 3 {
    return false
  }
  let upper = head[0] >= 65 && head[0] <= 90
  let lower = head[0] >= 97 && head[0] <= 122
  // ':' = 58,'/' = 47,'\' = 92
  (upper || lower) && head[1] == 58 && (head[2] == 47 || head[2] == 92)
}

///|
/// 取路径的最后一段(两种分隔符都认)。真实路径已由 realpath 归一,这里只
/// 负责给收件方一个像样的文件名(Node `path.basename` 同口径)。
fn basename_of(path : String) -> String {
  let mut base = ""
  for part in path.split("/") {
    if part != "" {
      base = part.to_owned()
    }
  }
  for part in base.split("\\") {
    if part != "" {
      base = part.to_owned()
    }
  }
  base
}

///|
/// `path` 是否就是 `root` 或落在它下面(Node `resolveSendFile` 的前缀判定同口径)。
fn path_within(path : String, root : String) -> Bool {
  if root == "" {
    return false
  }
  if path == root {
    return true
  }
  let slash = if root.has_suffix("/") { root } else { "\{root}/" }
  let backslash = if root.has_suffix("\\") { root } else { "\{root}\\" }
  path.has_prefix(slash) || path.has_prefix(backslash)
}

///|
/// 解析「按本机路径发送」的输入(对齐 Node `resolveSendFile`):只放行普通
/// 文件;真实路径落在 daemon 数据目录内一律拒绝 —— 配对密钥、队列台账都在
/// 那里,没有理由被当成待发文件传出去。返回 (真实路径, 文件名, 大小, mtime)。
async fn resolve_send_file(
  input : String,
  config_dir : String,
) -> Result[(String, String, Int64, (Int64, Int32)), String] {
  let raw = input.trim().to_owned()
  if raw == "" {
    return Err("需要文件路径")
  }
  if !is_absolute_path(raw) {
    return Err("请填写绝对路径（指 daemon 所在机器）")
  }
  // realpath 一次拿定真实路径:符号链接指到哪儿就发哪儿(Node 同口径)。
  let real = @fs.realpath(raw) catch {
    _ => return Err("文件不存在或不可读")
  }
  let kind = @fs.kind(real) catch {
    _ => return Err("文件不存在或不可读")
  }
  if kind != @fs.FileKind::Regular {
    return Err("只支持普通文件")
  }
  let size = @fs.file_size(real) catch {
    _ => return Err("文件不存在或不可读")
  }
  if size <= 0L {
    return Err("空文件没有内容可发")
  }
  if size > @direct.DIRECT_MAX_FILE_BYTES {
    return Err(
      "文件大小必须在 1 字节 ~ \{@direct.fmt_bytes(@direct.DIRECT_MAX_FILE_BYTES)} 之间",
    )
  }
  if config_dir != "" {
    // 数据目录自己也可能是个符号链接:能解析就按真实路径比,解析不了按原样比
    // (Node:realpathSync 失败则退 resolve)。
    let root = @fs.realpath(config_dir) catch { _ => config_dir }
    if path_within(real, root) {
      return Err("不能发送 daemon 数据目录里的文件")
    }
  }
  let mtime = @fs.mtime(real) catch { _ => (0L, 0) }
  Ok((real, basename_of(real), size, mtime))
}

///|
/// 流式算指纹:10GB 级别不允许把正文读进内存。读到一半变短 = 文件在读取
/// 过程中被截断,按「发生变化」处理(Node hashSendFile 同口径)。
async fn hash_file_stream(
  path : String,
  size : Int64,
) -> Result[String, String] {
  let file = @fs.open(path, mode=ReadOnly) catch {
    _ => return Err("文件不存在或不可读")
  }
  let hash = @core.Sha256::new()
  let piece = 1024 * 1024
  let mut read : Int64 = 0L
  let mut broken = false
  let mut more = true
  while more {
    let chunk : Bytes? = file.read_some(max_len=piece) catch {
      _ => {
        broken = true
        None
      }
    }
    match chunk {
      Some(data) =>
        if data.length() == 0 {
          more = false
        } else {
          hash.update(data, 0, data.length())
          read += data.length().to_int64()
        }
      None => more = false
    }
  }
  file.close()
  if broken {
    return Err("文件不存在或不可读")
  }
  if read != size {
    return Err("文件在读取过程中发生变化，请重试")
  }
  Ok(hash.hex())
}

///|
/// POST /api/direct/send-path:body `{path, deviceId?, deviceIds?, batch?}`。
/// 能读任意文件再外发 = 显式的数据外泄通道:和另存目录/终端同一条提权门。
async fn handle_direct_send_path(
  options : ApiOptions,
  event : @mocket.MocketEvent,
  direct : @direct.DirectService,
  transport_of : (String) -> @direct.DirectTransport?,
) -> &Responder {
  // 顺序与 Node/Rust 一致:先解析体(坏 JSON 是 400),再过提权门(403)。
  let parsed = direct_json_object(event) catch { _ => None }
  let obj = match parsed {
    Some(obj) => obj
    None => return json_error(event, @mocket.BadRequest, "invalid json body")
  }
  let cookie = match event.req.get_cookie(ELEVATE_COOKIE) {
    Some(cookie) => cookie.value
    None => ""
  }
  if !elevate_ok(cookie, options.control_token, options.auth_file) {
    return json_error(
      event,
      @mocket.Forbidden,
      "按本机路径发送需要验证:请用控制令牌或密码完成验证",
    )
  }
  // 目标设备:body 里的 deviceId / deviceIds 两种形态都认(Node parseTargets 同口径)。
  let raw_targets : Array[String] = []
  match obj.get("deviceId") {
    Some(String(raw)) =>
      if raw.trim() != "" {
        raw_targets.push(raw.trim().to_owned())
      }
    _ => ()
  }
  match obj.get("deviceIds") {
    Some(Array(values)) =>
      for value in values {
        match value {
          String(raw) =>
            if raw.trim() != "" {
              raw_targets.push(raw.trim().to_owned())
            }
          _ => ()
        }
      }
    _ => ()
  }
  let ids = dedup_targets(raw_targets)
  if ids.length() == 0 || ids.length() > DIRECT_MAX_TARGETS {
    return json_error(
      event,
      @mocket.BadRequest,
      "需要 1 ~ 20 台目标设备",
    )
  }
  let batch = match obj.get("batch") {
    Some(String(raw)) => raw.trim().to_owned()
    _ => ""
  }
  if batch != "" && !@direct.is_safe_id(batch) {
    return json_error(event, @mocket.BadRequest, "批次号格式不正确")
  }
  let input = match obj.get("path") {
    Some(String(raw)) => raw
    _ => ""
  }
  let found = resolve_send_file(input, config_dir_of(options.config_file))
  let (real, name, size, mtime) = match found {
    Ok(entry) => entry
    Err(message) => return json_error(event, @mocket.BadRequest, message)
  }
  let hashed = hash_file_stream(real, size)
  let sha256 = match hashed {
    Ok(digest) => digest
    Err(message) => return json_error(event, @mocket.BadRequest, message)
  }
  // 哈希期间被改写 / 截断 / 删掉:指纹已经对不上内容,别把坏账发给对方。
  let (seen_secs, seen_nanos) = mtime
  let (after_secs, after_nanos) = @fs.mtime(real) catch { _ => (0L, 0) }
  let after_size = @fs.file_size(real) catch { _ => -1L }
  if after_secs != seen_secs || after_nanos != seen_nanos || after_size != size {
    return json_error(
      event,
      @mocket.Conflict,
      "文件在读取过程中发生变化，请重试",
    )
  }
  // external = 文件仍归用户:direct 服务只读不删;离线目标按「需要对方在线」拒掉。
  let batch_opt = if batch != "" { Some(batch) } else { None }
  let results = dispatch_direct(ids, transport_of, (device_id, tx) => {
    match
      direct.send_file(
        device_id,
        name,
        real,
        size,
        sha256,
        tx,
        batch_id=batch_opt,
        external=true,
      ) {
      Ok(ack) => Ok(ack)
      Err(message) => Err(message)
    }
  })
  // 续期放在投送之后(Node `reissueElevation` 同位置):校验没过或参数不合法
  // 的请求不该靠错误输入延长提权窗口。
  let renewed = elevation_cookie_value(options.control_token, options.auth_file)
  send_direct_batch(ids, results, cookie=Some(renewed))
}

// ---- 流式上传(POST /api/direct/file)---------------------------------------

///|
/// 状态码的 reason phrase。自管监听直接写响应,不像 mocket 那样有常量可用。
fn status_reason(code : Int32) -> String {
  match code {
    200 => "OK"
    400 => "Bad Request"
    401 => "Unauthorized"
    403 => "Forbidden"
    404 => "Not Found"
    409 => "Conflict"
    500 => "Internal Server Error"
    503 => "Service Unavailable"
    507 => "Insufficient Storage"
    _ => "Error"
  }
}

///|
/// 直接往连接写一条 JSON 响应(流式上传分支绕开 mocket,没有 HttpResponse 可借)。
/// POST /api/direct/zip:body `{batch, deviceId?, deviceIds?, name?}`。
/// 把一批暂存文件打成一个 store 包,按普通文件一次性投送(ADR-0028 第 16
/// 条)。流程与 Node 对齐:读清单 → 总量校验 → 打包 → 清暂存 → 逐台投送;
/// 暂存目录在打包成功后就没了用处,无论投送成败都清(源文件进了包)。
async fn handle_direct_zip(
  event : @mocket.MocketEvent,
  direct : @direct.DirectService,
  transport_of : (String) -> @direct.DirectTransport?,
) -> &Responder {
  let parsed = direct_json_object(event) catch { _ => None }
  let obj = match parsed {
    Some(obj) => obj
    None => return json_error(event, @mocket.BadRequest, "invalid json body")
  }
  let batch = match obj.get("batch") {
    Some(String(raw)) => raw.trim().to_owned()
    _ => ""
  }
  // 目标设备:body 里的 deviceId / deviceIds 两种形态都认(Node 同口径)。
  let raw_targets : Array[String] = []
  match obj.get("deviceId") {
    Some(String(raw)) =>
      if raw.trim() != "" {
        raw_targets.push(raw.trim().to_owned())
      }
    _ => ()
  }
  match obj.get("deviceIds") {
    Some(Array(values)) =>
      for value in values {
        match value {
          String(raw) =>
            if raw.trim() != "" {
              raw_targets.push(raw.trim().to_owned())
            }
          _ => ()
        }
      }
    _ => ()
  }
  let ids = dedup_targets(raw_targets)
  if !@direct.is_safe_id(batch) ||
    ids.length() == 0 ||
    ids.length() > DIRECT_MAX_TARGETS {
    return json_error(
      event,
      @mocket.BadRequest,
      "需要批次号与 1 ~ 20 台目标设备",
    )
  }
  let entries = @direct.zip_stage_entries(direct.tmp_dir(), batch)
  if entries.length() == 0 {
    return json_error(
      event,
      @mocket.NotFound,
      "这批文件还没有暂存内容（可能已发送或暂存已过期）",
    )
  }
  let mut total : Int64 = 0L
  for entry in entries {
    total += entry.size
  }
  if total > @direct.ZIP_MAX_BYTES {
    return json_error(
      event,
      @mocket.BadRequest,
      "打包后约 \{@direct.fmt_bytes(total)},超过单文件上限 \{@direct.fmt_bytes(@direct.ZIP_MAX_BYTES)}",
    )
  }
  // 包名:用户在发送弹窗里填的名字(可空 → 按本机时间给默认名)。
  let archive_name = match obj.get("name") {
    Some(String(raw)) => @direct.zip_archive_name(Some(raw))
    _ => @direct.zip_archive_name(None)
  }
  let archive = match direct.new_staging_path() {
    Some(path) => path
    None =>
      return json_error(event, @mocket.InternalServerError, "无法生成本地暂存路径")
  }
  let zip_entries : Array[@direct.ZipEntry] = []
  for entry in entries {
    zip_entries.push({
      name: entry.name,
      path: @direct.zip_stage_file_path(direct.tmp_dir(), batch, entry.file),
      size: entry.size,
    })
  }
  let built = match @direct.write_zip(archive, zip_entries) {
    Ok(result) => result
    Err(message) => {
      // 半截包没有接管者:自己清掉,错误原样回给前端。
      @fs.remove(archive) catch {
        _ => ()
      }
      return json_error(event, @mocket.BadRequest, message)
    }
  }
  // 暂存目录已经没用了:源文件进了包,包由 direct 服务接管。
  @direct.zip_stage_drop(direct.tmp_dir(), batch)
  // 打包批次沿用原 batchId:接收端把整包合成一张卡,回执逐条下发。
  let results = dispatch_direct(ids, transport_of, (device_id, tx) => {
    match
      direct.send_file(
        device_id,
        archive_name,
        archive,
        built.size,
        built.sha256,
        tx,
        batch_id=Some(batch),
      ) {
      Ok(ack) => Ok(ack)
      Err(message) => Err(message)
    }
  })
  // 一笔都没发出去时没有服务接管包文件,这里自己清理。
  let mut started = false
  for row in results {
    match row {
      Object(fields) => if fields.get("id") is Some(_) { started = true }
      _ => ()
    }
  }
  if !started {
    @fs.remove(archive) catch {
      _ => ()
    }
  }
  send_direct_batch(ids, results)
}

async fn respond_json(
  conn : @http.ServerConnection,
  code : Int32,
  error : String,
) -> Unit {
  let map : Map[String, Json] = Map([])
  map.set("error", Json::string(error))
  respond_json_body(conn, code, Json::object(map).stringify())
}

///|
async fn respond_json_body(
  conn : @http.ServerConnection,
  code : Int32,
  body : String,
) -> Unit {
  let payload = @utf8.encode(body)
  let headers : Map[@http.CaseInsensitiveString, String] = Map([])
  headers.set("Content-Type", "application/json; charset=utf-8")
  headers.set("Content-Length", payload.length().to_int().to_string())
  conn.send_response(code, status_reason(code), extra_headers=headers)
  conn.write(payload)
  conn.end_response()
  conn.flush()
}

///|
/// 请求目标里的查询串(不含 `?`;没有就是空串)。
fn query_of(target : String) -> String {
  match target.find("?") {
    Some(index) => target[index + 1:].to_owned()
    None => ""
  }
}

///|
/// 请求体 → 暂存文件 + 指纹。内存恒定 1MiB:10GB 也不随文件大小涨。
/// 超过声明大小立刻停(不写多余字节);短于声明大小同样判错(Node stageUpload 同口径)。
async fn stage_stream(
  body_reader : &@io.Reader,
  file : @fs.File,
  size : Int64,
) -> Result[String, String] {
  let hash = @core.Sha256::new()
  let piece = 1024 * 1024
  let mut written : Int64 = 0L
  let mut more = true
  while more {
    let mut failed = false
    let chunk : Bytes? = body_reader.read_some(max_len=piece) catch {
      _ => {
        failed = true
        None
      }
    }
    if failed {
      return Err("uploaded file does not match declared size")
    }
    match chunk {
      Some(data) =>
        if data.length() == 0 {
          more = false
        } else if written + data.length().to_int64() > size {
          return Err("uploaded file is larger than declared size")
        } else {
          file.write(data) catch {
            _ => return Err("暂存文件写入失败")
          }
          hash.update(data, 0, data.length())
          written += data.length().to_int64()
        }
      None => more = false
    }
  }
  if written != size {
    return Err("uploaded file does not match declared size")
  }
  Ok(hash.hex())
}

///|
/// POST /api/direct/file 的流式分支:在请求体被整读之前接管。
///
/// 为什么绕开 mocket:它把请求体整读成 Bytes 再交给 handler(`forward_http`
/// 的 read_all + `App(max_body_size=128MiB)`),10GB 的上传走那条路会先 OOM。
/// 这里直接读 `body_reader`、边写暂存边算指纹,内存恒定 1MiB。
///
/// 与 Node 的一处刻意差异:早退(参数不合法 / 超大 / 大小不符)时不把剩余请求体
/// 读空再回 —— Node 的 `req.resume()` 是为了让客户端看到中文原因而不是
/// ECONNRESET,代价是 daemon 得把几十 GB 收完再丢。这里回完响应即断连接:浏览器
/// 已经拿到这条 JSON,而 daemon 不为一次错误上传白烧带宽。正常路径读满请求体,
/// 连接照常复用。
pub async fn stream_direct_upload(
  options : ApiOptions,
  request : @http.Request,
  body_reader : &@io.Reader,
  conn : @http.ServerConnection,
) -> Unit {
  let direct = match options.direct {
    Some(direct) => direct
    None => {
      respond_json(conn, 503, "当前后端不支持设备间直发")
      conn.close()
      return
    }
  }
  // 认证门:mocket 的中间件在这条分支上不参与,按同一个函数自己校验。
  let cookie_text = match request.headers.get("cookie") {
    Some(value) => value
    None => ""
  }
  let credential = match
    @mocket.parse_request_cookie(cookie_text).get(SESSION_COOKIE) {
    Some(cookie) => cookie.value
    None => ""
  }
  if !credential_ok(credential, options.control_token, options.auth_file) {
    respond_json(conn, 401, "unauthorized")
    conn.close()
    return
  }
  let query = query_of(request.path)
  let ids = parse_direct_targets(
    direct_query_values(query, "deviceId"),
    direct_query_values(query, "deviceIds"),
  )
  let name = match direct_query_values(query, "name").get(0) {
    Some(name) => name
    None => ""
  }
  let size : Int64 = match direct_query_values(query, "size").get(0) {
    Some(raw) => @string.parse_int64(raw) catch { _ => -1L }
    None => -1L
  }
  let batch = match direct_query_values(query, "batch").get(0) {
    Some(batch) => batch
    None => ""
  }
  // 打包模式:浏览器带 zip=<batch> 时只进暂存目录,凑齐一批后由
  // POST /api/direct/zip 统一打包投送(与 Node 同一套批次协议;目标设备
  // 此刻还没选,ids 的校验跳过)。空值视同没带,与 Node 的 get() 语义一致。
  let zip_batch = match direct_query_values(query, "zip").get(0) {
    Some(value) => value
    None => ""
  }
  let zip_mode = zip_batch != ""
  if zip_mode && !@direct.is_safe_id(zip_batch) {
    respond_json(conn, 400, "批次号格式不正确")
    conn.close()
    return
  }
  if name == "" || size <= 0L || size > @direct.DIRECT_MAX_FILE_BYTES {
    respond_json(
      conn, 400, "文件参数不正确（名字、大小必填，单文件不超过 10 GB）",
    )
    conn.close()
    return
  }
  // 打包模式不指定目标设备:目标由打包入口统一给出。
  if !zip_mode && (ids.length() == 0 || ids.length() > DIRECT_MAX_TARGETS) {
    respond_json(
      conn, 400, "需要 1 ~ 20 台目标设备及合法的文件参数",
    )
    conn.close()
    return
  }
  if batch != "" && !@direct.is_safe_id(batch) {
    respond_json(conn, 400, "批次号格式不正确")
    conn.close()
    return
  }
  let staging_dir = direct.tmp_dir()
  @fs.mkdir(staging_dir, recursive=true, allow_exist=true) catch {
    _ => ()
  }
  // 暂存要写满整份文件:先量盘再收,别让浏览器传半小时才 ENOSPC。
  match @direct.free_bytes_at(staging_dir) {
    Some(free) =>
      if free < size + @direct.DISK_GUARD_MIN_FREE_BYTES {
        respond_json(
          conn,
          507,
          "磁盘可用空间不足(需要约 \{@direct.fmt_bytes(size + @direct.DISK_GUARD_MIN_FREE_BYTES)} 空闲)",
        )
        conn.close()
        return
      }
    None => ()
  }
  // 打包模式:先按普通上传收满整份文件,再挪进批次目录并记清单。
  // 收体沿用同一套流式管线(10GB 不能整读),挪动交给 zip_stage_put
  // (优先 rename,失败退回复制),清单由它维护并返回本批累计数。
  if zip_mode {
    let staging = match direct.new_staging_path() {
      Some(path) => path
      None => {
        respond_json(conn, 500, "无法生成本地暂存路径")
        conn.close()
        return
      }
    }
    let file = @fs.open(staging, mode=WriteOnly, create_mode=CreateNew) catch {
      e => {
        respond_json(conn, 400, "暂存文件写入失败:\{e}")
        conn.close()
        return
      }
    }
    let staged = stage_stream(body_reader, file, size)
    file.close()
    match staged {
      Err(message) => {
        @fs.remove(staging) catch {
          _ => ()
        }
        respond_json(conn, 400, message)
        conn.close()
      }
      Ok(_) =>
        match @direct.zip_stage_put(direct.tmp_dir(), zip_batch, name, size, staging) {
          Err(message) => {
            // 挪动失败时源文件还在暂存:没有接管者,自己清掉。
            @fs.remove(staging) catch {
              _ => ()
            }
            respond_json(conn, 400, message)
            conn.close()
          }
          Ok(count) => {
            // 响应与 Node 同形:前端靠 staged/count 提示「已收 N 个,待打包」。
            let body : Map[String, Json] = Map([])
            body.set("staged", Json::boolean(true))
            body.set("count", Json::number(count.to_double()))
            body.set("name", Json::string(name))
            body.set("size", Json::number(size.to_double()))
            respond_json_body(
              conn,
              200,
              Json::object(body).stringify(),
            )
          }
        }
    }
    return
  }
  let staging = match direct.new_staging_path() {
    Some(path) => path
    None => {
      respond_json(conn, 500, "无法生成本地暂存路径")
      conn.close()
      return
    }
  }
  // CreateNew = 独占创建('wx'):暂存名有 64 位熵,撞了也不能覆盖别人的暂存。
  let file = @fs.open(staging, mode=WriteOnly, create_mode=CreateNew) catch {
    e => {
      respond_json(conn, 400, "暂存文件写入失败:\{e}")
      conn.close()
      return
    }
  }
  let staged = stage_stream(body_reader, file, size)
  file.close()
  match staged {
    Err(message) => {
      // 半截暂存没有接管者:自己清掉。
      @fs.remove(staging) catch {
        _ => ()
      }
      respond_json(conn, 400, message)
      // 请求体没读完就报错:连接不能复用,残留字节会被当成下一个请求的开头。
      conn.close()
    }
    Ok(sha256) => {
      let batch_opt = if batch != "" { Some(batch) } else { None }
      let results = dispatch_direct(ids, direct_transport_of(options), (
        device_id,
        tx,
      ) => {
        match
          direct.send_file(
            device_id,
            name,
            staging,
            size,
            sha256,
            tx,
            batch_id=batch_opt,
          ) {
          Ok(ack) => Ok(ack)
          Err(message) => Err(message)
        }
      })
      // 一笔都没发出去时没有服务接管暂存文件,这里自己清理;
      // 否则由 direct 服务按引用计数在最后一笔结束时删。
      let mut started = false
      for row in results {
        match row {
          Object(fields) => if fields.get("id") is Some(_) { started = true }
          _ => ()
        }
      }
      if !started {
        @fs.remove(staging) catch {
          _ => ()
        }
      }
      respond_json_body(
        conn,
        200,
        Json::object(send_batch_json(ids, results)).stringify(),
      )
    }
  }
}

// ---- 收件箱正文的流式响应体 ------------------------------------------------

///|
/// 收件箱正文的流式响应体:按 1MB 分块从盘上读,整份不进内存。
/// `size` 与 Content-Length 同值:文件若在流出期间被外部改短,写出长度不足会
/// 由 Sender 的定长校验抛错并断链(与 Node 流出错时 destroy 响应对齐)。
priv struct StreamFileBody {
  path : String
  size : Int64
}

///|
impl Responder for StreamFileBody with fn options(_self, _res) -> Unit {
  ()
}

///|
impl Responder for StreamFileBody with fn output(self, writer) {
  let file = @fs.open(self.path, mode=ReadOnly) catch { _ => return }
  let piece = 1024 * 1024
  let mut left = self.size
  while left > 0L {
    let want = if left > piece.to_int64() { piece } else { left.to_int() }
    let chunk : Bytes? = file.read_some(max_len=want) catch { _ => None }
    match chunk {
      Some(data) =>
        if data.length() == 0 {
          break
        } else {
          writer.write(data)
          left -= data.length().to_int64()
        }
      None => break
    }
  }
  file.close()
}
