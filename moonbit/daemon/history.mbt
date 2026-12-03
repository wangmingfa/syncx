/// 同步历史(对齐 Node `src/history.ts` / Rust `syncx-api/src/history.rs`):
/// 每目录一份 JSONL,存在 `<configDir>/history/<目录 id 安全化>.jsonl`,一行一条。
///
/// 三个后端**共用同一份数据目录**,所以文件名与字段名必须逐字一致 —— 不一致
/// 就是「换个后端历史全没了」。读侧坏行逐行跳过(一份被截断的 JSONL 不该让
/// 历史页面永远空白),写侧不做攒批定时器:调用方(actor)按命令攒批,命令结束
/// 落盘一次,等价于 Node 的 200ms 攒批但不会在进程被杀时丢掉窗口内的记录。
///
/// 轮转按**文件大小**粗判(每行通常 <512B,阈值 = 保留上限 × 1024 字节),
/// 避免每写一条都整份读一遍数行数(那是 O(n) 读放大,Rust 侧为此付过代价)。
/// 真正的条数上限由读侧截断保证:超过上限的文件在读出来时只保留最近 N 条。

///|
/// 默认保留上限(与 Node `HISTORY_MAX_EVENTS` / Rust `DEFAULT_MAX_EVENTS` 同值;
/// `config.historyMaxEvents` 可覆盖)。
pub const HISTORY_DEFAULT_MAX : Int32 = 2000

///|
/// 一条同步记录。字段对应线上 JSON 的 camelCase 键;可选字段缺省即不写键
/// (与 Node `JSON.stringify` 省略 undefined、Rust `skip_serializing_if` 同效)。
pub(all) struct HistoryRecord {
  ts : Int64
  folder_id : String
  path : String
  /// `add` / `update` / `delete` / `conflict` / `drift`
  action : String
  /// `local`(本机扫描/本地动作)/ `remote`(对端推来)
  direction : String
  /// 对端设备 ID(仅 remote 方向有值)
  device_id : String?
  /// 本次同步耗时(毫秒);只有真有「传输起止」的记录才有值 —— 缺省表示
  /// 「没有耗时可测」,不是「耗时 0」,前端必须区分这两者。
  duration_ms : Int64?
  /// 漂移审计的检出类别(仅 action=drift 有值)
  kind : String?
  /// 漂移审计命中的块下标
  slot : Int32?
  /// 漂移审计的指纹对比证据
  detail : String?
}

///|
/// 构造一条记录(ts 由调用方给,便于测试与按命令批处理时共用同一时刻)。
pub fn make_history(
  ts~ : Int64,
  folder_id~ : String,
  path~ : String,
  action~ : String,
  direction~ : String,
  device_id~ : String? = None,
  duration_ms~ : Int64? = None,
  kind~ : String? = None,
  slot~ : Int32? = None,
  detail~ : String? = None,
) -> HistoryRecord {
  {
    ts,
    folder_id,
    path,
    action,
    direction,
    device_id,
    duration_ms,
    kind,
    slot,
    detail,
  }
}

///|
/// 编码成线上 JSON。键序与 Node/Rust 一致,便于人工对照与 diff。
pub fn HistoryRecord::to_json(self : HistoryRecord) -> Json {
  let map : Map[String, Json] = Map([])
  map.set("ts", Json::number(self.ts.to_double()))
  map.set("folderId", Json::string(self.folder_id))
  map.set("path", Json::string(self.path))
  map.set("action", Json::string(self.action))
  map.set("direction", Json::string(self.direction))
  match self.device_id {
    Some(v) => map.set("deviceId", Json::string(v))
    None => ()
  }
  match self.duration_ms {
    Some(v) => map.set("durationMs", Json::number(v.to_double()))
    None => ()
  }
  match self.kind {
    Some(v) => map.set("kind", Json::string(v))
    None => ()
  }
  match self.slot {
    Some(v) => map.set("slot", Json::number(v.to_double()))
    None => ()
  }
  match self.detail {
    Some(v) => map.set("detail", Json::string(v))
    None => ()
  }
  Json::object(map)
}

///|
/// 解析一行。返回 `None` 表示这行不是一条可用的记录(字段缺失/类型不对),
/// 调用方跳过 —— 只有**整份文件**读不出来才算失败。
pub fn HistoryRecord::from_json(json : Json) -> HistoryRecord? {
  match json {
    Object(o) => {
      let ts = match o.get("ts") {
        Some(Number(n, ..)) => n.to_int64()
        _ => return None
      }
      let folder_id = match o.get("folderId") {
        Some(String(s)) => s
        _ => return None
      }
      let path = match o.get("path") {
        Some(String(s)) => s
        _ => return None
      }
      let action = match o.get("action") {
        Some(String(s)) => s
        _ => return None
      }
      let direction = match o.get("direction") {
        Some(String(s)) => s
        _ => return None
      }
      let device_id = match o.get("deviceId") {
        Some(String(s)) => Some(s)
        _ => None
      }
      let duration_ms = match o.get("durationMs") {
        Some(Number(n, ..)) => Some(n.to_int64())
        _ => None
      }
      let kind = match o.get("kind") {
        Some(String(s)) => Some(s)
        _ => None
      }
      let slot = match o.get("slot") {
        Some(Number(n, ..)) => Some(n.to_int())
        _ => None
      }
      let detail = match o.get("detail") {
        Some(String(s)) => Some(s)
        _ => None
      }
      Some({
        ts,
        folder_id,
        path,
        action,
        direction,
        device_id,
        duration_ms,
        kind,
        slot,
        detail,
      })
    }
    _ => None
  }
}

