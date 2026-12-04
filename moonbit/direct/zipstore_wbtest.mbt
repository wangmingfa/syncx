///|
/// zipstore 的白盒测试:包内名清洗/去重、槽名校验、包名清洗与
/// 端到端「两文件打一个 store 包」的结构断言。

///|
test "zip_entry_name:分隔符替换、空白清空与大小写无关去重" {
  let used : Map[String, Bool] = Map([])
  assert_eq(zip_entry_name("报告.pdf", used), "报告.pdf")
  // 路径分隔符整体换成一个下划线
  assert_eq(zip_entry_name("a/b.txt", used), "a_b.txt")
  assert_eq(zip_entry_name("..\\evil", used), ".._evil")
  // 清洗后为空 → 回退 file
  assert_eq(zip_entry_name("  ", used), "file")
  // 重名(不区分大小写)加序号
  assert_eq(zip_entry_name("report.txt", used), "report.txt")
  assert_eq(zip_entry_name("Report.TXT", used), "Report (1).TXT")
  assert_eq(zip_entry_name("report.txt", used), "report (2).txt")
}

///|
test "zip_is_slot:只认三段数字 + .dat" {
  assert_true(zip_is_slot("000.dat"))
  assert_true(zip_is_slot("123.dat"))
  assert_false(zip_is_slot("12.dat"))
  assert_false(zip_is_slot("1234.dat"))
  assert_false(zip_is_slot("12a.dat"))
  assert_false(zip_is_slot("../../etc/passwd"))
  assert_false(zip_is_slot("manifest.json"))
}

///|
test "zip_archive_name:补后缀、去分隔符、空名给时间默认" {
  assert_eq(zip_archive_name(Some("照片.zip")), "照片.zip")
  assert_eq(zip_archive_name(Some("报表")), "报表.zip")
  assert_eq(zip_archive_name(Some("a/b.zip")), "a_b.zip")
  assert_eq(zip_archive_name(Some("")), zip_archive_name(None))
  assert_true(zip_archive_name(None).has_suffix(".zip"))
}

///|
/// 读出 EOCD 里的条目数与中央目录偏移:只做最小结构断言,
/// 完整解包交给真机的 `unzip`(联调脚本里验)。
fn zip_eocd_probe(data : Bytes) -> (Int, Int64) {
  let count = (data[data.length() - 12].to_uint().reinterpret_as_int() |
    (data[data.length() - 11].to_uint().reinterpret_as_int() << 8))
  let cd_offset = (data[data.length() - 6].to_uint().reinterpret_as_int() |
    (data[data.length() - 5].to_uint().reinterpret_as_int() << 8) |
    (data[data.length() - 4].to_uint().reinterpret_as_int() << 16) |
    (data[data.length() - 3].to_uint().reinterpret_as_int() << 24))
  (count, cd_offset.to_int64())
}

///|
async test "write_zip:两个小文件打一个 store 包,结构与指纹可复现" {
  let root = "/tmp/syncx-mb-zip-\{@async.now()}"
  @fs.mkdir(root, recursive=true, allow_exist=true)
  let path_a = "\{root}/a.txt"
  let path_b = "\{root}/b.bin"
  @fs.write_file(path_a, "你好，直发。")
  let body : FixedArray[Byte] = FixedArray::make(70000, b'\x42')
  @fs.write_file(path_b, body.unsafe_reinterpret_as_bytes())
  let entries = [
    { name: "a.txt", path: path_a, size: 18L },
    { name: "b.bin", path: path_b, size: 70000L },
  ]
  let dest = "\{root}/out.zip"
  let built = match write_zip(dest, entries) {
    Ok(result) => result
    Err(message) => abort("write_zip 失败:\{message}")
  }
  // 包体 = 两个本地头(30+5) + 数据(18+70000) + 两条描述符(16*2)
  //        + 中央目录((46+5)*2) + EOCD(22)
  let expect_size : Int64 = (30L + 5L) +
    18L +
    16L +
    (30L + 5L) +
    70000L +
    16L +
    ((46L + 5L) * 2L) +
    22L
  assert_eq(built.size, expect_size)
  let raw = (@fs.read_file(dest) catch { _ => abort("包读不回来") }).binary()
  assert_eq(raw.length().to_int64(), expect_size)
  // 结构:EOCD 条目数 2;中央目录起点 = 数据区总长(本地头+数据+描述符)
  let (count, cd_offset) = zip_eocd_probe(raw)
  assert_eq(count, 2)
  assert_eq(cd_offset, (30 + 5 + 18 + 16 + 30 + 5 + 70000 + 16).to_int64())
  // 指纹可复现:同一批文件再打一次,sha256 相同(时间戳以本机秒计,秒内可复现)
  let again = match write_zip("\{root}/out2.zip", entries) {
    Ok(result) => result
    Err(message) => abort("二次打包失败:\{message}")
  }
  assert_eq(again.sha256, built.sha256)
  assert_eq(again.size, built.size)
  // 源文件在打包途中变短 → 整体失败,半截产物清掉
  @fs.write_file(path_a, "变短了")
  match write_zip("\{root}/out3.zip", entries) {
    Ok(_) => abort("源文件变小应当报错")
    Err(_) => ()
  }
  assert_false(@fs.exists("\{root}/out3.zip"))
  @fs.rmdir(root, recursive=true)
}
