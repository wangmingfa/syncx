///|
/// 最小 ZIP 写入器 + 「打包暂存区」,对应 Node `src/zip.ts` 与 Rust
/// `syncx-cli/src/control/zipstore.rs`(ADR-0028 第 16 条)。
///
/// 只做 **store**(方法 0,不压缩),两条理由与另两端一致:
///  - 直发的瓶颈是链路与往返,不是 CPU;压缩会让「100MB 上限」的语义变模糊
///    (包内体积 ≠ 源文件体积),而判定必须可预期;
///  - store 可以纯流式:边读边写、边算 CRC,任何一个文件都不必整个读进内存。
///
/// 包结构与 Node/Rust 逐字段同构:数据描述符(本地头 flag bit 3)把 CRC 与
/// 长度写在数据**之后**,文件名按 UTF-8 写并置 flag bit 11。三个后端产出的
/// `.zip` 在解压侧没有区别(时间戳除外:都取本机时间)。

///|
/// 一次打包最多塞这么多:固定 100MB,不随直发单文件上限(10GB)放大 ——
/// 打包是给「一堆小文件合一张卡」用的(ADR-0028 第 17 条)。
pub const ZIP_MAX_BYTES : Int64 = 100L * 1024L * 1024L

///|
/// 暂存目录的保鲜期:用户打开发送弹窗后又关掉,不能把文件永久留在 `.tmp` 里。
const ZIP_STAGE_TTL_MS : Int64 = 2L * 60L * 60L * 1000L

const ZIP_LOCAL_SIG : UInt32 = 0x04034b50U

const ZIP_CENTRAL_SIG : UInt32 = 0x02014b50U

const ZIP_EOCD_SIG : UInt32 = 0x06054b50U

const ZIP_DESCRIPTOR_SIG : UInt32 = 0x08074b50U

///|
/// bit 3 = 长度/CRC 写在数据之后;bit 11 = 文件名是 UTF-8。
const ZIP_FLAGS : Int = 0x0808

///|
/// 读源文件时的块大小:与上传暂存同值,纯粹为了两处行为一致、好对照。
const ZIP_READ_BUF : Int = 256 * 1024

///|
/// 一条要装进包里的文件。
pub(all) struct ZipEntry {
  /// 包内文件名(只支持同级文件名,分隔符会被替换掉)。
  name : String
  /// 源文件绝对路径。
  path : String
  /// 源文件大小,用于发现「打包过程中被改动」。
  size : Int64
}

///|
/// 打包结果:包体大小与整包 sha256(直发提议要用)。
pub(all) struct ZipResult {
  size : Int64
  sha256 : String
}

///|
/// `manifest.json` 的一条(Node/Rust 同结构:键名就是这三个单词)。
pub(all) struct ZipStageEntry {
  /// 用户看到的原名。
  name : String
  /// 暂存槽名(`000.dat` 这种),真实名字只在清单里,避免路径穿越。
  file : String
  size : Int64
}

///|
/// 写文件的小口径:整包与源文件都走同一个 `put`,保证指纹与偏移同步推进。
priv struct ZipSink {
  file : @fs.File
  hash : @core.Sha256
  /// 已写出的字节数 = 下一个本地头的偏移(中央目录要回填每个条目的起点)。
  mut offset : Int64
}

///|
fn ZipSink::new(file : @fs.File) -> ZipSink {
  { file, hash: @core.Sha256::new(), offset: 0L }
}

///|
async fn ZipSink::put(self : ZipSink, data : Bytes) -> Unit raise {
  self.file.write(data)
  self.hash.update(data, 0, data.length())
  self.offset += data.length().to_int64()
}///|
/// 小端写 2 字节:ZIP 的所有整数字段都是小端。
fn zip_put_u16(buf : @buffer.Buffer, value : Int) -> Unit {
  buf.write_byte((value & 0xFF).to_byte())
  buf.write_byte(((value >> 8) & 0xFF).to_byte())
}

