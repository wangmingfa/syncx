///|
/// 同步历史存储的单元测试:文件名转义、读写回环、倒序/截断、四个筛选维度、
/// 轮转与坏行跳过。全是真文件 IO(临时目录),不 mock。

///|
async fn history_tmp_dir(tag : String) -> String {
  @fs.tmpdir(prefix="syncx-mb-history-\{tag}")
}

///|
fn hist(i : Int64, path : String, direction : String) -> @daemon.HistoryRecord {
  @daemon.make_history(
    ts=i,
    folder_id="f",
    path~,
    action="update",
    direction~,
    device_id=if direction == "remote" { Some("dev-1") } else { None },
  )
}

///|
async test "目录 id 里的分隔符与非 ASCII 字符转义成下划线" {
  let name = @daemon.history_file_name("/Users/a/我的 目录")
  assert_false(name.contains("/"))
  assert_eq(name, "_Users_a______")
  // 文件名以 .jsonl 结尾,且路径落在给定的 history 目录下
  let path = @daemon.history_file_path("/tmp/h", "main")
  assert_eq(path, "/tmp/h/main.jsonl")
}

///|
async test "写入后能读回:字段与顺序都在,倒序取最近 N 条" {
  let dir = history_tmp_dir("roundtrip")
  for i in 0..<3 {
    @daemon.history_append(dir, "f", [hist(i.to_int64(), "\{i}.txt", "local")], 100)
  }
  let all = @daemon.history_read(dir, "f", 100)
  assert_eq(all.length(), 3)
  assert_eq(all[0].path, "0.txt")
  assert_eq(all[2].path, "2.txt")
  let page = @daemon.history_page(all, 2)
  assert_eq(page.length(), 2)
  assert_eq(page[0].path, "2.txt") // 最新在前
  assert_eq(page[1].path, "1.txt")
}

///|
async test "写出的是与 Node 同形的 JSON 行(camelCase 键,缺省字段不出现)" {
  let dir = history_tmp_dir("shape")
  @daemon.history_append(
    dir,
    "f",
    [
      @daemon.make_history(
        ts=1700000000000L,
        folder_id="f",
        path="doc/a.txt",
        action="update",
        direction="remote",
        device_id=Some("DEV1"),
        duration_ms=Some(42L),
      ),
    ],
    100,
  )
  let raw = @utf8.decode_lossy(
    @fs.read_file(@daemon.history_file_path(dir, "f")).binary(),
  )
  assert_true(raw.contains("\"folderId\":\"f\""))
  assert_true(raw.contains("\"deviceId\":\"DEV1\""))
  assert_true(raw.contains("\"durationMs\":42"))
  // 没有 kind/slot/detail 的行不该出现这些键
  assert_false(raw.contains("kind"))
  assert_false(raw.contains("detail"))
}

///|
async test "筛选:方向/设备/动作精确匹配,关键词不区分大小写" {
  let dir = history_tmp_dir("filter")
  @daemon.history_append(
    dir,
    "f",
    [
      hist(1L, "doc/report.txt", "local"),
      hist(2L, "doc/other.md", "remote"),
    ],
    100,
  )
  let all = @daemon.history_read(dir, "f", 100)
  let remote = @daemon.history_filter(all, direction="remote")
  assert_eq(remote.length(), 1)
  assert_eq(remote[0].path, "doc/other.md")
  let by_device = @daemon.history_filter(all, device_id="dev-1")
  assert_eq(by_device.length(), 1)
  let by_action = @daemon.history_filter(all, action="add")
  assert_eq(by_action.length(), 0)
  let by_query = @daemon.history_filter(all, query="REPORT")
  assert_eq(by_query.length(), 1)
  assert_eq(by_query[0].path, "doc/report.txt")
}

///|
async test "读侧截断:上限之外只留最近 N 条" {
  let dir = history_tmp_dir("retention")
  let batch : Array[@daemon.HistoryRecord] = []
  for i in 0..<6 {
    batch.push(hist(i.to_int64(), "\{i}.txt", "local"))
  }
  @daemon.history_append(dir, "f", batch, 3)
  let all = @daemon.history_read(dir, "f", 3)
  assert_eq(all.length(), 3)
  assert_eq(all[2].path, "5.txt")
}

///|
async test "坏行跳过:半份 JSONL 仍然可读" {
  let dir = history_tmp_dir("corrupt")
  @daemon.history_append(dir, "f", [hist(1L, "ok.txt", "local")], 100)
  let path = @daemon.history_file_path(dir, "f")
  @fs.write_file(path, "{not json\n", append=true, create_mode=OpenOrCreate)
  let all = @daemon.history_read(dir, "f", 100)
  assert_eq(all.length(), 1)
  assert_eq(all[0].path, "ok.txt")
}

///|
async test "清空后读回空数组,文件不残留旧行" {
  let dir = history_tmp_dir("clear")
  @daemon.history_append(dir, "f", [hist(1L, "a.txt", "local")], 100)
  @daemon.history_clear(dir, "f")
  assert_eq(@daemon.history_read(dir, "f", 100).length(), 0)
}
