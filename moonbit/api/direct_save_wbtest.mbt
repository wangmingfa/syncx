///|
// resolve_direct_save_dir 的白盒测试:直发「另存到指定目录」的落点校验
// (Node direct-save-path.ts 同口径)。全部用 /tmp 真实目录,断言 Err 文案
// 与 Node 逐字一致;Ok 返回 realpath 归一后的路径。

///|
async fn save_test_dir(tag : String) -> String {
  let dir = "/tmp/syncx-mb-save-\{tag}-\{@async.now()}"
  @fs.mkdir(dir, recursive=true, allow_exist=true)
  dir
}

///|
async test "saveTo: 合法目录返回 realpath,空/相对/不存在/非目录分别拒绝" {
  let good = save_test_dir("good")
  let result = resolve_direct_save_dir(good, "")
  match result {
    Ok(path) => assert_eq(path, @fs.realpath(good) catch { _ => good })
    Err(message) => fail("合法目录应通过,却拒绝了:\{message}")
  }
  match resolve_direct_save_dir("", "") {
    Ok(_) => fail("空路径不该通过")
    Err(message) => assert_eq(message, "保存目录格式不正确")
  }
  match resolve_direct_save_dir("not-absolute", "") {
    Ok(_) => fail("相对路径不该通过")
    Err(message) =>
      assert_true(
        message.has_prefix("请填写 daemon 所在机器的绝对路径"),
      )
  }
  match
    resolve_direct_save_dir("/tmp/syncx-mb-save-missing-\{@async.now()}", "") {
    Ok(_) => fail("不存在的目录不该通过")
    Err(message) => assert_eq(message, "目录不存在或无法访问")
  }
  let file = "\{good}/plain.txt"
  @fs.write_file(file, "x")
  match resolve_direct_save_dir(file, "") {
    Ok(_) => fail("普通文件不该通过")
    Err(message) => assert_eq(message, "保存位置必须是目录")
  }
  @fs.remove(file) catch {
    _ => ()
  }
  @fs.rmdir(good, recursive=true) catch {
    _ => ()
  }
}

///|
async test "saveTo: 数据目录与共享目录被拒" {
  let cfg = save_test_dir("cfg")
  let share = save_test_dir("share")
  let config_file = "\{cfg}/config.json"
  // config.json 指向 cfg,共享目录指向 share(用 parse_config 构造,
  // 避免逐个字段铺字面量 —— 字段增删不影响本用例)
  let config = @core.parse_config(
    "{\"sharedFolders\":[{\"path\":\"\{share}\",\"id\":\"f1\",\"devices\":[\"DEV-B\"]}],\"formatVersion\":1}",
  )
  @fs.write_file(config_file, config.to_json().stringify())
  // 数据目录本身(cfg)被拒
  match resolve_direct_save_dir(cfg, config_file) {
    Ok(_) => fail("syncx 数据目录不该通过")
    Err(message) =>
      assert_eq(
        message, "不能保存到 syncx 数据目录,请换一个普通目录",
      )
  }
  // 共享目录(share)被拒
  match resolve_direct_save_dir(share, config_file) {
    Ok(_) => fail("共享目录不该通过")
    Err(message) =>
      assert_eq(
        message, "不能保存到已共享目录或其子目录,那会产生同步冲突",
      )
  }
  // 共享目录的子目录同样被拒
  let sub = "\{share}/sub"
  @fs.mkdir(sub, recursive=true, allow_exist=true)
  match resolve_direct_save_dir(sub, config_file) {
    Ok(_) => fail("共享子目录不该通过")
    Err(message) =>
      assert_eq(
        message, "不能保存到已共享目录或其子目录,那会产生同步冲突",
      )
  }
  // 无关目录照常通过
  let ok_dir = save_test_dir("ok")
  match resolve_direct_save_dir(ok_dir, config_file) {
    Ok(path) => assert_eq(path, @fs.realpath(ok_dir) catch { _ => ok_dir })
    Err(message) => fail("无关目录应通过,却拒绝了:\{message}")
  }
  @fs.rmdir(cfg, recursive=true) catch {
    _ => ()
  }
  @fs.rmdir(share, recursive=true) catch {
    _ => ()
  }
  @fs.rmdir(ok_dir, recursive=true) catch {
    _ => ()
  }
}