///|
/// 小端写 2 字节 0(占位字段:store 的 method、extra/comment 长度、盘号等)。
fn zip_put_zero16(buf : @buffer.Buffer, count : Int) -> Unit {
  for _ in 0..<count {
    buf.write_byte(b'\x00')
  }
}
///|
/// 小端写 4 字节(CRC / 长度 / 偏移)。128MB 上限内这些值都放得下 u32。
fn zip_put_u32(buf : @buffer.Buffer, value : UInt32) -> Unit {
  buf.write_byte((value & 0xFFU).to_byte())
  buf.write_byte(((value >> 8) & 0xFFU).to_byte())
  buf.write_byte(((value >> 16) & 0xFFU).to_byte())
  buf.write_byte(((value >> 24) & 0xFFU).to_byte())
}

///|
/// 包内偏移/长度都是 u32 口径:超过这个值的包本来就会被 `ZIP_MAX_BYTES` 拒掉。
fn zip_u32(value : Int64) -> UInt32 {
  value.to_int().reinterpret_as_uint()
}

///|
/// CRC-32 查表(IEEE 802.3 多项式,与 Node `src/zip.ts` 同表)。
fn zip_crc_table() -> FixedArray[UInt32] {
  let table : FixedArray[UInt32] = FixedArray::make(256, 0U)
  for i in 0..<256 {
    let mut c : UInt32 = i.reinterpret_as_uint()
    for _ in 0..<8 {
      c = if (c & 1U) != 0U { 0xEDB88320U ^ (c >> 1) } else { c >> 1 }
    }
    table[i] = c
  }
  table
}

///|
/// 增量 CRC-32:入参是「未取反」的中间值,首块传 0xFFFFFFFF,末块再取反。
/// 逐字节查表(不是逐字节 8 位循环):100MB 的包也只多几十毫秒。
fn zip_crc_update(
  crc : UInt32,
  data : Bytes,
  table : FixedArray[UInt32],
) -> UInt32 {
  let mut c = crc
  for i in 0..<data.length() {
    // Byte 是有符号的:先 `& 0xFF` 再当索引,否则 b'\xFF' 会变成 0xFFFFFFFF。
    let index = ((c ^ data[i].to_uint()) & 0xFFU).reinterpret_as_int()
    c = table[index] ^ (c >> 8)
  }
  c
}

///|
/// 本机当前时间 → (年, 月, 日, 时, 分, 秒)。取不到本地时区时退回 UTC:
/// ZIP 的时间戳只是「解压后看起来对不对」,不该让打包因此失败。
fn zip_now_parts() -> (Int, Int, Int, Int, Int, Int) {
  let zone = @time.local_zone() catch { _ => @time.utc_zone }
  let zdt = @time.unix(now_ms() / 1000L, zone~) catch {
    _ => return (1980, 1, 1, 0, 0, 0)
  }
  (zdt.year(), zdt.month(), zdt.day(), zdt.hour(), zdt.minute(), zdt.second())
}

///|
/// MS-DOS 时间戳:ZIP 的老格式只有它,秒的精度是 2 秒。
fn zip_dos_stamp() -> (Int, Int) {
  let (year, month, day, hour, minute, second) = zip_now_parts()
  let y = if year < 1980 { 1980 } else { year }
  ((hour << 11) | (minute << 5) | (second / 2), ((y - 1980) << 9) | (month << 5) | day)
}

///|
fn zip_pad2(value : Int) -> String {
  if value < 10 {
    "0\{value}"
  } else {
    "\{value}"
  }
}

///|
fn zip_pad3(value : Int) -> String {
  if value < 10 {
    "00\{value}"
  } else if value < 100 {
    "0\{value}"
  } else {
    "\{value}"
  }
}

///|
/// 包内只放同级文件名:`../` 或 `a/b` 这种路径要么是调用方出错,要么是攻击。
/// 重名(不区分大小写)按 Node 的规则加 ` (n)`,清单与包内名一一对应。
fn zip_entry_name(raw : String, used : Map[String, Bool]) -> String {
  let sb = StringBuilder()
  let mut last_sep = false
  for ch in raw {
    if ch == '/' || ch == '\\' {
      if !last_sep {
        sb.write_char('_')
      }
      last_sep = true
    } else {
      sb.write_char(ch)
      last_sep = false
    }
  }
  let flat = sb.to_string().trim().to_owned()
  let base = if flat == "" { "file" } else { flat }
  let mut name = base
  let mut n = 1
  while used.contains(name.to_lower()) {
    let (stem, ext) = split_extension(base)
    name = "\{stem} (\{n})\{ext}"
    n += 1
  }
  used.set(name.to_lower(), true)
  name
}

