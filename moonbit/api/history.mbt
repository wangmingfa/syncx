/// 同步历史的 HTTP 面:给 MoonBit 后端补上 Node/Rust 早有的三条路由。
///
///   - `GET  /api/folders/history?folderId=..&limit=..&direction=..&device=..&action=..&q=..`
///   - `GET  /api/history?...`(同参数,跨目录归并,每条补 `folderPath`)
///   - `POST /api/folders/history/clear`(body `{folderId}`,不可逆)
///
/// 口径逐条对齐 Node `src/api/routes/folders.ts`:参数非法一律 400 而不是
/// 静默忽略(静默等于全量,打错字反而更难查);响应固定带 `total` / `matched` /
/// `oldestTs` / `maxRetention`,前端的「共 N 条 / 最早记录 / 加载更多」全靠它。
/// 数据落在 `@daemon` 的 history.mbt(与另两个后端同一份 JSONL)。

///|
/// 允许的动作值(与 `SyncAction` 一致;`drift` 是漂移审计的检出)。
fn is_known_action(action : String) -> Bool {
  action == "add" ||
  action == "update" ||
  action == "delete" ||
  action == "conflict" ||
  action == "drift"
}

///|
/// 解析后的查询条件。`error` 非空 = 参数非法(直接回 400)。
priv struct HistoryQuery {
  limit : Int32
  direction : String
  device : String
  action : String
  query : String
  error : String
}

///|
/// 解析公共查询参数。默认 limit 200(与 Node `getSyncHistory` 缺省同值),
/// 显式传入时 clamp 到保留上限 —— 上限之外的数据本来就已轮转掉了。
fn parse_history_query(
  event : @mocket.MocketEvent,
  max : Int32,
) -> HistoryQuery {
  let ceiling = if max < 1 { 1 } else { max }
  let raw_limit = query_param(event, "limit")
  let mut limit = 200
  let mut error = ""
  if raw_limit != "" {
    let n = @string.parse_int(raw_limit) catch { _ => -1 }
    if n < 1 {
      error = "limit must be a positive integer"
    } else {
      limit = if n > ceiling { ceiling } else { n }
    }
  }
  let direction = query_param(event, "direction")
  let action = query_param(event, "action")
  let bad : Array[String] = []
  if direction != "" && direction != "local" && direction != "remote" {
    bad.push("direction")
  }
  if action != "" && !is_known_action(action) {
    bad.push("action")
  }
  if bad.length() > 0 && error == "" {
    error = "invalid \{bad.join(", ")} parameter"
  }
  {
    limit,
    direction,
    device: query_param(event, "device"),
    action,
    query: query_param(event, "q"),
    error,
  }
}

///|
/// 历史文件目录(`<configDir>/history`;与另两个后端同一个路径)。
fn history_dir_of(options : ApiOptions) -> String {
  "\{config_dir_of(options.config_file)}/history"
}

///|
/// 按查询条件筛选(条件全空时原样返回,省一次遍历)。
fn select_history(
  records : Array[@daemon.HistoryRecord],
  q : HistoryQuery,
) -> Array[@daemon.HistoryRecord] {
  if q.direction == "" && q.device == "" && q.action == "" && q.query == "" {
    return records
  }
  @daemon.history_filter(
    records,
    direction=q.direction,
    device_id=q.device,
    action=q.action,
    query=q.query,
  )
}

///|
/// 查询结果 JSON:`{events,total,matched,oldestTs,maxRetention}`。字段名与
/// Node/Rust 一致(前端直接读)。
fn history_result_json(
  events : Array[Json],
  total : Int32,
  matched : Int32,
  oldest_ts : Int64?,
  max : Int32,
) -> Json {
  let map : Map[String, Json] = Map([])
  map.set("events", Json::array(events))
  map.set("total", Json::number(total.to_double()))
  map.set("matched", Json::number(matched.to_double()))
  map.set(
    "oldestTs",
    match oldest_ts {
      Some(ts) => Json::number(ts.to_double())
      None => Json::null()
    },
  )
  map.set("maxRetention", Json::number(max.to_double()))
  Json::object(map)
}

