///|
/// 单实例互斥(对齐 Node `src/daemon.ts` 与 Rust `syncx-cli/src/daemon.rs`)。
///
/// 三个后端**共用同一份数据目录**(同一 config.json、同一 SQLite 索引、同一
/// 索引库文件名),同时跑两个 = 两边各自扫描、各自写索引,库会互相覆盖 ——
/// 这是「换后端」这个卖点唯一的硬前提。互斥载体就是 `<configDir>/syncx.pid`:
/// 启动前问一句「这个目录现在归谁」,已在跑就拒绝启动并**指明对方身份**,
/// 让用户知道该敲 `syncx stop` / `syncx-rs stop` / `syncx-mb stop` 哪一条。
///
/// 判定口径与另两端逐条一致(ADR-0025 §1):
///   1. 文件不存在            → 没人,继续启动;
///   2. 解析失败 / 无 `pid`   → 陈旧锁,继续启动(残缺文件不阻塞启动);
///   3. `pid` 对应进程已退    → 陈旧锁,继续启动;
///   4. 进程存活              → 拒绝启动,退出码 1。
///
/// 不引入 flock:Windows 与 NFS 上语义不一,而「pid + 探活」已经够用,且与
/// 另两端的历史行为对得上。已知残余风险(ADR 已接受、不扩大):`kill -9` 后
/// pid 文件残留,恰好该 PID 被系统复用给无关进程时会被误判为「有后端在跑」。
///
/// 与另两端的一处**有意差异**:本后端把占用检查放在**打开索引库之前**做预检,
/// 而 Node/Rust 目前只在控制端口 bind 失败时报出占用者(它们没有预检)。
/// MoonBit 必须先预检 —— 它的 `@api.serve` 在 bind 失败时只是打印一行然后
/// 返回,不预检就会「静默退出码 0」,既没互斥也没报错。

///|
/// pid 文件名(三端同名,别改 —— 改了就是「另一个后端看不到占用」)。
pub const PID_FILE : String = "syncx.pid"

///|
/// 本后端写进 `backend` 字段的名字。另两端据此决定报错文案里的 stop 命令。
pub const BACKEND : String = "moonbit"

///|
/// pid 文件内容。字段名与 Node/Rust 逐字一致(`pid` / `controlPort` /
/// `backend` / `version`),换后端不换口径。
///
/// 全部可选且解析宽容:残缺文件按「没这个字段」处理,不整份拒绝 —— 陈旧锁
/// 判定还要靠 `pid`,一个多出来的未知字段不该让目录变成「打不开」。
#derive(Debug, Eq)
pub(all) struct PidRecord {
  pid : Int32?
  control_port : Int32?
  backend : String?
  version : String?
}

///|
/// 编码成 pid 文件内容。只写四个键(与 Node `JSON.stringify` 的顺序一致,
/// 便于人工 `cat` 对照);缺省字段不写键。
pub fn PidRecord::to_json(self : PidRecord) -> Json {
  let map : Map[String, Json] = Map([])
  match self.pid {
    Some(v) => map.set("pid", Json::number(v.to_double()))
    None => ()
  }
  match self.control_port {
    Some(v) => map.set("controlPort", Json::number(v.to_double()))
    None => ()
  }
  match self.backend {
    Some(v) => map.set("backend", Json::string(v))
    None => ()
  }
  match self.version {
    Some(v) => map.set("version", Json::string(v))
    None => ()
  }
  Json::object(map)
}

///|
/// 解析 pid 文件内容。非对象 / 字段类型不对一律降级成 `None`,不抛错:
/// 这个函数服务于「启动前先问一句」,它不该成为启动失败的新原因。
pub fn PidRecord::from_json(json : Json) -> PidRecord {
  match json {
    Object(o) => {
      let pid = match o.get("pid") {
        Some(Number(n, ..)) => Some(n.to_int())
        _ => None
      }
      let control_port = match o.get("controlPort") {
        Some(Number(n, ..)) => Some(n.to_int())
        _ => None
      }
      let backend = match o.get("backend") {
        Some(String(s)) => Some(s)
        _ => None
      }
      let version = match o.get("version") {
        Some(String(s)) => Some(s)
        _ => None
      }
      { pid, control_port, backend, version }
    }
    _ => { pid: None, control_port: None, backend: None, version: None }
  }
}

///|
/// 后端身份 → 该敲的停止命令;`None` = 那个后端**没有** stop 子命令。
///
/// `node` 是缺省值(本字段引入前只有 Node 实现,那时的 pid 文件里没有
/// `backend`,判成 node 是对的)。MoonBit 后端目前只有 `start`(`stop` 会回
/// 「尚未实现」),所以这里必须给 `None` 而不是编一条用户敲了会报错的命令。
pub fn backend_stop_hint(backend : String?) -> String? {
  match backend {
    Some(b) =>
      if b == "rust" {
        Some("syncx-rs stop")
      } else if b == BACKEND {
        None
      } else {
        Some("syncx stop")
      }
    None => Some("syncx stop")
  }
}

