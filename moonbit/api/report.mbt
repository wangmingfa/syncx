/// 同步周报的 HTTP 面(MoonBit 后端的最后一块缺口,对齐 Node/Rust 同名路由):
///
///   `GET /api/report/weekly`
///
/// 近 7 个自然日的变更趋势、各目录贡献、对端活跃度与冲突明细,纯读、无参数。
/// 数据来源与另两个后端**同一份** `<configDir>/history/*.jsonl`(见 api/history.mbt),
/// 聚合与时区切日在 `@daemon` 的 report.mbt —— api 包刻意不带时区依赖。
///
/// 与 `read_json` 型的查询接口不同,这里不吞错:历史读不出来时各目录退化成
/// 0 条(历史是只读视图,半份数据也比整页空白有用),不会回 500。

///|
/// `GET /api/report/weekly`:同步周报。
pub async fn handle_weekly_report(
  options : ApiOptions,
  _event : @mocket.MocketEvent,
) -> &Responder {
  let config = load_config(options.config_file)
  let folders : Array[(String, String)] = []
  for folder in config.shared_folders {
    folders.push((folder.folder_id(), folder.path))
  }
  let report = @daemon.collect_weekly_report(
    history_dir_of(options),
    folders,
    now_ms(),
    config.history_max_events(),
  )
  @mocket.HttpResponse(@mocket.OK).json(report)
}