///|
/// `GET /api/folders/history`:某目录的同步记录(倒序,最新在前)。
pub async fn handle_folder_history(
  options : ApiOptions,
  event : @mocket.MocketEvent,
) -> &Responder {
  let folder_id = query_param(event, "folderId")
  if folder_id == "" {
    return json_error(event, @mocket.BadRequest, "folderId is required")
  }
  let config = load_config(options.config_file)
  let max = config.history_max_events()
  let q = parse_history_query(event, max)
  if q.error != "" {
    return json_error(event, @mocket.BadRequest, q.error)
  }
  let all = @daemon.history_read(history_dir_of(options), folder_id, max)
  let hit = select_history(all, q)
  let page = @daemon.history_page(hit, q.limit)
  let events : Array[Json] = []
  for rec in page {
    events.push(rec.to_json())
  }
  let oldest = match all.length() {
    0 => None
    _ => Some(all[0].ts)
  }
  @mocket
  .HttpResponse(@mocket.OK)
  .json(history_result_json(events, all.length(), hit.length(), oldest, max))
}

///|
/// `GET /api/history`:全局时间线。每目录各取筛选后的前 `limit` 条再归并 ——
/// 某条若要进全局前 limit,它在自己目录里必然也在前 limit,所以这不是近似。
pub async fn handle_global_history(
  options : ApiOptions,
  event : @mocket.MocketEvent,
) -> &Responder {
  let config = load_config(options.config_file)
  let max = config.history_max_events()
  let q = parse_history_query(event, max)
  if q.error != "" {
    return json_error(event, @mocket.BadRequest, q.error)
  }
  let dir = history_dir_of(options)
  let mut total = 0
  let mut matched = 0
  let mut oldest : Int64? = None
  // (ts, path) 只用于排序,Json 是最终条目(已补 folderPath)
  let rows : Array[(Int64, String, Json)] = []
  for folder in config.shared_folders {
    let all = @daemon.history_read(dir, folder.folder_id(), max)
    total = total + all.length()
    if all.length() > 0 {
      let first_ts = all[0].ts
      oldest = match oldest {
        Some(current) => Some(if first_ts < current { first_ts } else { current })
        None => Some(first_ts)
      }
    }
    let hit = select_history(all, q)
    matched = matched + hit.length()
    for rec in @daemon.history_page(hit, q.limit) {
      let json = match rec.to_json() {
        Object(obj) => {
          obj.set("folderPath", Json::string(folder.path))
          Json::object(obj)
        }
        other => other
      }
      rows.push((rec.ts, rec.path, json))
    }
  }
  // 时间倒序;同一毫秒按路径稳定排序,避免刷新时顺序抖动(Rust 同口径)
  rows.sort_by(fn(a, b) {
    if a.0 > b.0 {
      -1
    } else if a.0 < b.0 {
      1
    } else {
      cmp_text(a.1, b.1)
    }
  })
  let events : Array[Json] = []
  let mut i = 0
  for row in rows {
    if i >= q.limit {
      break
    }
    events.push(row.2)
    i = i + 1
  }
  @mocket
  .HttpResponse(@mocket.OK)
  .json(history_result_json(events, total, matched, oldest, max))
}

///|
/// `POST /api/folders/history/clear`:清空某目录的记录(不可逆,前端二次确认)。
pub async fn handle_clear_folder_history(
  options : ApiOptions,
  event : @mocket.MocketEvent,
) -> &Responder {
  let body = match parse_json_body(event) {
    Some(body) => body
    None => return json_error(event, @mocket.BadRequest, "invalid json body")
  }
  let folder_id = match body {
    Object(obj) =>
      match obj.get("folderId") {
        Some(String(s)) => s
        _ => return json_error(event, @mocket.BadRequest, "folderId is required")
      }
    _ => return json_error(event, @mocket.BadRequest, "invalid json body")
  }
  if folder_id == "" {
    return json_error(event, @mocket.BadRequest, "folderId is required")
  }
  @daemon.history_clear(history_dir_of(options), folder_id)
  @mocket.HttpResponse(@mocket.OK).json(ok_true())
}
