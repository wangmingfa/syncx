/// 同步记录的服务端渲染页(`GET /history`,无 JS、只读、无表单动作)。
///
/// Node 与 Rust 早就有一个:没有 JS 环境(或前端资源没铺上)时,至少还能看到
/// 「最近发生了什么同步」。这是三端最后一块功能缺口,口径照
/// `rust/crates/syncx-api/src/routes/folders.rs::history_page`:
///   - 各目录各取最近 200 条再归并,时间倒序(同毫秒按路径稳定排序);
///   - 动作列中文化(新增/修改/删除/冲突/漂移),方向列写「本地」或「对端:设备」;
///   - 冲突行加 `class="conflict"`,便于在纯 HTML 里也能一眼扫出来;
///   - 空历史不是错误,回一句「还没有同步记录」。
///
/// 认证不在本文件里:装配层把 `/api` 那张认证门同时挂到 `/history` 前缀上
/// (对齐 Rust 「整张路由表统一过门」的次序),所以这里直接读数据。

///|
/// 每页条数(与 Node/Rust 的 fallback 页同为 200)。
const HISTORY_PAGE_LIMIT : Int32 = 200

///|
/// HTML 转义(顺序与 Node `escapeHtml`/Rust `html_escape` 一致:先 `&`)。
/// 目录路径与文件名都是用户可写内容,不转义就是存储型 XSS。
fn html_escape(value : String) -> String {
  // 必须用 replace_all:core 的 `replace` 只换**第一处**,路径里出现两个 `<`
  // 就只转义一个 —— 那是真的 XSS 口子(这条被测试抓过)。
  value
  .replace_all(old="&", new="&amp;")
  .replace_all(old="<", new="&lt;")
  .replace_all(old=">", new="&gt;")
  .replace_all(old="\"", new="&quot;")
  .replace_all(old="'", new="&#39;")
}

///|
/// 动作的中文名;未知动作原样显示(别把未来的新动作吞成空白)。
fn action_label(action : String) -> String {
  match action {
    "add" => "新增"
    "update" => "修改"
    "delete" => "删除"
    "conflict" => "冲突"
    "drift" => "漂移"
    other => other
  }
}

///|
/// 方向列:「本地」/「对端」/「对端:设备 id」(设备 id 也转义)。
fn direction_label(rec : @daemon.HistoryRecord) -> String {
  if rec.direction == "local" {
    return "本地"
  }
  match rec.device_id {
    Some(id) => "对端:" + html_escape(id)
    None => "对端"
  }
}

///|
/// 一行 `<tr>`。时间按本机时区格式化(时区依赖在 daemon 层,见 `timefmt.mbt`)。
fn history_row_html(
  rec : @daemon.HistoryRecord,
  folder_path : String,
) -> String {
  let class_attr = if rec.action == "conflict" { " class=\"conflict\"" } else { "" }
  "<tr\{class_attr}><td>" +
  html_escape(@daemon.format_local_time(rec.ts)) +
  "</td><td>" +
  html_escape(folder_path) +
  "</td><td>" +
  html_escape(action_label(rec.action)) +
  "</td><td>" +
  direction_label(rec) +
  "</td><td>" +
  html_escape(rec.path) +
  "</td></tr>"
}

///|
/// `GET /history`:全部目录的同步记录(fallback UI)。
pub async fn handle_history_page(
  options : ApiOptions,
  _event : @mocket.MocketEvent,
) -> &Responder {
  let config = load_config(options.config_file)
  let max = config.history_max_events()
  let dir = history_dir_of(options)
  // (ts, folderPath, record):排序只要 ts 与路径,folderPath 跟着记录走到渲染
  let rows : Array[(Int64, String, @daemon.HistoryRecord)] = []
  for folder in config.shared_folders {
    let all = @daemon.history_read(dir, folder.folder_id(), max)
    for rec in @daemon.history_page(all, HISTORY_PAGE_LIMIT) {
      rows.push((rec.ts, folder.path, rec))
    }
  }
  // 时间倒序;同毫秒按路径稳定排序,避免刷新时顺序抖动(与 /api/history 同口径)
  rows.sort_by(fn(a, b) {
    if a.0 > b.0 {
      -1
    } else if a.0 < b.0 {
      1
    } else {
      cmp_text(a.2.path, b.2.path)
    }
  })
  let mut body = ""
  if rows.length() == 0 {
    body = "<p class=\"muted\">还没有同步记录</p>"
  } else {
    body = "<p class=\"muted\">仅展示最近 \{HISTORY_PAGE_LIMIT} 条 · 各目录分别保留最近 \{max} 条</p>"
    body = body +
      "<table><tr><th>时间</th><th>目录</th><th>动作</th><th>方向</th><th>路径</th></tr>"
    let mut taken = 0
    for row in rows {
      if taken >= HISTORY_PAGE_LIMIT {
        break
      }
      body = body + history_row_html(row.2, row.1)
      taken = taken + 1
    }
    body = body + "</table>"
  }
  @mocket.html(
    "<h1>同步记录 · 全部目录</h1>" + body + "<p><a href=\"/\">← 返回</a></p>",
  )
}
