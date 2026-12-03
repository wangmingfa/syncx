///|
/// `/history` 服务端渲染页的进程内分发测试(真 config + 真 JSONL):
/// 表格内容、中文动作名、方向列、空历史、认证门与被转义的路径。

///|
async fn page_fetch(
  app : @mocket.App,
  path : String,
) -> (Int32, String, String) {
  let response = @mocket.dispatch_http(
    app,
    "GET",
    path,
    { "Cookie": "syncx_session=\{mint_ticket()}" },
    b"",
  )
  let content_type = match response.headers.get("Content-Type") {
    Some(value) => value.to_owned()
    None => ""
  }
  (response.status_code.to_int(), content_type, response.read_body())
}

///|
async test "GET /history:渲染出表格(动作中文、方向、时间)" {
  let (config_file, hist_dir) = history_api_setup("page", 100)
  let ts = @api.now_ms() - 5000L
  @daemon.history_append(
    hist_dir,
    "main",
    [
      @daemon.make_history(
        ts=ts,
        folder_id="main",
        path="doc/a.txt",
        action="update",
        direction="remote",
        device_id=Some("DEV1"),
      ),
    ],
    100,
  )
  let app = @api.build_app(history_api_options(config_file))
  let (status, content_type, body) = page_fetch(app, "/history")
  assert_eq(status, 200)
  assert_eq(content_type, "text/html; charset=utf-8")
  assert_true(body.contains("<h1>同步记录 · 全部目录</h1>"))
  assert_true(body.contains("<th>路径</th>"))
  assert_true(body.contains("doc/a.txt"))
  assert_true(body.contains("修改"))
  assert_true(body.contains("对端:DEV1"))
  // 时间列用本机时区的同款格式化(文案本身由 daemon 单测钉住)
  assert_true(body.contains(@daemon.format_local_time(ts)))
  assert_true(body.contains("<a href=\"/\">← 返回</a>"))
}

///|
async test "GET /history:冲突行带 class、路径被 HTML 转义" {
  let (config_file, hist_dir) = history_api_setup("page-esc", 100)
  @daemon.history_append(
    hist_dir,
    "main",
    [
      @daemon.make_history(
        ts=@api.now_ms(),
        folder_id="main",
        path="<script>alert(1)</script>",
        action="conflict",
        direction="local",
      ),
    ],
    100,
  )
  let app = @api.build_app(history_api_options(config_file))
  let (_status, _content_type, body) = page_fetch(app, "/history")
  assert_true(body.contains("class=\"conflict\""))
  assert_true(body.contains("&lt;script&gt;alert(1)&lt;/script&gt;"))
  // 原样出现的 `<script>` 一次都不该有(路径来自共享目录,不转义就是存储型 XSS)
  assert_false(body.contains("<script>"))
  assert_true(body.contains("本地"))
}

///|
async test "GET /history:没有记录时回一句提示,而不是空表格" {
  let (config_file, _hist_dir) = history_api_setup("page-empty", 100)
  let app = @api.build_app(history_api_options(config_file))
  let (status, _content_type, body) = page_fetch(app, "/history")
  assert_eq(status, 200)
  assert_true(body.contains("还没有同步记录"))
  assert_false(body.contains("<table>"))
}

///|
async test "GET /history:未带会话一律 401(页面不比 API 宽松)" {
  let (config_file, _hist_dir) = history_api_setup("page-auth", 100)
  let app = @api.build_app(history_api_options(config_file))
  let response = @mocket.dispatch_http(app, "GET", "/history", {}, b"")
  assert_eq(response.status_code.to_int(), 401)
}