///|
/// 把一个源文件的内容接在本地头之后:边读边算 CRC,内存恒定 256KB。
/// 源文件在读取过程中变短/变长直接报错,而不是产出一个损坏的包 ——
/// 「看起来发出去了,对方解压报错」比当场失败难查得多。
async fn zip_append_file(
  sink : ZipSink,
  entry : ZipEntry,
  table : FixedArray[UInt32],
) -> UInt32 raise {
  let source = @fs.open(entry.path, mode=ReadOnly)
  errdefer source.close()
  let mut crc : UInt32 = 0xFFFFFFFFU
  let mut written : Int64 = 0L
  while true {
    let chunk : Bytes? = source.read_some(max_len=ZIP_READ_BUF)
    match chunk {
      Some(data) =>
        if data.length() == 0 {
          break
        } else {
          crc = zip_crc_update(crc, data, table)
          written += data.length().to_int64()
          sink.put(data)
        }
      None => break
    }
  }
  if written != entry.size {
    raise Failure(
      "打包时源文件大小变了:\{entry.name}(\{entry.size} → \{written} 字节)",
    )
  }
  source.close()
  crc ^ 0xFFFFFFFFU
}

///|
/// 真正写包的那一段:抛错由外层统一转成 `Result` 并清掉半截产物。
async fn zip_write_body(
  dest : String,
  entries : Array[ZipEntry],
) -> ZipResult raise {
  let file = @fs.create(dest, allow_existing=false)
  errdefer file.close()
  let sink = ZipSink::new(file)
  let table = zip_crc_table()
  let (time, date) = zip_dos_stamp()
  let used : Map[String, Bool] = Map([])
  /// 中央目录:每个条目一条 46 字节记录 + 名字,最后整段写出。
  let central : Array[Bytes] = []
  for entry in entries {
    let name = zip_entry_name(entry.name, used)
    let name_bytes = @utf8.encode(name)
    let local_offset = sink.offset
    // 本地头 30 字节定长:标志位让 CRC 与长度改写在数据之后(数据描述符),
    // 这六个字段留 0 —— 解压器只认偏移,不认「是不是真的 0」以外的任何语义。
    let lhead = @buffer.Buffer(capacity=30)
    zip_put_u32(lhead, ZIP_LOCAL_SIG)
    zip_put_u16(lhead, 20) // 需要 2.0 才能解
    zip_put_u16(lhead, ZIP_FLAGS)
    zip_put_u16(lhead, 0) // store(不压缩)
    zip_put_u16(lhead, time)
    zip_put_u16(lhead, date)
    zip_put_zero16(lhead, 12) // CRC / 压缩后大小 / 原始大小
    zip_put_u16(lhead, name_bytes.length())
    zip_put_zero16(lhead, 2) // extra 长度
    sink.put(lhead.to_bytes())
    sink.put(name_bytes)
    let crc = zip_append_file(sink, entry, table)
    let written = entry.size
    let descriptor = @buffer.Buffer(capacity=16)
    zip_put_u32(descriptor, ZIP_DESCRIPTOR_SIG)
    zip_put_u32(descriptor, crc)
    zip_put_u32(descriptor, zip_u32(written))
    zip_put_u32(descriptor, zip_u32(written))
    sink.put(descriptor.to_bytes())
    // 中央目录 46 字节定长记录 + 名字。
    let record = @buffer.Buffer(capacity=64)
    zip_put_u32(record, ZIP_CENTRAL_SIG)
    zip_put_u16(record, 20) // version made by
    zip_put_u16(record, 20) // version needed
    zip_put_u16(record, ZIP_FLAGS)
    zip_put_u16(record, 0) // store
    zip_put_u16(record, time)
    zip_put_u16(record, date)
    zip_put_u32(record, crc)
    zip_put_u32(record, zip_u32(written))
    zip_put_u32(record, zip_u32(written))
    zip_put_u16(record, name_bytes.length())
    zip_put_zero16(record, 8) // extra / comment / 盘号 / 内部属性
    zip_put_u32(record, 0U) // 外部属性
    zip_put_u32(record, zip_u32(local_offset))
    central.push(record.to_bytes())
    central.push(name_bytes)
  }
  let cd_offset = sink.offset
  let mut cd_size : Int64 = 0L
  for part in central {
    sink.put(part)
    cd_size += part.length().to_int64()
  }
  let eocd = @buffer.Buffer(capacity=22)
  zip_put_u32(eocd, ZIP_EOCD_SIG)
  zip_put_zero16(eocd, 4) // 本盘号 / 中央目录所在盘
  zip_put_u16(eocd, entries.length())
  zip_put_u16(eocd, entries.length())
  zip_put_u32(eocd, zip_u32(cd_size))
  zip_put_u32(eocd, zip_u32(cd_offset))
  zip_put_zero16(eocd, 2) // 注释长度
  sink.put(eocd.to_bytes())
  let size = sink.offset
  let sha256 = sink.hash.hex()
  file.close()
  { size, sha256 }
}

