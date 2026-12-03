///|
/// 单实例互斥的判定逻辑测试。探活用注入的假函数,不依赖本机真进程:
/// 这条逻辑是「两个后端会不会同时写坏索引」的唯一闸门,必须逐条钉死。

///|
/// 构造一条记录(缺省字段显式给 None,便于逐项断言)。
fn pid_rec(
  pid~ : Int32? = None,
  control_port~ : Int32? = None,
  backend~ : String? = None,
  version~ : String? = None,
) -> @cliapp.PidRecord {
  { pid, control_port, backend, version }
}

///|
test "pid: 存活进程按 backend 给出对应停止命令" {
  let alive_all = fn(_pid) { true }
  // rust 持有 → 让用户敲 syncx-rs stop
  let rust = pid_rec(pid=Some(1234), backend=Some("rust"), version=Some("0.6.1"))
  assert_eq(
    @cliapp.describe_pid_holder(Some(rust), alive_all),
    Some(
      "backend=rust, pid=1234, version=0.6.1;请先执行 `syncx-rs stop` 再启动本版本",
    ),
  )
  // moonbit 持有 → 该后端没有 stop 子命令,给出「怎么结束它」而不是一条
  // 敲了会回「尚未实现」的命令
  let mb = pid_rec(pid=Some(42), backend=Some(@cliapp.BACKEND))
  assert_eq(
    @cliapp.describe_pid_holder(Some(mb), alive_all),
    Some(
      "backend=moonbit, pid=42;请先结束该进程(在它所在终端按 Ctrl-C,或执行 `kill 42`)再启动本版本",
    ),
  )
  // 老 pid 文件没有 backend 字段 → 判成 node(那时只有 Node 实现)
  let legacy = pid_rec(pid=Some(7), version=Some("0.4.0"))
  assert_eq(
    @cliapp.describe_pid_holder(Some(legacy), alive_all),
    Some("backend=node, pid=7, version=0.4.0;请先执行 `syncx stop` 再启动本版本"),
  )
}

///|
test "pid: 陈旧锁一律不算占用(不存在/无 pid/进程已退)" {
  let alive_none = fn(_pid) { false }
  // 文件缺失
  assert_eq(@cliapp.describe_pid_holder(None, alive_none), None)
  // 损坏/无 pid 字段
  assert_eq(
    @cliapp.describe_pid_holder(Some(pid_rec(backend=Some("rust"))), fn(_p) {
      true
    }),
    None,
  )
  // pid 对应的进程已经退出
  assert_eq(
    @cliapp.describe_pid_holder(Some(pid_rec(pid=Some(999_999))), alive_none),
    None,
  )
}

///|
test "pid: stop 命令映射" {
  assert_eq(@cliapp.backend_stop_hint(Some("rust")), Some("syncx-rs stop"))
  assert_eq(@cliapp.backend_stop_hint(Some("node")), Some("syncx stop"))
  assert_eq(@cliapp.backend_stop_hint(None), Some("syncx stop"))
  // 未知后端按 node 兜底,不猜
  assert_eq(@cliapp.backend_stop_hint(Some("ocaml")), Some("syncx stop"))
  // 本后端没有 stop 子命令:必须明说「没有」,不能编一条敲了会报错的命令
  assert_eq(@cliapp.backend_stop_hint(Some("moonbit")), None)
}

///|
test "pid: JSON 往返只写四个键,未知字段被忽略" {
  let rec = pid_rec(
    pid=Some(4321),
    control_port=Some(8384),
    backend=Some("moonbit"),
    version=Some("0.6.1"),
  )
  let json = rec.to_json()
  // 键名与 Node/Rust 逐字一致(camelCase 的 controlPort)
  assert_eq(
    json.stringify(),
    "{\"pid\":4321,\"controlPort\":8384,\"backend\":\"moonbit\",\"version\":\"0.6.1\"}",
  )
  let back = @cliapp.PidRecord::from_json(json)
  assert_eq(back.pid, Some(4321))
  assert_eq(back.control_port, Some(8384))
  assert_eq(back.backend, Some("moonbit"))
  assert_eq(back.version, Some("0.6.1"))
  // 缺省字段不写键(与 Node 省略 undefined 同效);多出来的未知字段不影响解析
  let parsed = @json.parse(
    "{\"pid\":9,\"startedAt\":1790000000000,\"hostname\":\"AALQHUYOGA\"}",
  )
  let partial = @cliapp.PidRecord::from_json(parsed)
  assert_eq(partial.pid, Some(9))
  assert_eq(partial.backend, None)
  assert_eq(pid_rec().to_json().stringify(), "{}")
  // 非对象输入降级成全空,不抛错
  let garbage = @cliapp.PidRecord::from_json(Json::string("nope"))
  assert_eq(garbage.pid, None)
}

///|
async test "pid: 落盘 → 读回 → 删除" {
  let dir = @fs.tmpdir(prefix="syncx-pid-") catch {
    e => fail("无法建临时目录:\{e}")
  }
  // 初始:没有 pid 文件 → 没人
  assert_eq(@cliapp.read_pid_record(dir), None)
  @cliapp.write_pid_record(dir, pid_rec(
    pid=Some(4242),
    control_port=Some(8384),
    backend=Some(@cliapp.BACKEND),
    version=Some("0.6.1"),
  ))
  let back = @cliapp.read_pid_record(dir)
  match back {
    Some(r) => {
      assert_eq(r.pid, Some(4242))
      assert_eq(r.control_port, Some(8384))
      assert_eq(r.backend, Some("moonbit"))
    }
    None => fail("写进去的 pid 文件读不回来")
  }
  // 损坏的文件按「没人」处理,不是启动失败
  @fs.write_file(@cliapp.pid_file_path(dir), "{not json") catch {
    e => fail("覆盖写入失败:\{e}")
  }
  assert_eq(@cliapp.read_pid_record(dir), None)
  // 删除后可重复删除(幂等)
  @cliapp.remove_pid_file(dir)
  assert_eq(@cliapp.read_pid_record(dir), None)
  @cliapp.remove_pid_file(dir)
}
