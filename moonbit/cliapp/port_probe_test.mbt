///|
/// 控制端口预检的语义测试(实现见 port_probe.c)。
/// 这条预检存在的唯一理由:端口被占时 `@api.serve` 的 bind 在当前 async 版本
/// 上会静默挂住 —— 所以「有没有人监听」这个判断必须是可信的,不能放宽。

///|
async test "port_probe: 有人在监听 → 1;没人 → 0" {
  // 占用一个随机端口(端口 0 由内核挑,避免与 CI 上别的进程撞车)
  let addr = @socket.Addr::parse("127.0.0.1:0") catch {
    e => fail("地址解析失败:\{e}")
  }
  let server = @socket.TcpServer(addr) catch {
    e => fail("起测试用监听失败:\{e}")
  }
  let port = server.addr.port()
  let occupied = @cliapp.probe_port("127.0.0.1", port)
  assert_eq(occupied, 1)
  // 0.0.0.0 的写法要折算成回环再探(否则探的是通配地址,语义不对)
  assert_eq(@cliapp.probe_port("0.0.0.0", port), 1)
  server.close()
  // close 之后端口空闲:EADDRINUSE 才对;TIME_WAIT 残留也走这个分支
  // (probe 用 connect 而非 bind,正是为了不被 TIME_WAIT 误判成占用)
  let free = @cliapp.probe_port("127.0.0.1", port)
  assert_eq(free, 0)
}

///|
async test "port_probe: 地址不可解析 → 未知(-1),不误判成占用" {
  assert_eq(@cliapp.probe_port("not-an-ip", 8384), -1)
}
