///|
/// 同步历史三条路由的进程内分发测试(真 config.json + 真 JSONL,不 mock):
/// 统计口径、四个筛选维度、参数校验与清空。

///|
/// 造一份带一个共享目录的配置,返回 (config_file, history_dir)。
async fn history_api_setup(
  tag : String,
  max_events : Int32,
) -> (String, String) {
  let dir = @fs.tmpdir(prefix="syncx-mb-api-history-\{tag}")
  let config_file = "\{dir}/config.json"
  let config_text = "{\"sharedFolders\":[{\"id\":\"main\",\"path\":\"/tmp/share\"}],\"historyMaxEvents\":\{max_events}}"
  @fs.write_file(config_file, config_text)
  (config_file, "\{dir}/history")
}

///|
fn history_api_options(config_file : String) -> @api.ApiOptions {
  @api.ApiOptions::new(
    device_id="TESTDEVICE01",
    control_token="test-token",
    config_file=Some(config_file),
  )
}

///|
async fn history_body_json(
  response : @mocket.HttpResponse,
) -> Map[String, Json] {
  require_object(response.read_body())
}

///|
async test "GET /api/folders/history:统计口径与倒序" {
  let (config_file, hist_dir) = history_api_setup("stats", 5)
  @daemon.history_append(
    hist_dir,
    "main",
    [
      @daemon.make_history(
        ts=1L,
        folder_id="main",
        path="a.txt",
        action="add",
        direction="local",
      ),
      @daemon.make_history(
        ts=2L,
        folder_id="main",
        path="b.txt",
        action="update",
        direction="remote",
        device_id=Some("DEV1"),
        duration_ms=Some(9L),
      ),
    ],
    5,
  )
  let app = @api.build_app(history_api_options(config_file))
  let response = @mocket.dispatch_http(
    app,
    "GET",
    "/api/folders/history?folderId=main",
    { "Cookie": "syncx_session=\{mint_ticket()}" },
    b"",
  )
  assert_eq(response.status_code.to_int(), 200)
  let obj = history_body_json(response)
  assert_true(num_is(obj, "total", 2.0))
  assert_true(num_is(obj, "matched", 2.0))
  assert_true(num_is(obj, "oldestTs", 1.0))
  assert_true(num_is(obj, "maxRetention", 5.0))
  let events = match obj.get("events") {
    Some(Array(list)) => list
    _ => panic()
  }
  assert_eq(events.length(), 2)
  let first = match events[0] {
    Object(o) => o
    _ => panic()
  }
  assert_true(first.get("path") is Some(String("b.txt")))
  assert_true(first.get("deviceId") is Some(String("DEV1")))
  assert_true(num_is(first, "durationMs", 9.0))
}

///|
async test "筛选与 limit:matched 是截断前的命中数" {
  let (config_file, hist_dir) = history_api_setup("filter", 100)
  @daemon.history_append(
    hist_dir,
    "main",
    [
      @daemon.make_history(
        ts=1L,
        folder_id="main",
        path="doc/report.txt",
        action="add",
        direction="local",
      ),
      @daemon.make_history(
        ts=2L,
        folder_id="main",
        path="doc/other.md",
        action="update",
        direction="remote",
        device_id=Some("DEV1"),
      ),
    ],
    100,
  )
  let app = @api.build_app(history_api_options(config_file))
  let filtered = history_body_json(
    @mocket.dispatch_http(
      app,
      "GET",
      "/api/folders/history?folderId=main&action=update&device=DEV1",
      { "Cookie": "syncx_session=\{mint_ticket()}" },
      b"",
    ),
  )
  assert_true(num_is(filtered, "total", 2.0))
  assert_true(num_is(filtered, "matched", 1.0))
  // 关键词不区分大小写(与 Node toLowerCase().includes 同口径)
  let by_query = history_body_json(
    @mocket.dispatch_http(
      app,
      "GET",
      "/api/folders/history?folderId=main&q=REPORT",
      { "Cookie": "syncx_session=\{mint_ticket()}" },
      b"",
    ),
  )
  assert_true(num_is(by_query, "matched", 1.0))
  // limit 截断事件但 matched 仍是全部命中数
  let limited = history_body_json(
    @mocket.dispatch_http(
      app,
      "GET",
      "/api/folders/history?folderId=main&limit=1",
      { "Cookie": "syncx_session=\{mint_ticket()}" },
      b"",
    ),
  )
  assert_true(num_is(limited, "matched", 2.0))
  match limited.get("events") {
    Some(Array(list)) => assert_eq(list.length(), 1)
    _ => panic()
  }
}

