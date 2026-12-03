/// 同步周报(对齐 Node `src/report.ts` / Rust `syncx-api/src/report.rs`):
/// 把各目录的历史记录聚合成「近 7 个自然日」的汇总,供 Web UI 一次取回。
/// 纯读、无副作用;流量字节不在口径内(流量账本是内存态、daemon 重启即清零,
/// 拿不到可信的 7 天累计,所以周报只谈**条数**)。
///
/// 与另两个后端同口径的细节都集中在 `weekly_report` 里:
///  * 窗口是「今天往前 6 个自然日的 00:00」起 —— 用**本地时区**切日,不是 7×24 小时;
///    时区解析失败退 UTC(窗口最多挪几小时,不会让周报整个不可用);
///  * `days` 恒为 7 项,没有事件的日期也占位(前端直接画柱);
///  * 目录哪怕 0 条也出现在列表里(「谁没动」和「谁动了」一样有信息量);
///  * `drift` 检出不是一次文件变更,不进趋势 —— 否则审计间隔一变,柱图就跟着抖;
///  * 截断判定看**该目录最早一条记录**是否已贴到窗口首日(贴着就说明可能已被
///    保留上限裁过)。这是三端一致的口径,别按直觉改成「只看窗口内」。
///
/// 本地时区在这一层(而不是 api 层)解析:`api` 包刻意不带时区依赖,日历那边
/// 也是同一个取舍(见 `api/calendar.mbt` 的 `current_year_utc`)。

///|
/// 统计窗口:自然日粒度、含今天的最近 7 天。
pub const REPORT_WINDOW_DAYS : Int32 = 7

///|
/// 冲突明细最多回传条数(周报看趋势,明细只是入口;完整列表在冲突页)。
const MAX_CONFLICT_ITEMS : Int32 = 50

///|
const DAY_MS : Int64 = 86_400_000L

///|
/// 两位补零(月份/日期)。
fn pad2(n : Int32) -> String {
  if n < 10 {
    "0\{n}"
  } else {
    "\{n}"
  }
}

///|
/// 毫秒时间戳 → 指定时区下的日期键 `YYYY-MM-DD`。解析失败返回空串
/// (与 Rust `day_key` 同口径;这种日子的事件只会漏进趋势,不会让整份报告失败)。
pub fn report_day_key(ts : Int64, zone : @time.Zone) -> String {
  let zdt = @time.unix(ts / 1000L, zone~) catch { _ => return "" }
  "\{zdt.year()}-\{pad2(zdt.month())}-\{pad2(zdt.day())}"
}

///|
/// 该时刻已过当天的多少秒(时区相关的兜底计算用)。
fn seconds_into_day(zdt : @time.ZonedDateTime) -> Int64 {
  zdt.hour().to_int64() * 3600L +
  zdt.minute().to_int64() * 60L +
  zdt.second().to_int64()
}

///|
/// 指定时区下「今天 00:00」的毫秒时间戳(Node 用 `setHours(0,0,0,0)`,
/// 这里是同一件事)。少数时区把夏令时切换放在午夜(0 点不存在),
/// 此时退回「当前时刻减去当天已过秒数」—— 当日切分仍成立,只是边界差一小时。
fn report_start_of_today(now : Int64, zone : @time.Zone) -> Int64 {
  let zdt = @time.unix(now / 1000L, zone~) catch {
    _ => return now - now % DAY_MS
  }
  let midnight = @time.date_time(
    zdt.year(),
    zdt.month(),
    zdt.day(),
    hour=0,
    minute=0,
    zone~,
  ) catch {
    _ => return now - seconds_into_day(zdt) * 1000L
  }
  midnight.to_unix_second() * 1000L
}

///|
/// 一个目录(或一天)在窗口内的计数。字段名 `del` 而不是 `delete`,
/// 上线 JSON 的键仍是 `delete`。
priv struct ReportRow {
  mut add : Int32
  mut update : Int32
  mut del : Int32
  mut conflict : Int32
  mut total : Int32
}

///|
fn ReportRow::empty() -> ReportRow {
  { add: 0, update: 0, del: 0, conflict: 0, total: 0 }
}

///|
/// 计一条。未知动作(含 `drift`)直接忽略,连 total 都不加 —— 与 Rust
/// `FolderRow::bump` 的 `_ => return` 同口径。
fn ReportRow::bump(self : ReportRow, action : String) -> Unit {
  if action == "add" {
    self.add = self.add + 1
  } else if action == "update" {
    self.update = self.update + 1
  } else if action == "delete" {
    self.del = self.del + 1
  } else if action == "conflict" {
    self.conflict = self.conflict + 1
  } else {
    return
  }
  self.total = self.total + 1
}