///|
/// 目录 ID → 文件名:非 `[A-Za-z0-9._-]` 一律换成下划线(Node 同一条正则;
/// 逐**字符**替换,所以一个中文字符只换成一个 `_`,与 Node 的 UTF-16 口径一致)。
pub fn history_file_name(folder_id : String) -> String {
  let mut out = ""
  for ch in folder_id {
    let keep = ch.is_ascii_alphabetic() ||
      ch.is_ascii_digit() ||
      ch == '.' ||
      ch == '_' ||
      ch == '-'
    out = out + (if keep { "\{ch}" } else { "_" })
  }
  out
}

///|
/// 某目录的历史文件完整路径(`<dir>/<文件名>.jsonl`)。
pub fn history_file_path(dir : String, folder_id : String) -> String {
  "\{dir}/\{history_file_name(folder_id)}.jsonl"
}

///|
/// 读某目录的全部记录(行序 = 写入序,最新的在尾部)。超过 `max` 只留最近
/// `max` 条(写侧按文件大小轮转,这里是最终条数闸门)。
///
/// 文件不存在 / 读失败 / 坏行一律不算失败:历史是只读视图,半份数据也比
/// 整页空白有用。
pub async fn history_read(
  dir : String,
  folder_id : String,
  max : Int32,
) -> Array[HistoryRecord] {
  let path = history_file_path(dir, folder_id)
  let exists = @fs.exists(path) catch { _ => false }
  if !exists {
    return []
  }
  let text = @utf8.decode_lossy(@fs.read_file(path).binary()) catch {
    _ => return []
  }
  let out : Array[HistoryRecord] = []
  for raw in text.split("\n") {
    let line = raw.to_owned().trim()
    if line == "" {
      continue
    }
    let parsed = try {
      @json.parse(line)
    } catch {
      _ => continue
    }
    match HistoryRecord::from_json(parsed) {
      Some(rec) => out.push(rec)
      None => ()
    }
  }
  let limit = if max < 1 { 1 } else { max }
  if out.length() > limit {
    return out[out.length() - limit:].to_owned()
  }
  out
}

///|
/// 追加一批记录(同一目录)。失败只丢这一批(记一条 warning),不抛给调用方 ——
/// 历史写不进去不该让同步本身失败。
pub async fn history_append(
  dir : String,
  folder_id : String,
  records : Array[HistoryRecord],
  max : Int32,
) -> Unit {
  if records.length() == 0 {
    return
  }
  @fs.mkdir(dir, recursive=true, allow_exist=true) catch { _ => () }
  let path = history_file_path(dir, folder_id)
  let mut body = ""
  for rec in records {
    body = body + rec.to_json().stringify() + "\n"
  }
  // create_mode 必须显式给 OpenOrCreate:write_file 的缺省是 CreateOrTruncate,
  // 只给 append=true 会先把整个历史文件截断,再"追加"这一批。
  @fs.write_file(path, body, append=true, create_mode=OpenOrCreate) catch {
    e => {
      @log.warn("同步历史写入失败 {Folder}: {Detail}", [
        Json::string(folder_id),
        Json::string(@debug.to_string(e)),
      ])
      return
    }
  }
  // 轮转:超过「保留上限 × 1024 字节」就整份重写最近 max 条。粗判而不是数
  // 行数,是为了不把每次追加都变成一次整文件读。
  let limit = if max < 1 { 1 } else { max }
  let size = @fs.file_size(path) catch { _ => return }
  if size <= limit.to_int64() * 1024L {
    return
  }
  let kept = history_read(dir, folder_id, limit)
  let mut text = ""
  for rec in kept {
    text = text + rec.to_json().stringify() + "\n"
  }
  @fs.write_file(path, text) catch {
    e =>
      @log.warn("同步历史轮转失败 {Folder}: {Detail}", [
        Json::string(folder_id),
        Json::string(@debug.to_string(e)),
      ])
  }
}

///|
/// 清空某目录的历史(文件截断为空)。文件不存在不算失败。
pub async fn history_clear(dir : String, folder_id : String) -> Unit {
  let path = history_file_path(dir, folder_id)
  @fs.write_file(path, "") catch { _ => () }
}

///|
/// 筛选(纯函数):direction / device / action 精确匹配;query 是路径的
/// 不区分大小写子串(与 Node `toLowerCase().includes` 同口径)。
pub fn history_filter(
  records : Array[HistoryRecord],
  direction~ : String = "",
  device_id~ : String = "",
  action~ : String = "",
  query~ : String = "",
) -> Array[HistoryRecord] {
  let out : Array[HistoryRecord] = []
  let needle = query.to_lower()
  for rec in records {
    if direction != "" && rec.direction != direction {
      continue
    }
    if device_id != "" && rec.device_id != Some(device_id) {
      continue
    }
    if action != "" && rec.action != action {
      continue
    }
    if needle != "" && !rec.path.to_lower().contains(needle) {
      continue
    }
    out.push(rec)
  }
  out
}

///|
/// 取最近 `limit` 条并倒序(最新在前)。limit ≤ 0 视为不截断。
pub fn history_page(
  records : Array[HistoryRecord],
  limit : Int32,
) -> Array[HistoryRecord] {
  let n = records.length()
  let take = if limit <= 0 || limit > n { n } else { limit }
  let out : Array[HistoryRecord] = []
  let stop = n - take
  let mut i = n - 1
  while i >= stop {
    out.push(records[i])
    i = i - 1
  }
  out
}