///|
/// 写一个 store 模式的 zip,返回包大小与整包 sha256。
/// 失败时清掉半截产物:留一个坏包在 `.tmp` 里只会误导下一次排查。
pub async fn write_zip(
  dest : String,
  entries : Array[ZipEntry],
) -> Result[ZipResult, String] {
  let outcome : Result[ZipResult, String] = try {
    Ok(zip_write_body(dest, entries))
  } catch {
    e => Err("\{e}")
  }
  match outcome {
    Ok(result) => Ok(result)
    Err(message) => {
      @fs.remove(dest) catch {
        _ => ()
      }
      Err(message)
    }
  }
}

/// 打包暂存区
/// ----------

///|
/// 暂存根目录就是直发自己的 `<configDir>/inbox/.tmp`,与单文件上传同一处。
pub fn zip_batch_dir(root : String, batch : String) -> String {
  join_path(root, "zip-\{batch}")
}

///|
/// 某个暂存槽的落盘路径(打包入口按清单逐个取;清单读取时已过槽名校验,
/// 路径穿越进不来)。
pub fn zip_stage_file_path(root : String, batch : String, file : String) -> String {
  join_path(zip_batch_dir(root, batch), file)
}

///|
/// 槽名合法性:`000.dat` 这种三段数字 + `.dat`。清单可能被旧版本或人手改过,
/// 不能无条件相信里面的文件名。
fn zip_is_slot(file : String) -> Bool {
  if file.length() != 7 || !file.has_suffix(".dat") {
    return false
  }
  for i in 0..<3 {
    let ch = file[i]
    if ch < '0' || ch > '9' {
      return false
    }
  }
  true
}

///|
/// 读一批暂存清单(按上传顺序)。清单坏了就当空批:调用方会回 404,
/// 比拿半份清单打出一个缺文件的包好。
async fn zip_read_manifest(dir : String) -> Array[ZipStageEntry] {
  let raw = @fs.read_file(join_path(dir, "manifest.json")) catch {
    _ => return []
  }
  let body = @json.parse(raw.text()) catch { _ => return [] }
  let rows = match body {
    Object(obj) =>
      match obj.get("entries") {
        Some(Array(items)) => items
        _ => return []
      }
    _ => return []
  }
  let out : Array[ZipStageEntry] = []
  for row in rows {
    match row {
      Object(fields) => {
        let name = match fields.get("name") {
          Some(String(value)) => value
          _ => continue
        }
        let file = match fields.get("file") {
          Some(String(value)) => value
          _ => continue
        }
        let size = match fields.get("size") {
          Some(Number(value, ..)) => value.to_int64()
          _ => continue
        }
        if !zip_is_slot(file) || size <= 0L {
          continue
        }
        out.push({ name, file, size })
      }
      _ => ()
    }
  }
  out
}

