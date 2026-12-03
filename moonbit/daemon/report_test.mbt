///|
/// 周报聚合的纯函数测试(不起服务、不读盘):窗口与切日口径、drift 排除、
/// 目录/对端/冲突三个维度的排序。时间点固定,不随「今天」漂移。

///|
/// 指定时区下某个民用时刻的毫秒时间戳(测试锚点用)。
fn ts_at(
  year : Int32,
  month : Int32,
  day : Int32,
  hour : Int32,
  zone : @time.Zone,
) -> Int64 {
  let zdt = @time.date_time(year, month, day, hour=hour, zone~) catch {
    _ => return 0L
  }
  zdt.to_unix_second() * 1000L
}

///|
fn rec(
  ts : Int64,
  action : String,
  direction : String,
  device~ : String? = None,
) -> @daemon.HistoryRecord {
  @daemon.make_history(
    ts~,
    folder_id="main",
    path="a.txt",
    action~,
    direction~,
    device_id=device,
  )
}

///|
/// 取嵌套字段(`group.key`);缺失给 -1,断言里一眼看出是「没有」而不是 0。
fn nested(json : Json, group : String, key : String) -> Double {
  match json {
    Object(outer) =>
      match outer.get(group) {
        Some(Object(inner)) =>
          match inner.get(key) {
            Some(Number(n, ..)) => n
            _ => -1.0
          }
        _ => -1.0
      }
    _ => -1.0
  }
}

