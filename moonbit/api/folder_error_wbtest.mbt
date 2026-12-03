///|
/// 目录级错误(磁盘守卫)的 JSON 形态。三端共用同一个目录卡,字段名与 Node
/// `folderErrors` 对齐:`folder` / `message` / `ts` / `kind`(kind = `disk-space`)。

///|
fn error_test_folder(disk_blocked : @daemon.DiskBlockedInfo?) -> @daemon.FolderStatus {
  {
    id: "f1",
    path: "/tmp/f1",
    paused: false,
    receive_only: false,
    peers: 1,
    entries: 0L,
    tombstones: 0L,
    conflicts: 0,
    git_changes: 0,
    git_unpushed: 0,
    in_flight_receives: 0,
    disk_blocked,
  }
}

///|
test "folder_error_json: 未拦时不产出条目" {
  assert_true(folder_error_json(error_test_folder(None)) is None)
}

///|
test "folder_error_json: 字段齐备,体积按 MB 向上取整" {
  // 3 MiB + 1 字节 → 报 4 MB(向上取整;四舍五入会少报,用户按它腾空间)
  let folder = error_test_folder(
    Some({ needed: 3145729L, ts: 1700000000000L }),
  )
  let obj = match folder_error_json(folder) {
    Some(Object(obj)) => obj
    Some(_) => fail("错误条目应是对象")
    None => fail("被拦时应有错误条目")
  }
  assert_true(obj.get("folder") is Some(String("f1")))
  assert_true(obj.get("kind") is Some(String("disk-space")))
  match obj.get("message") {
    Some(String(msg)) => {
      assert_true(msg.contains("准备接收约 4 MB"))
      assert_true(msg.contains("已暂停入向同步"))
      // 与 Node 同一句话(含半角标点):换了后端不该换说法
      assert_true(msg.contains("(出向与删除不受影响)"))
    }
    _ => fail("message 缺失")
  }
  match obj.get("ts") {
    Some(Number(n, ..)) => assert_eq(n, 1700000000000.0)
    _ => fail("ts 缺失")
  }
}
