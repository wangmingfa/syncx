/// 展示面的时间文案。
///
/// 需要它的只有 fallback 页面(无 JS 环境看的 `/history` 表格),而 api 包刻意
/// 不带时区依赖(见 `api/calendar.mbt` 的 `current_year_utc` 与 `daemon/report.mbt`
/// 的 `report_zone`),所以时区相关的格式化统一收在 daemon 这一层。
///
/// 格式对齐 Rust `routes/folders.rs::format_time` 的 chrono `%Y/%m/%d %H:%M:%S`;
/// Node 用的是 `toLocaleString()`,月份/日期不补零 —— 纯展示差异,不追求逐字一致。

///|
/// 两位补零(月/日/时/分/秒)。周报的日期键与这里共用一份。
fn pad2(n : Int32) -> String {
  if n < 10 {
    "0\{n}"
  } else {
    "\{n}"
  }
}

///|
/// 毫秒时间戳 → **本机时区**文案 `YYYY/MM/DD HH:MM:SS`。
/// 时区解析失败退 UTC、时间戳非法回空串 —— 展示面不该因为时区读不出来整页失败。
pub fn format_local_time(ts : Int64) -> String {
  let zone = @time.local_zone() catch { _ => @time.utc_zone }
  format_local_time_in(ts, zone)
}

///|
/// 指定时区下的同款文案(测试用固定时区钉住,不依赖跑测试的机器时区)。
pub fn format_local_time_in(ts : Int64, zone : @time.Zone) -> String {
  let zdt = @time.unix(ts / 1000L, zone~) catch { _ => return "" }
  "\{zdt.year()}/\{pad2(zdt.month())}/\{pad2(zdt.day())} \{pad2(zdt.hour())}:\{pad2(zdt.minute())}:\{pad2(zdt.second())}"
}