///|
fn ReportRow::to_json(self : ReportRow, id : String, path : String) -> Json {
  let map : Map[String, Json] = Map([])
  map.set("id", Json::string(id))
  map.set("path", Json::string(path))
  self.put_counts(map)
  Json::object(map)
}

///|
/// 把四个**动作计数**写进 map(`add`/`update`/`delete`/`conflict`)。
/// 逐日格子只用这四项 —— 与 Node/Rust 的 `days` 元素同形(`total` 只出现在
/// `folders` 行与 `totals` 里,多一个键就与另两端「同形」的说法不符了)。
fn ReportRow::put_actions(self : ReportRow, map : Map[String, Json]) -> Unit {
  map.set("add", Json::number(self.add.to_double()))
  map.set("update", Json::number(self.update.to_double()))
  map.set("delete", Json::number(self.del.to_double()))
  map.set("conflict", Json::number(self.conflict.to_double()))
}

///|
/// 把五个计数写进 map(`add`/`update`/`delete`/`conflict`/`total`)。
fn ReportRow::put_counts(self : ReportRow, map : Map[String, Json]) -> Unit {
  self.put_actions(map)
  map.set("total", Json::number(self.total.to_double()))
}

///|
/// 一个目录的汇总行 + 原序(平手时保持配置顺序,与 Node/Rust 的稳定排序一致)。
priv struct FolderBucket {
  id : String
  path : String
  row : ReportRow
  order : Int32
}

///|
/// 逐字符字典序比较器(sort_by 用,-1/0/1)。core 的 String `<` 是 shortlex
/// (先比长度),会把设备 ID 的次序打乱;`api/versions.mbt` 的 `cmp_text`
/// 是同一条理由下的同实现(两包互不可见,各留一份)。
fn cmp_text(a : String, b : String) -> Int32 {
  let ca = a.to_array()
  let cb = b.to_array()
  let n = if ca.length() < cb.length() { ca.length() } else { cb.length() }
  for i in 0..<n {
    let x = ca[i]
    let y = cb[i]
    if x != y {
      return if x < y { -1 } else { 1 }
    }
  }
  if ca.length() < cb.length() {
    -1
  } else if ca.length() > cb.length() {
    1
  } else {
    0
  }
}

///|
/// 本机时区(解析失败退 UTC)。每次调用读一次 OS 数据 —— 周报是低频人工入口,
/// 不值得为它维护一份时区缓存(actor 里那份缓存是给高频扫描路径用的)。
pub fn report_zone() -> @time.Zone {
  @time.local_zone() catch { _ => @time.utc_zone }
}