///|
async fn zip_write_manifest(dir : String, entries : Array[ZipStageEntry]) -> Unit {
  let rows : Array[Json] = []
  for entry in entries {
    let row : Map[String, Json] = Map([])
    row.set("name", Json::string(entry.name))
    row.set("file", Json::string(entry.file))
    row.set("size", Json::number(entry.size.to_double()))
    rows.push(Json::object(row))
  }
  let root : Map[String, Json] = Map([])
  root.set("entries", Json::array(rows))
  @fs.write_file(
    join_path(dir, "manifest.json"),
    Json::object(root).stringify(),
  ) catch {
    _ => ()
  }
}

///|
/// 清掉上次没打完的暂存目录:只删真被遗弃的(超过保鲜期),正在传的别动。
pub async fn zip_sweep_staging(root : String) -> Unit {
  let names = @fs.readdir(root, include_hidden=false, sort=false) catch {
    _ => return
  }
  let now = now_ms()
  for name in names {
    if !name.has_prefix("zip-") {
      continue
    }
    let path = join_path(root, name)
    let (sec, _) = @fs.mtime(path) catch { _ => continue }
    if now - sec * 1000L > ZIP_STAGE_TTL_MS {
      @fs.rmdir(path, recursive=true) catch {
        _ => ()
      }
    }
  }
}

///|
/// 把一个**已落盘**的上传文件放进批次目录,返回这一批当前累计的文件数。
/// 文件已经在同一个 `.tmp` 下,优先 `rename` —— 挪个位置不该再抄一遍 10GB;
/// 跨设备或句柄占用时 rename 会失败,那时才退回复制。
pub async fn zip_stage_put(
  root : String,
  batch : String,
  name : String,
  size : Int64,
  source : String,
) -> Result[Int, String] {
  zip_sweep_staging(root)
  let dir = zip_batch_dir(root, batch)
  @fs.mkdir(dir, recursive=true, allow_exist=true) catch {
    e => return Err("暂存目录创建失败:\{e}")
  }
  let entries = zip_read_manifest(dir)
  // 槽位取现有最大值 +1:清单被清过但 .dat 还在时也不会互相覆盖。
  let mut next = 0
  for entry in entries {
    let num = @string.parse_int(entry.file[:3]) catch { _ => -1 }
    if num >= next {
      next = num + 1
    }
  }
  let slot = "\{zip_pad3(next)}.dat"
  let dest = join_path(dir, slot)
  let renamed = try {
    @fs.rename(source, dest)
    true
  } catch {
    _ => false
  }
  if !renamed {
    let copied = try {
      copy_file_stream(source, dest)
      true
    } catch {
      e => return Err("暂存文件挪入批次目录失败:\{e}")
    }
    if copied {
      @fs.remove(source) catch {
        _ => ()
      }
    }
  }
  entries.push({ name, file: slot, size })
  zip_write_manifest(dir, entries)
  Ok(entries.length())
}

///|
/// 读一批暂存清单(按上传顺序)。
pub async fn zip_stage_entries(
  root : String,
  batch : String,
) -> Array[ZipStageEntry] {
  zip_read_manifest(zip_batch_dir(root, batch))
}

///|
/// 丢弃一批暂存(打包成功后源文件已经进包,留着只是占地)。
pub async fn zip_stage_drop(root : String, batch : String) -> Unit {
  @fs.rmdir(zip_batch_dir(root, batch), recursive=true) catch {
    _ => ()
  }
}

///|
/// 包名:去掉路径分隔符,补 `.zip` 后缀,空则给个按本机时间的默认名。
pub fn zip_archive_name(raw : String?) -> String {
  let (year, month, day, hour, minute, _) = zip_now_parts()
  let fallback = "打包-\{year}\{zip_pad2(month)}\{zip_pad2(day)}-\{zip_pad2(hour)}\{zip_pad2(minute)}"
  let text = match raw {
    Some(value) => value
    None => ""
  }
  let sb = StringBuilder()
  let mut count = 0
  for ch in text {
    if count >= 120 {
      break
    }
    count += 1
    if ch == '/' || ch == '\\' {
      sb.write_char('_')
    } else {
      sb.write_char(ch)
    }
  }
  let trimmed = sb.to_string().trim().to_owned()
  let name = if trimmed == "" { fallback } else { trimmed }
  if name.to_lower().has_suffix(".zip") {
    name
  } else {
    "\{name}.zip"
  }
}
