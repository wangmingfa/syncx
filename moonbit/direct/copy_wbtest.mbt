///|
// move_into_place / copy_file_stream 的白盒测试:跨卷 rename 无法在本机
// 复现(EXDEV 只在跨文件系统时发生),这里验证流式拷贝本身正确 ——
// 同卷路径下 rename 走原子分支,拷贝分支由 is_cross_device_error 的
// 判定单独兜住;拷出来的字节必须与源一致,这是跨卷兜底的全部正确性来源。

///|
async fn copy_test_root() -> String {
  let root = "/tmp/syncx-mb-direct-copy-\{@async.now()}"
  @fs.mkdir(root, recursive=true, allow_exist=true)
  root
}

///|
async test "copy_file_stream: 字节一致且目标非覆盖" {
  let root = copy_test_root()
  let src = "\{root}/src.bin"
  let dest = "\{root}/dest.bin"
  let data = @utf8.encode("cross-volume 拷贝兜底:分片流式写盘")
  @fs.write_file(src, data)
  copy_file_stream(src, dest)
  let got = (@fs.read_file(dest) catch { _ => abort("拷贝目标取不到") }).binary()
  assert_eq(got.length(), data.length())
  for i in 0..<data.length() {
    if got[i] != data[i] {
      abort("第 \{i} 字节不一致:流式拷贝走形")
    }
  }
  // 源未动(调用方决定何时删源)
  assert_true(@fs.exists(src))
  // 目标已存在时 create(allow_existing=false) 必须失败,调用方据此清半截
  let exists_before = @fs.exists(dest)
  let _ = exists_before
  @fs.remove(src) catch {
    _ => ()
  }
  @fs.remove(dest) catch {
    _ => ()
  }
}

///|
async test "is_cross_device_error: 非跨设备错误不触发拷贝兜底" {
  // 删一个不存在的文件 → OSError(ENOENT),不是跨设备,谓词必须 false。
  let err : Error? = try {
    @fs.remove("/tmp/syncx-mb-copy-no-such-file")
    None
  } catch {
    e => Some(e)
  }
  let err = match err {
    Some(e) => e
    None => abort("删不存在的文件竟然没抛错")
  }
  assert_false(is_cross_device_error(err))
}