///|
/// 把「这个数据目录正被谁占着」渲染成一句可执行的中文提示;没人占用返回 `None`。
///
/// `alive` 由调用方注入(生产是 C FFI 的 `kill(pid, 0)`,测试是假的探活表)——
/// 判定逻辑是这里唯一值得测的东西,不该被「真的去杀个进程」绑架。
///
/// 文案与 Node/Rust 逐字一致(用户在不同后端下看到同一句话):
/// `backend=rust, pid=12345, version=0.5.0;请先执行 `syncx-rs stop` 再启动本版本`
pub fn describe_pid_holder(
  record : PidRecord?,
  alive : (Int32) -> Bool,
) -> String? {
  let record = match record {
    Some(r) => r
    None => return None
  }
  let pid = match record.pid {
    Some(p) => p
    None => return None
  }
  if !alive(pid) {
    return None
  }
  // 缺省 backend 显示成 node(与 backend_stop_hint 的缺省同源)
  let backend = match record.backend {
    Some(b) => b
    None => "node"
  }
  let ver = match record.version {
    Some(v) => ", version=\{v}"
    None => ""
  }
  // 有 stop 子命令就指向命令;没有(MoonBit 后端)就给出「怎么结束它」——
  // 编一条不存在的命令只会让用户白敲一次、报「尚未实现」。
  let tail = match backend_stop_hint(record.backend) {
    Some(cmd) => "请先执行 `\{cmd}` 再启动本版本"
    None => "请先结束该进程(在它所在终端按 Ctrl-C,或执行 `kill \{pid}`)再启动本版本"
  }
  Some("backend=\{backend}, pid=\{pid}\{ver};\{tail}")
}

///|
/// 探 `host:port` 上有没有人在监听:0 = 空闲,1 = 占用,-1 = 未知。
///
/// 语义与取舍见 port_probe.c 头注释(用 connect 而不是 bind 试)。启动编排用它
/// 在一切初始化之前挡掉「控制端口被占」—— 那种情况下 `@api.serve` 的 bind 会
/// 静默挂住,而这是唯一一个能在挂住之前问出来的地方。
pub fn probe_port(host : String, port : Int32) -> Int32 {
  let bytes = @utf8.encode(host)
  c_probe_port(bytes, bytes.length(), port)
}

///|
/// pid 文件路径(configDir 内的固定文件名)。
pub fn pid_file_path(config_dir : String) -> String {
  "\{config_dir}/\{PID_FILE}"
}

///|
/// 读 pid 文件。缺失 / 读失败 / 解析失败都返回 `None` —— 调用方据此判「陈旧锁,
/// 继续启动」,与 `syncx status` 的 stale 分支同口径。
pub async fn read_pid_record(config_dir : String) -> PidRecord? {
  let path = pid_file_path(config_dir)
  let exists = @fs.exists(path) catch { _ => false }
  if !exists {
    return None
  }
  let text = @utf8.decode_lossy(@fs.read_file(path).binary()) catch {
    _ => return None
  }
  let trimmed = text.trim()
  if trimmed == "" {
    return None
  }
  let parsed = try {
    @json.parse(trimmed)
  } catch {
    _ => return None
  }
  Some(PidRecord::from_json(parsed))
}

///|
/// 当前占用者的中文提示(生产入口)。读不到 / 进程已退都算没人。
pub async fn pid_holder(config_dir : String) -> String? {
  describe_pid_holder(read_pid_record(config_dir), pid => {
    c_is_process_alive(pid) != 0
  })
}

///|
/// 写 pid 记录(0600:里面只有 pid 与端口,但没有理由让同机其他用户读)。
///
/// 失败只告警不抛错:pid 文件是给 `stop` 用的便利信息,写不进去最多让
/// `syncx stop` 退化成发信号,不该拖垮启动(与 Node/Rust 同取舍)。
pub async fn write_pid_record(config_dir : String, record : PidRecord) -> Unit {
  let path = pid_file_path(config_dir)
  @fs.write_file(path, record.to_json().stringify(), permission=0o600) catch {
    e => {
      @log.warn("pid 文件写入失败(将退化为按信号停止): {Detail}", [
        Json::string(@debug.to_string(e)),
      ])
      return
    }
  }
}

///|
/// 删除 pid 文件(优雅退出)。已不存在 / 删不掉都不算错:残留文件会被下一次
/// 启动的探活判成陈旧锁,只是让 `syncx stop` 多打一行 stale 提示。
pub async fn remove_pid_file(config_dir : String) -> Unit {
  let path = pid_file_path(config_dir)
  @fs.remove(path) catch { _ => () }
}