///|
/// 纯聚合:给定「目录 → 该目录全部保留事件」与基准时刻,产出周报 JSON。
/// 拆成纯函数是为了可测:采集入口 `collect_weekly_report` 只负责喂数据。
pub fn weekly_report(
  folders : Array[(String, String, Array[HistoryRecord])],
  now : Int64,
  zone : @time.Zone,
) -> Json {
  let from_ts = report_start_of_today(now, zone) -
    (REPORT_WINDOW_DAYS.to_int64() - 1L) * DAY_MS
  // 先铺 7 个空格子(旧→新),再往里累加
  let days : Array[String] = []
  let day_rows : Array[ReportRow] = []
  let mut slot = 0
  while slot < REPORT_WINDOW_DAYS {
    days.push(report_day_key(from_ts + slot.to_int64() * DAY_MS, zone))
    day_rows.push(ReportRow::empty())
    slot = slot + 1
  }
  let buckets : Array[FolderBucket] = []
  let devices : Array[(String, Int32)] = []
  // 冲突明细带插入序,排序时按「时间倒序、同刻按插入序」—— 与两端稳定排序一致
  let conflicts : Array[(Int64, Int32, Json)] = []
  let totals = ReportRow::empty()
  let mut truncated = false
  let mut order = 0
  let mut seq = 0
  for entry in folders {
    let (id, path, events) = entry
    let row = ReportRow::empty()
    let mut oldest : Int64? = None
    for event in events {
      oldest = match oldest {
        Some(current) => Some(if event.ts < current { event.ts } else { current })
        None => Some(event.ts)
      }
      if event.ts < from_ts {
        continue
      }
      if event.action == "drift" {
        continue
      }
      row.bump(event.action)
      let key = report_day_key(event.ts, zone)
      // 7 格以内的线性查找比建 Map 便宜(窗口恒为 7)
      let mut index = 0
      let mut hit = -1
      while index < REPORT_WINDOW_DAYS {
        if days[index] == key {
          hit = index
          break
        }
        index = index + 1
      }
      if hit >= 0 {
        day_rows[hit].bump(event.action)
      }
      if event.action == "conflict" {
        let item : Map[String, Json] = Map([])
        item.set("ts", Json::number(event.ts.to_double()))
        item.set("folderPath", Json::string(path))
        item.set("path", Json::string(event.path))
        match event.device_id {
          Some(device) => item.set("deviceId", Json::string(device))
          None => ()
        }
        conflicts.push((event.ts, seq, Json::object(item)))
        seq = seq + 1
      }
      match event.direction {
        "remote" =>
          match event.device_id {
            Some(device) => {
              let mut found = false
              let mut i = 0
              while i < devices.length() {
                if devices[i].0 == device {
                  devices[i] = (device, devices[i].1 + 1)
                  found = true
                  break
                }
                i = i + 1
              }
              if !found {
                devices.push((device, 1))
              }
            }
            None => ()
          }
        _ => ()
      }
    }
    // 最早记录已贴到窗口首日 → 窗口内的量可能已被保留上限裁掉过
    match oldest {
      Some(ts) =>
        if ts <= from_ts + DAY_MS {
          truncated = true
        }
      None => ()
    }
    totals.add = totals.add + row.add
    totals.update = totals.update + row.update
    totals.del = totals.del + row.del
    totals.conflict = totals.conflict + row.conflict
    totals.total = totals.total + row.total
    buckets.push({ id, path, row, order })
    order = order + 1
  }
  conflicts.sort_by(fn(a, b) {
    if a.0 > b.0 {
      -1
    } else if a.0 < b.0 {
      1
    } else {
      a.1 - b.1
    }
  })
  // 目录按 total 降序;平手保持配置顺序
  buckets.sort_by(fn(a, b) {
    if a.row.total > b.row.total {
      -1
    } else if a.row.total < b.row.total {
      1
    } else {
      a.order - b.order
    }
  })
  // 对端活跃度按条数降序;平手按设备 ID 升序(确定性排序,刷新不抖)
  devices.sort_by(fn(a, b) {
    if a.1 > b.1 {
      -1
    } else if a.1 < b.1 {
      1
    } else {
      cmp_text(a.0, b.0)
    }
  })
  let day_list : Array[Json] = []
  let mut i = 0
  while i < REPORT_WINDOW_DAYS {
    let entry : Map[String, Json] = Map([])
    entry.set("day", Json::string(days[i]))
    day_rows[i].put_actions(entry)
    day_list.push(Json::object(entry))
    i = i + 1
  }
  let folder_list : Array[Json] = []
  for bucket in buckets {
    folder_list.push(bucket.row.to_json(bucket.id, bucket.path))
  }
  let device_list : Array[Json] = []
  for entry in devices {
    let item : Map[String, Json] = Map([])
    item.set("deviceId", Json::string(entry.0))
    item.set("count", Json::number(entry.1.to_double()))
    device_list.push(Json::object(item))
  }
  let conflict_list : Array[Json] = []
  let mut taken = 0
  for conflict in conflicts {
    if taken >= MAX_CONFLICT_ITEMS {
      break
    }
    conflict_list.push(conflict.2)
    taken = taken + 1
  }
  let out : Map[String, Json] = Map([])
  out.set("fromTs", Json::number(from_ts.to_double()))
  out.set("toTs", Json::number(now.to_double()))
  out.set("days", Json::array(day_list))
  let totals_json : Map[String, Json] = Map([])
  totals.put_counts(totals_json)
  out.set("totals", Json::object(totals_json))
  out.set("folders", Json::array(folder_list))
  out.set("activeDevices", Json::array(device_list))
  out.set("conflicts", Json::array(conflict_list))
  out.set("truncated", Json::boolean(truncated))
  Json::object(out)
}

///|
/// 采集入口:逐目录读**全部保留记录**(上限内),交给纯聚合器。
/// 读的是与 Node/Rust 共用的那份 `<dir>/<目录>.jsonl`,所以换个后端打开周报,
/// 看到的是同一批数据。
pub async fn collect_weekly_report(
  dir : String,
  folders : Array[(String, String)],
  now : Int64,
  max : Int32,
) -> Json {
  let collected : Array[(String, String, Array[HistoryRecord])] = []
  for folder in folders {
    let (id, path) = folder
    collected.push((id, path, history_read(dir, id, max)))
  }
  weekly_report(collected, now, report_zone())
}