///|
async test "参数非法回 400(不静默按全量处理)" {
  let (config_file, _) = history_api_setup("bad", 100)
  let app = @api.build_app(history_api_options(config_file))
  let missing = @mocket.dispatch_http(
    app,
    "GET",
    "/api/folders/history",
    { "Cookie": "syncx_session=\{mint_ticket()}" },
    b"",
  )
  assert_eq(missing.status_code.to_int(), 400)
  assert_true(
    require_object(missing.read_body()).get("error") is
    Some(String("folderId is required")),
  )
  let bad_action = @mocket.dispatch_http(
    app,
    "GET",
    "/api/folders/history?folderId=main&action=bogus",
    { "Cookie": "syncx_session=\{mint_ticket()}" },
    b"",
  )
  assert_eq(bad_action.status_code.to_int(), 400)
  let bad_limit = @mocket.dispatch_http(
    app,
    "GET",
    "/api/folders/history?folderId=main&limit=0",
    { "Cookie": "syncx_session=\{mint_ticket()}" },
    b"",
  )
  assert_eq(bad_limit.status_code.to_int(), 400)
}

///|
async test "GET /api/history:跨目录归并并补 folderPath" {
  let (config_file, hist_dir) = history_api_setup("global", 100)
  @daemon.history_append(
    hist_dir,
    "main",
    [
      @daemon.make_history(
        ts=7L,
        folder_id="main",
        path="x.txt",
        action="add",
        direction="local",
      ),
    ],
    100,
  )
  let app = @api.build_app(history_api_options(config_file))
  let response = @mocket.dispatch_http(
    app,
    "GET",
    "/api/history",
    { "Cookie": "syncx_session=\{mint_ticket()}" },
    b"",
  )
  assert_eq(response.status_code.to_int(), 200)
  let obj = history_body_json(response)
  let events = match obj.get("events") {
    Some(Array(list)) => list
    _ => panic()
  }
  assert_eq(events.length(), 1)
  let first = match events[0] {
    Object(o) => o
    _ => panic()
  }
  assert_true(first.get("folderPath") is Some(String("/tmp/share")))
}

///|
async test "POST /api/folders/history/clear 清空后可读回空列表" {
  let (config_file, hist_dir) = history_api_setup("clear", 100)
  @daemon.history_append(
    hist_dir,
    "main",
    [
      @daemon.make_history(
        ts=1L,
        folder_id="main",
        path="a.txt",
        action="add",
        direction="local",
      ),
    ],
    100,
  )
  let app = @api.build_app(history_api_options(config_file))
  let cleared = @mocket.dispatch_http(
    app,
    "POST",
    "/api/folders/history/clear",
    { "Cookie": "syncx_session=\{mint_ticket()}" },
    b"{\"folderId\":\"main\"}",
  )
  assert_eq(cleared.status_code.to_int(), 200)
  assert_true(require_object(cleared.read_body()).get("ok") is Some(True))
  let after = history_body_json(
    @mocket.dispatch_http(
      app,
      "GET",
      "/api/folders/history?folderId=main",
      { "Cookie": "syncx_session=\{mint_ticket()}" },
      b"",
    ),
  )
  assert_true(num_is(after, "total", 0.0))
}
