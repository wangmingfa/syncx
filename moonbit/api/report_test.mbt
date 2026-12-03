///|
/// 同步周报路由的进程内分发测试(真 config.json + 真 JSONL,不 mock):
/// 条数口径、逐日守恒、目录 0 条也在列、窗口外的旧事件不计。
///
/// 切日用的是**本机时区**(与 Node/Rust 同口径),所以这里不断言具体日期键,
/// 只断言「恒 7 格」与「逐日之和 == totals.total」—— 时区口径由
/// `daemon/report_test.mbt` 用固定时区精确钉住。

///|
fn wr_arr(json : Json, key : String) -> Array[Json] {
  match json {
    Object(obj) =>
      match obj.get(key) {
        Some(Array(list)) => list
        _ => []
      }
    _ => []
  }
}

///|
fn wr_obj(json : Json) -> Map[String, Json] {
  match json {
    Object(obj) => obj
    _ => panic()
  }
}

///|
fn wr_num(json : Json, key : String) -> Double {
  match json {
    Object(obj) =>
      match obj.get(key) {
        Some(Number(n, ..)) => n
        _ => -1.0
      }
    _ => -1.0
  }
}

///|
/// 嵌套字段 `group.key` 的数字。
fn wr_nested(json : Json, group : String, key : String) -> Double {
  match json {
    Object(obj) =>
      match obj.get(group) {
        Some(inner) => wr_num(inner, key)
        _ => -1.0
      }
    _ => -1.0
  }
}

///|
async fn wr_fetch(app : @mocket.App, path : String) -> (Int, Json) {
  let response = @mocket.dispatch_http(
    app,
    "GET",
    path,
    { "Cookie": "syncx_session=\{mint_ticket()}" },
    b"",
  )
  (response.status_code.to_int(), response.read_body())
}

///|
async test "GET /api/report/weekly:近 7 天聚合与逐日守恒" {
  let (config_file, hist_dir) = history_api_setup("report", 100)
  let now = @api.now_ms()
  @daemon.history_append(
    hist_dir,
    "main",
    [
      @daemon.make_history(
        ts=now - 1000L,
        folder_id="main",
        path="a.txt",
        action="add",
        direction="local",
      ),
      @daemon.make_history(
        ts=now - 500L,
        folder_id="main",
        path="b.txt",
        action="conflict",
        direction="remote",
        device_id=Some("DEV9"),
      ),
    ],
    100,
  )
  let app = @api.build_app(history_api_options(config_file))
  let (status, body) = wr_fetch(app, "/api/report/weekly")
  assert_eq(status, 200)
  // 恒 7 格(没有事件的日子也占位,前端直接画柱)
  let days = wr_arr(body, "days")
  assert_eq(days.length(), 7)
  assert_eq(wr_nested(body, "totals", "add"), 1.0)
  assert_eq(wr_nested(body, "totals", "conflict"), 1.0)
  assert_eq(wr_nested(body, "totals", "total"), 2.0)
  // 逐日之和必须等于总数(切日不能把事件丢掉,也不能重复计)
  let mut day_sum = 0.0
  for day in days {
    day_sum = day_sum +
      wr_num(day, "add") +
      wr_num(day, "update") +
      wr_num(day, "delete") +
      wr_num(day, "conflict")
  }
  assert_eq(day_sum, 2.0)
  // 目录行:路径取 config 里的,0 条的目录也在列
  let folders = wr_arr(body, "folders")
  assert_eq(folders.length(), 1)
  let row = wr_obj(folders[0])
  assert_true(row.get("id") is Some(String("main")))
  assert_true(row.get("path") is Some(String("/tmp/share")))
  assert_true(num_is(row, "total", 2.0))
  // 对端活跃度与冲突明细都带得出来
  let devices = wr_arr(body, "activeDevices")
  assert_eq(devices.length(), 1)
  let device = wr_obj(devices[0])
  assert_true(device.get("deviceId") is Some(String("DEV9")))
  assert_true(num_is(device, "count", 1.0))
  let conflicts = wr_arr(body, "conflicts")
  assert_eq(conflicts.length(), 1)
  assert_true(
    wr_obj(conflicts[0]).get("folderPath") is Some(String("/tmp/share")),
  )
}

///|
async test "GET /api/report/weekly:空历史照样回 7 格、目录仍在列" {
  let (config_file, _) = history_api_setup("report-empty", 100)
  let app = @api.build_app(history_api_options(config_file))
  let (status, body) = wr_fetch(app, "/api/report/weekly")
  assert_eq(status, 200)
  assert_eq(wr_arr(body, "days").length(), 7)
  assert_eq(wr_nested(body, "totals", "total"), 0.0)
  let folders = wr_arr(body, "folders")
  assert_eq(folders.length(), 1)
  assert_true(num_is(wr_obj(folders[0]), "total", 0.0))
  match wr_obj(body).get("truncated") {
    Some(False) => ()
    _ => panic()
  }
}

///|
async test "GET /api/report/weekly:窗口外的旧事件不进趋势,但置 truncated" {
  let (config_file, hist_dir) = history_api_setup("report-old", 100)
  let now = @api.now_ms()
  @daemon.history_append(
    hist_dir,
    "main",
    [
      @daemon.make_history(
        ts=now - 30L * 86_400_000L,
        folder_id="main",
        path="old.txt",
        action="update",
        direction="local",
      ),
    ],
    100,
  )
  let app = @api.build_app(history_api_options(config_file))
  let (status, body) = wr_fetch(app, "/api/report/weekly")
  assert_eq(status, 200)
  assert_eq(wr_nested(body, "totals", "update"), 0.0)
  assert_eq(wr_arr(body, "conflicts").length(), 0)
  // 保留窗口里已有窗口之前的记录 → 提示「窗口内的量可能被上限裁过」
  match wr_obj(body).get("truncated") {
    Some(True) => ()
    _ => panic()
  }
}