///|
fn top_num(json : Json, key : String) -> Double {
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
fn array_of(json : Json, key : String) -> Array[Json] {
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
/// 布尔字段读成 `Bool?`,缺失与 false 可区分。
fn bool_of(json : Json, key : String) -> Bool? {
  match json {
    Object(obj) =>
      match obj.get(key) {
        Some(True) => Some(true)
        Some(False) => Some(false)
        _ => None
      }
    _ => None
  }
}

///|
/// 第 7 格(「今天」)的日期键 —— 前端就是按这个 key 画最后一根柱。
fn last_day(report : Json) -> String {
  let days = array_of(report, "days")
  match days[days.length() - 1] {
    Object(obj) =>
      match obj.get("day") {
        Some(String(day)) => day
        _ => ""
      }
    _ => ""
  }
}

///|
test "周报:恒 7 个自然日、窗口外与 drift 不计、对端与冲突有明细" {
  let zone = @time.utc_zone
  let now = ts_at(2026, 10, 31, 12, zone)
  let events : Array[@daemon.HistoryRecord] = [
    rec(now - 6L * 86_400_000L, "add", "local"),
    rec(now, "conflict", "remote", device=Some("DEV1")),
    // 漂移检出不是文件变更,不进趋势
    @daemon.make_history(
      ts=now,
      folder_id="main",
      path="a.txt",
      action="drift",
      direction="local",
      kind=Some("content-mismatch"),
      slot=Some(2),
      detail=Some("index=abc disk=def"),
    ),
    // 窗口外(10 天前):既不进趋势,也不该算进对端活跃度
    rec(now - 10L * 86_400_000L, "update", "remote", device=Some("DEV1")),
  ]
  let report = @daemon.weekly_report([("main", "/data", events)], now, zone)
  // days 恒为 7 项,旧→新
  let days = array_of(report, "days")
  assert_eq(days.length(), 7)
  assert_eq(nested(report, "totals", "add"), 1.0)
  assert_eq(nested(report, "totals", "conflict"), 1.0)
  // 窗口外的事件不计入
  assert_eq(nested(report, "totals", "update"), 0.0)
  // drift 不进 total(它不是一个文件变更)
  assert_eq(nested(report, "totals", "total"), 2.0)
  // 首日与今天各落一格,中间 5 天留白
  assert_eq(top_num(days[0], "add"), 1.0)
  assert_eq(top_num(days[6], "conflict"), 1.0)
  assert_eq(top_num(days[3], "add"), 0.0)
  let devices = array_of(report, "activeDevices")
  assert_eq(devices.length(), 1)
  assert_eq(top_num(devices[0], "count"), 1.0)
  let conflicts = array_of(report, "conflicts")
  assert_eq(conflicts.length(), 1)
  match conflicts[0] {
    Object(item) => assert_true(item.get("folderPath") is Some(String("/data")))
    _ => panic()
  }
  // 最早记录落在窗口之前 —— 按三端共用口径算「可能被保留上限裁过」
  assert_eq(bool_of(report, "truncated"), Some(true))
}

///|
test "周报:零活动目录照样在列、truncated 为假" {
  let zone = @time.utc_zone
  let now = ts_at(2026, 10, 31, 12, zone)
  let empty : Array[@daemon.HistoryRecord] = []
  let report = @daemon.weekly_report([("main", "/data", empty)], now, zone)
  let folders = array_of(report, "folders")
  // 0 条的目录也在列:「谁没动」同样有信息量
  assert_eq(folders.length(), 1)
  assert_eq(top_num(folders[0], "total"), 0.0)
  match folders[0] {
    Object(row) => assert_true(row.get("id") is Some(String("main")))
    _ => panic()
  }
  assert_eq(bool_of(report, "truncated"), Some(false))
}

///|
test "周报:目录按条数降序、对端按条数降序(平手按设备 ID)" {
  let zone = @time.utc_zone
  let now = ts_at(2026, 10, 31, 12, zone)
  let busy : Array[@daemon.HistoryRecord] = [
    rec(now, "add", "remote", device=Some("ZZZ")),
    rec(now, "add", "remote", device=Some("AAA")),
    rec(now, "update", "remote", device=Some("AAA")),
  ]
  let quiet : Array[@daemon.HistoryRecord] = [rec(now, "add", "local")]
  let report = @daemon.weekly_report(
    [("quiet", "/q", quiet), ("busy", "/b", busy)],
    now,
    zone,
  )
  let folders = array_of(report, "folders")
  assert_eq(folders.length(), 2)
  match folders[0] {
    Object(row) => assert_true(row.get("id") is Some(String("busy")))
    _ => panic()
  }
  assert_eq(top_num(folders[0], "total"), 3.0)
  let devices = array_of(report, "activeDevices")
  assert_eq(devices.length(), 2)
  match devices[0] {
    Object(item) => assert_true(item.get("deviceId") is Some(String("AAA")))
    _ => panic()
  }
  assert_eq(top_num(devices[0], "count"), 2.0)
  assert_eq(top_num(devices[1], "count"), 1.0)
}

///|
test "周报:窗口与日期键按传入时区切,不按 UTC" {
  let utc = @time.utc_zone
  let plus8 = @time.fixed_zone("+08:00", 28_800) catch { _ => @time.utc_zone }
  // 2026-10-31T17:00Z = 2026-11-01T01:00 东八区 —— 两边不是同一天
  let ts = ts_at(2026, 10, 31, 17, utc)
  assert_eq(@daemon.report_day_key(ts, utc), "2026-10-31")
  assert_eq(@daemon.report_day_key(ts, plus8), "2026-11-01")
  let none : Array[(String, String, Array[@daemon.HistoryRecord])] = []
  let report_plus8 = @daemon.weekly_report(none, ts, plus8)
  let report_utc = @daemon.weekly_report(none, ts, utc)
  // 窗口起点 = 各自时区的「今天 00:00」往前 6 天
  assert_eq(
    top_num(report_plus8, "fromTs").to_int64(),
    ts_at(2026, 11, 1, 0, plus8) - 6L * 86_400_000L,
  )
  assert_eq(
    top_num(report_utc, "fromTs").to_int64(),
    ts_at(2026, 10, 31, 0, utc) - 6L * 86_400_000L,
  )
  // 最后一格就是「今天」,时区不同键不同
  assert_eq(last_day(report_plus8), "2026-11-01")
  assert_eq(last_day(report_utc), "2026-10-31")
}
