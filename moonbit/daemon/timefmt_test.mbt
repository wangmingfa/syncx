///|
/// 时间文案:补零与格式对齐 Rust(`%Y/%m/%d %H:%M:%S`)。用固定时区,不依赖
/// 跑测试那台机器的时区。

///|
test "本地时间文案:YYYY/MM/DD HH:MM:SS 且逐位补零" {
  let utc = @time.utc_zone
  assert_eq(
    @daemon.format_local_time_in(ts_at(2026, 3, 5, 7, utc), utc),
    "2026/03/05 07:00:00",
  )
  assert_eq(
    @daemon.format_local_time_in(ts_at(2026, 12, 31, 23, utc), utc),
    "2026/12/31 23:00:00",
  )
}

///|
test "本地时间文案:同一时刻按不同时区给出不同钟表时间" {
  let utc = @time.utc_zone
  let plus8 = @time.fixed_zone("+08:00", 28_800) catch { _ => @time.utc_zone }
  let ts = ts_at(2026, 10, 31, 17, utc)
  assert_eq(@daemon.format_local_time_in(ts, utc), "2026/10/31 17:00:00")
  assert_eq(@daemon.format_local_time_in(ts, plus8), "2026/11/01 01:00:00")
}
