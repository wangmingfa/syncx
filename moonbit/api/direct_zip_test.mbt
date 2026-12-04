///|
/// 打包投送的两步闭环(ADR-0028 第 16 条):文件先进暂存批次目录,再由
/// POST /api/direct/zip 打成 store 包、按普通文件投送。目标设备离线时
/// 与普通上传同一条离线队列(小文件),暂存目录在打包后清空。
async test "POST /api/direct/zip:暂存批次打包投送" {
  let root = "/tmp/syncx-mb-api-zip-\{@async.now()}"
  let direct = @direct.DirectService::new(root) catch { _ => panic() }
  let options = test_options()
  options.direct = Some(direct)
  let app = @api.build_app(options)
  let session = mint_ticket()
  // 坏批次号 → 400
  let response = @mocket.dispatch_http(
    app,
    "POST",
    "/api/direct/zip",
    { "Cookie": "syncx_session=\{session}" },
    b"{\"batch\":\"../x\",\"deviceId\":\"DEV-B\"}",
  )
  assert_eq(response.status_code.to_int(), 400)
  assert_true(
    require_object(response.read_body()).get("error")
      is Some(String("需要批次号与 1 ~ 20 台目标设备")),
  )
  // 合法批次但没有暂存 → 404
  let response = @mocket.dispatch_http(
    app,
    "POST",
    "/api/direct/zip",
    { "Cookie": "syncx_session=\{session}" },
    b"{\"batch\":\"b1\",\"deviceId\":\"DEV-B\"}",
  )
  assert_eq(response.status_code.to_int(), 404)
  assert_true(
    require_object(response.read_body()).get("error")
      is Some(String("这批文件还没有暂存内容（可能已发送或暂存已过期）")),
  )
  // 暂存两笔(替身:真实上传走流式分支,由 zip_stage_put 收编)
  let staging = direct.tmp_dir()
  @fs.mkdir(staging, recursive=true, allow_exist=true)
  let f1 = "\{staging}/up-1"
  @fs.write_file(f1, "第一个文件")
  let f2 = "\{staging}/up-2"
  @fs.write_file(f2, "second")
  match @direct.zip_stage_put(staging, "b1", "甲.txt", 15L, f1) {
    Ok(1) => ()
    Ok(n) => abort("第一笔暂存计数不对:\{n}")
    Err(message) => abort(message)
  }
  match @direct.zip_stage_put(staging, "b1", "乙.txt", 6L, f2) {
    Ok(2) => ()
    Ok(n) => abort("第二笔暂存计数不对:\{n}")
    Err(message) => abort(message)
  }
  // 打包投送:目标设备不存在 → 进离线队列,响应仍 200
  let response = @mocket.dispatch_http(
    app,
    "POST",
    "/api/direct/zip",
    { "Cookie": "syncx_session=\{session}" },
    b"{\"batch\":\"b1\",\"deviceId\":\"DEV-B\",\"name\":\"合集\"}",
  )
  assert_eq(response.status_code.to_int(), 200)
  let obj = require_object(response.read_body())
  match obj.get("results") {
    Some(Array(rows)) =>
      match rows[0] {
        Object(row) => {
          assert_true(row.get("id") is Some(_))
          assert_true(row.get("queued") is Some(True))
        }
        _ => abort("results 形态不对")
      }
    _ => abort("缺 results")
  }
  // 暂存批次目录被清;包由 direct 服务接管(收件箱暂不出现:出站未确认)
  assert_false(@fs.exists("\{staging}/zip-b1"))
  let mut kept_archive = false
  for name in (@fs.readdir(staging, include_hidden=false, sort=false) catch {
    _ => abort("暂存目录读不回来")
  }) {
    if name.has_prefix("out-") {
      kept_archive = true
    }
  }
  assert_true(kept_archive)
  @fs.rmdir(root, recursive=true)
}
