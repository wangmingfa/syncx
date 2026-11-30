//! 设备间直发(ADR-0028):收件箱、确认/拒绝、取消、发送文本与文件。
//!
//! 与 Node 的 `src/api/routes/direct.ts` 逐条对应(路径、状态码、错误文案),前端一套
//! 调用逻辑在三个后端上都能跑。业务状态机全在装配层的直发服务里 —— 这里只做
//! 参数校验、提权门与响应封装。
//!
//! 分发顺序:本域排在认证门之后、文件域之前。它读的是 `inbox/` 下的私有文件,
//! 与共享目录无关,不该被目录/设备的判定顺序影响。

use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::task::{Context as TaskContext, Poll};

use axum::body::{Body, Bytes};
use axum::http::{header, StatusCode};
use axum::response::Response;
use futures_util::Stream;
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, ReadBuf};

use crate::deps::AppState;
use crate::routes::elevation;
use crate::routes::util::{self, Ctx};

/// 一次发送最多 20 台:避免浏览器误点「全选」时把 daemon 打满。
const MAX_TARGETS: usize = 20;

/// 单文件上限 10GB(2026-11 放开,与直发服务的 `MAX_FILE_BYTES` 同值)。
///
/// 打包后的包体另按 `zipstore::ZIP_MAX_BYTES`(100MB)判,那是包的上限,不是文件上限。
pub const MAX_FILE_BYTES: u64 = 10 * 1024 * 1024 * 1024;

/// 磁盘守卫保留水位(与直发服务、Node 的 `disk.ts` 同值)。
const DISK_GUARD_MIN_FREE_BYTES: u64 = 256 * 1024 * 1024;

/// 算指纹时的读块大小:1MB 让 10GB 的哈希大约十来个系统调用级开销 × 万次,
/// 比 256KB 少一半调用,又不会让单次阻塞太久。
const HASH_CHUNK_BYTES: usize = 1024 * 1024;

/// 下载流每次读的块大小:256KB 与直发分片同值,内存占用可预期。
const STREAM_CHUNK_BYTES: usize = 256 * 1024;

/// 兼容旧的单设备 `deviceId` 与新的多设备 `deviceIds`,去重并保持传入顺序。
fn parse_targets(ctx: &Ctx) -> Vec<String> {
    let mut raw_values: Vec<String> = Vec::new();
    if let Some(single) = ctx.param("deviceId") {
        raw_values.push(single);
    }
    raw_values.extend(ctx.params("deviceIds"));
    let mut ids: Vec<String> = Vec::new();
    for raw in raw_values {
        let id = raw.trim().to_string();
        if id.is_empty() || ids.contains(&id) {
            continue;
        }
        ids.push(id);
    }
    ids
}

pub async fn try_routes(state: &AppState, ctx: &Ctx) -> Option<Response> {
    let path = ctx.path.as_str();
    if !path.starts_with("/api/direct") {
        return None;
    }
    let Some(ops) = state.deps.ops() else {
        return Some(util::error(
            StatusCode::SERVICE_UNAVAILABLE,
            "当前后端不支持设备间直发",
        ));
    };

    // GET /api/direct/inbox : 元数据快照(正文不进状态,按需另取)
    if ctx.method_is("GET") && path == "/api/direct/inbox" {
        return Some(match ops.direct_snapshot() {
            Ok(value) => util::ok(value),
            Err(error) => util::error(StatusCode::INTERNAL_SERVER_ERROR, &error.message()),
        });
    }

    // GET /api/direct/inbox/:id/content : 文本/文件正文(下载用)
    if ctx.method_is("GET") {
        if let Some(id) = path
            .strip_prefix("/api/direct/inbox/")
            .and_then(|rest| rest.strip_suffix("/content"))
        {
            return Some(match ops.direct_content(id) {
                Ok((meta, path, size)) => content_response(&meta, &path, size),
                Err(_) => util::error(StatusCode::NOT_FOUND, "收件箱条目不存在"),
            });
        }
    }

    // DELETE /api/direct/inbox/:id
    if ctx.method_is("DELETE") {
        if let Some(id) = path.strip_prefix("/api/direct/inbox/") {
            if !id.is_empty() && !id.contains('/') {
                return Some(match ops.direct_remove(id) {
                    Ok(true) => util::ok_true(),
                    _ => util::error(StatusCode::NOT_FOUND, "收件箱条目不存在"),
                });
            }
        }
    }

    if !ctx.method_is("POST") {
        return None;
    }

    // POST /api/direct/reply : 接收方确认/拒绝。id = 单条;batchId = 同一次多文件整组
    if path == "/api/direct/reply" {
        let Ok(body) = ctx.json() else {
            return Some(util::json_invalid());
        };
        let id = body
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|v| !v.is_empty());
        let batch = body
            .get("batchId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|v| !v.is_empty());
        let Some(accept) = body.get("accept").and_then(Value::as_bool) else {
            return Some(util::error(
                StatusCode::BAD_REQUEST,
                "需要 id 或 batchId（二者取其一）以及 accept",
            ));
        };
        // 二者取其一:同时给会让「到底处理了几条」变得含混。
        if id.is_some() == batch.is_some() {
            return Some(util::error(
                StatusCode::BAD_REQUEST,
                "需要 id 或 batchId（二者取其一）以及 accept",
            ));
        }
        let save_to = match body.get("saveTo") {
            None => None,
            Some(_) if !accept => {
                return Some(util::error(
                    StatusCode::BAD_REQUEST,
                    "只有接收文件时才能指定保存目录",
                ));
            }
            Some(value) => match value.as_str() {
                Some(text) if !text.trim().is_empty() => Some(text.to_string()),
                _ => {
                    return Some(util::error(StatusCode::BAD_REQUEST, "保存目录格式不正确"));
                }
            },
        };
        if save_to.is_some() {
            // 另存会写用户目录,与删除/终端同一条门:必须已提权。
            if !state.auth.elevate_ok(ctx.cookie("syncx_su").as_deref()) {
                return Some(util::error(
                    StatusCode::FORBIDDEN,
                    "另存到指定目录需要验证:请用控制令牌或密码完成验证",
                ));
            }
        }
        let reason = body.get("reason").and_then(Value::as_str);
        return Some(
            match ops.direct_reply(id, batch, accept, reason, save_to.as_deref()) {
                Ok(count) if count > 0 => {
                    util::ok(serde_json::json!({ "ok": true, "count": count }))
                }
                Ok(_) if batch.is_some() => {
                    util::error(StatusCode::NOT_FOUND, "该组待确认文件不存在或已处理")
                }
                Ok(_) => util::error(StatusCode::NOT_FOUND, "待确认项不存在或已处理"),
                Err(error) => util::error(StatusCode::BAD_REQUEST, &error.message()),
            },
        );
    }

    // POST /api/direct/cancel : 取消一条仍在排队的投送(设备离线时才有)
    if path == "/api/direct/cancel" {
        let Ok(body) = ctx.json() else {
            return Some(util::json_invalid());
        };
        let Some(id) = body.get("id").and_then(Value::as_str) else {
            return Some(util::error(StatusCode::BAD_REQUEST, "缺少投送 id"));
        };
        return Some(match ops.direct_cancel(id) {
            Ok(true) => util::ok_true(),
            _ => util::error(
                StatusCode::NOT_FOUND,
                "该投送不在排队中(可能已发出或已结束)",
            ),
        });
    }

    // POST /api/direct/text : 发送一段文本(支持 deviceIds 多设备)
    if path == "/api/direct/text" {
        let Ok(body) = ctx.json() else {
            return Some(util::json_invalid());
        };
        let mut raw_values: Vec<String> = Vec::new();
        if let Some(single) = body.get("deviceId").and_then(Value::as_str) {
            raw_values.push(single.to_string());
        }
        if let Some(list) = body.get("deviceIds").and_then(Value::as_array) {
            raw_values.extend(list.iter().filter_map(Value::as_str).map(str::to_string));
        }
        let mut ids: Vec<String> = Vec::new();
        for raw in raw_values {
            let id = raw.trim().to_string();
            if id.is_empty() || ids.contains(&id) {
                continue;
            }
            ids.push(id);
        }
        let Some(text) = body.get("text").and_then(Value::as_str) else {
            return Some(util::error(
                StatusCode::BAD_REQUEST,
                "需要 1 ~ 20 台目标设备和文本内容",
            ));
        };
        if ids.is_empty() || ids.len() > MAX_TARGETS {
            return Some(util::error(
                StatusCode::BAD_REQUEST,
                "需要 1 ~ 20 台目标设备和文本内容",
            ));
        }
        return Some(match ops.direct_send_text(&ids, text) {
            Ok(value) => util::ok(value),
            Err(error) => util::error(StatusCode::BAD_REQUEST, &error.message()),
        });
    }

    // POST /api/direct/send-path : 按 daemon 本机路径直接投送(跳过浏览器上传)
    if path == "/api/direct/send-path" {
        let Ok(body) = ctx.json() else {
            return Some(util::json_invalid());
        };
        // 能读任意文件再外发 = 显式的数据外泄通道:和另存目录同一条提权门。
        if !state.auth.elevate_ok(ctx.cookie("syncx_su").as_deref()) {
            return Some(util::error(
                StatusCode::FORBIDDEN,
                "按本机路径发送需要验证:请用控制令牌或密码完成验证",
            ));
        }
        let ids = targets_from_body(&body);
        if ids.is_empty() || ids.len() > MAX_TARGETS {
            return Some(util::error(StatusCode::BAD_REQUEST, "需要 1 ~ 20 台目标设备"));
        }
        let batch = body
            .get("batch")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if !batch.is_empty() && !valid_batch(batch) {
            return Some(util::error(StatusCode::BAD_REQUEST, "批次号格式不正确"));
        }
        let config_dir = state.config.config_dir();
        let found = match resolve_send_file(body.get("path"), Some(&config_dir)) {
            Ok(found) => found,
            Err(message) => return Some(util::error(StatusCode::BAD_REQUEST, &message)),
        };
        // 10GB 级的哈希要跑几分钟:放进阻塞池,别把 axum 的工作线程占死。
        let sha256 = {
            let file_path = found.path.clone();
            let expected = found.size;
            match tokio::task::spawn_blocking(move || hash_send_file(&file_path, expected)).await {
                Ok(Ok(digest)) => digest,
                Ok(Err(message)) => return Some(util::error(StatusCode::BAD_REQUEST, &message)),
                Err(error) => {
                    return Some(util::error(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        &format!("读取文件失败:{error}"),
                    ))
                }
            }
        };
        // 哈希期间被改写/截断/删掉:指纹已经对不上内容,别把坏账发给对方。
        let unchanged = std::fs::metadata(&found.path).is_ok_and(|meta| {
            meta.len() == found.size && meta.modified().ok() == found.mtime
        });
        if !unchanged {
            return Some(util::error(
                StatusCode::CONFLICT,
                "文件在读取过程中发生变化，请重试",
            ));
        }
        // external = 文件仍归用户:直发服务只读不删;离线目标会按「需要对方在线」拒掉。
        let response =
            match ops.direct_send_file(
                &ids,
                &found.name,
                found.size,
                &found.path,
                &sha256,
                Some(batch).filter(|v| !v.is_empty()),
                true,
            ) {
                Ok(value) => util::ok(value),
                Err(error) => util::error(StatusCode::BAD_REQUEST, &error.message()),
            };
        // 校验通过才续期:失败的请求不该靠错误输入延长提权窗口。
        return Some(elevation::reissue(state, ctx, response));
    }

    // POST /api/direct/file(流式暂存 + 多设备投送)不走这里:`dispatch` 在「把体整个
    // 读进内存」之前就把它交给 [`upload`],10GB 级的上传不允许先读进内存。

    // POST /api/direct/zip { batch, deviceIds, name? } : 把暂存的文件打成一个包再投送
    if path == "/api/direct/zip" {
        let Ok(body) = ctx.json() else {
            return Some(util::json_invalid());
        };
        let batch = body
            .get("batch")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let ids = targets_from_body(&body);
        if !valid_batch(batch) || ids.is_empty() || ids.len() > MAX_TARGETS {
            return Some(util::error(
                StatusCode::BAD_REQUEST,
                "需要批次号与 1 ~ 20 台目标设备",
            ));
        }
        let name = body
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|v| !v.is_empty());
        return Some(match ops.direct_send_zip(&ids, batch, name) {
            Ok(value) => util::ok(value),
            Err(error) => util::error(StatusCode::BAD_REQUEST, &error.message()),
        });
    }

    None
}

/// 批次号:与前端 `crypto.randomUUID()` 同字符集,同时挡住路径穿越。
fn valid_batch(batch: &str) -> bool {
    !batch.is_empty()
        && batch.len() <= 64
        && batch
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// 请求体里的目标设备:兼容旧的单设备 `deviceId` 与新的 `deviceIds`。
fn targets_from_body(body: &Value) -> Vec<String> {
    let mut raw: Vec<String> = Vec::new();
    if let Some(single) = body.get("deviceId").and_then(Value::as_str) {
        raw.push(single.to_string());
    }
    if let Some(list) = body.get("deviceIds").and_then(Value::as_array) {
        raw.extend(list.iter().filter_map(Value::as_str).map(str::to_string));
    }
    let mut ids: Vec<String> = Vec::new();
    for item in raw {
        let id = item.trim().to_string();
        if id.is_empty() || ids.contains(&id) {
            continue;
        }
        ids.push(id);
    }
    ids
}

/// 上传参数错误的文案:与 Node 逐字一致(那边写死 "10 GB",不是 `fmtBytes` 的 "10.0 GB")。
const UPLOAD_BAD_PARAMS: &str = "文件参数不正确（名字、大小必填，单文件不超过 10 GB）";

/// 一次「按本机路径发送」解析出的文件。`mtime` 用来发现「哈希期间被改写」。
struct SendFile {
    path: PathBuf,
    name: String,
    size: u64,
    mtime: Option<std::time::SystemTime>,
}

/// 「按本机路径发送」的路径解析:浏览器给的是 daemon 所在机器的绝对路径,
/// 与另存目录同一原则 —— 一律由 daemon 侧判定,绝不读浏览器的任何信息。
///
/// 只放行普通文件;解析后的真实路径落在 daemon 数据目录内一律拒绝:配对密钥、
/// 离线队列台账都在那里,没有理由被当成待发文件传出去。
fn resolve_send_file(input: Option<&Value>, config_dir: Option<&Path>) -> Result<SendFile, String> {
    let raw = input
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if raw.is_empty() {
        return Err("需要文件路径".into());
    }
    if !Path::new(raw).is_absolute() {
        return Err("请填写绝对路径（指 daemon 所在机器）".into());
    }
    // 规范化(跟随符号链接):后面「不能发数据目录里的文件」按真实路径判才有意义,
    // 否则一个指向 config 目录的软链就能绕过。
    let real = std::fs::canonicalize(raw).map_err(|_| "文件不存在或不可读".to_string())?;
    let meta = std::fs::metadata(&real).map_err(|_| "文件不存在或不可读".to_string())?;
    if !meta.is_file() {
        return Err("只支持普通文件".into());
    }
    if meta.len() == 0 {
        return Err("空文件没有内容可发".into());
    }
    if meta.len() > MAX_FILE_BYTES {
        return Err(format!(
            "文件大小必须在 1 字节 ~ {} 之间",
            syncx_core::fmt_bytes(MAX_FILE_BYTES)
        ));
    }
    if let Some(dir) = config_dir {
        let root = std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
        // `Path::starts_with` 是按路径段比较的,所以 `/a/b` 不会误伤 `/a/bc` ——
        // 与 Node 的 `startsWith(root + sep)` 同效果,还省掉手拼分隔符。
        if real == root || real.starts_with(&root) {
            return Err("不能发送 daemon 数据目录里的文件".into());
        }
    }
    Ok(SendFile {
        name: real
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default(),
        size: meta.len(),
        mtime: meta.modified().ok(),
        path: real,
    })
}

/// 流式算指纹(**阻塞 IO**,调用方放进 `spawn_blocking`):10GB 级不允许读进内存。
///
/// 读完核对字节数:中途被截短/改写时指纹已经不可信,按「发生了变化」报上去,
/// 别把一份对不上内容的账发给对方。
fn hash_send_file(path: &Path, size: u64) -> Result<String, String> {
    let mut file = std::fs::File::open(path).map_err(|_| "文件不存在或不可读".to_string())?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; HASH_CHUNK_BYTES];
    let mut read = 0u64;
    loop {
        let n = std::io::Read::read(&mut file, &mut buf)
            .map_err(|e| format!("读取文件失败:{e}"))?;
        if n == 0 {
            break;
        }
        read += n as u64;
        if read > size {
            return Err("文件在读取过程中发生变化，请重试".into());
        }
        hasher.update(&buf[..n]);
    }
    if read != size {
        return Err("文件在读取过程中发生变化，请重试".into());
    }
    Ok(hex::encode(hasher.finalize()))
}

/// 查询某路径所在磁盘的真实可用空间(字节),与直发服务的同名函数、Node 的
/// `freeBytesAt` 对齐。
///
/// 用 `f_bavail`(非特权用户实际可写,不含 root 预留块)而不是 `f_bfree`。
/// 返回 `None` = 查询失败(路径暂不可读 / 平台不支持)—— 调用方必须按「无意见,
/// 放行」处理:守卫绝不能因为自己读不到而比没有守卫时更糟。
fn free_bytes_at(path: &Path) -> Option<u64> {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        let raw = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
        // SAFETY: 路径是合法的 NUL 结尾 C 字符串,statvfs 只写这块零初始化的结构体。
        unsafe {
            let mut stat: libc::statvfs = std::mem::zeroed();
            if libc::statvfs(raw.as_ptr(), &mut stat) != 0 {
                return None;
            }
            Some(stat.f_bavail as u64 * stat.f_bsize as u64)
        }
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        None
    }
}

/// `POST /api/direct/file` 的流式入口(带 `?zip=<batch>` 时只暂存、不投送)。
///
/// 这条路由**不能**走「先把整个体读进内存」的常规分发:单文件上限已到 10GB。
/// 请求体在这里边收边写进 `<configDir>/inbox/.tmp/out-<hex>`,同时算 sha256;
/// 声明字节数对不上就删掉暂存并回 400。认证门自己补一层 —— 绕过了 `route()`,
/// 不补就等于匿名可上传。
pub async fn upload(state: &AppState, ctx: &Ctx, body: Body) -> Response {
    // 认证门:与 `route()` 第 4 步同一条(401 unauthorized)。
    if !state
        .auth
        .credential_ok(ctx.token().as_deref())
    {
        return util::error(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    let Some(ops) = state.deps.ops() else {
        return util::error(
            StatusCode::SERVICE_UNAVAILABLE,
            "当前后端不支持设备间直发",
        );
    };
    let ids = parse_targets(ctx);
    let name = ctx.param_or_empty("name");
    let size = ctx
        .param("size")
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(0);
    let batch = ctx
        .param("batch")
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());
    let zip_batch = ctx
        .param("zip")
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());
    // 校验顺序与 Node 一致:参数 → 目标 → 批次号 → 数据目录 → 量盘 → 收流。
    if name.is_empty() || size == 0 || size > MAX_FILE_BYTES {
        return util::error(StatusCode::BAD_REQUEST, UPLOAD_BAD_PARAMS);
    }
    // 打包模式不需要目标设备:文件先进暂存区,再在 /api/direct/zip 那一步选人。
    if zip_batch.is_none() && (ids.is_empty() || ids.len() > MAX_TARGETS) {
        return util::error(
            StatusCode::BAD_REQUEST,
            "需要 1 ~ 20 台目标设备及合法的文件参数",
        );
    }
    for value in batch.iter().chain(zip_batch.iter()) {
        if !valid_batch(value) {
            return util::error(StatusCode::BAD_REQUEST, "批次号格式不正确");
        }
    }
    let staging_dir = state.config.config_dir().join("inbox").join(".tmp");
    // direct 服务构造时会建好这个目录;这里再兜一层,免得目录被手工清掉时上传
    // 直接撞 ENOENT,报出一句用户看不懂的错误。
    if let Err(error) = tokio::fs::create_dir_all(&staging_dir).await {
        return util::error(
            StatusCode::INTERNAL_SERVER_ERROR,
            &format!("创建暂存目录失败:{error}"),
        );
    }
    // 暂存要写满整份文件(10GB 级):先量盘再收,别让浏览器传半小时才 ENOSPC。
    if let Some(free) = free_bytes_at(&staging_dir) {
        if free < size + DISK_GUARD_MIN_FREE_BYTES {
            return util::error(
                StatusCode::INSUFFICIENT_STORAGE,
                &format!(
                    "磁盘可用空间不足(需要约 {} 空闲)",
                    syncx_core::fmt_bytes(size + DISK_GUARD_MIN_FREE_BYTES)
                ),
            );
        }
    }
    // 临时名带随机后缀:并发上传互不覆盖;这份文件不属于任何共享目录,永不进索引。
    let staging = staging_dir.join(format!("out-{}", hex::encode(rand::random::<[u8; 8]>())));
    let sha256 = match stream_to_file(body, &staging, size).await {
        Ok(digest) => digest,
        Err((status, message)) => {
            let _ = tokio::fs::remove_file(&staging).await;
            return util::error(status, &message);
        }
    };
    if let Some(zip) = zip_batch {
        // 打包模式:挪进 `zip-<batch>/NNN.dat`,凑齐了再由 /api/direct/zip 打包。
        // 成功时源文件已被 rename 进批次目录,这里的清理只是兜住失败分支。
        let response = match ops.direct_stage_zip(&zip, &name, size, &staging) {
            Ok(value) => util::ok(value),
            Err(error) => util::error(StatusCode::BAD_REQUEST, &error.message()),
        };
        let _ = tokio::fs::remove_file(&staging).await;
        return response;
    }
    match ops.direct_send_file(&ids, &name, size, &staging, &sha256, batch.as_deref(), false) {
        Ok(value) => util::ok(value),
        Err(error) => {
            // 一笔都没交给状态机(参数/队列满等):没人会接管这份暂存,就地回收。
            // 正常失败(全部目标离线且不许排队)由装配层在 `started == false` 时删。
            let _ = tokio::fs::remove_file(&staging).await;
            util::error(StatusCode::BAD_REQUEST, &error.message())
        }
    }
}

/// 边收边写暂存文件并算指纹;声明字节数对不上立刻失败(删文件由调用方做)。
async fn stream_to_file(body: Body, path: &Path, size: u64) -> Result<String, (StatusCode, String)> {
    use futures_util::StreamExt;
    use tokio::io::AsyncWriteExt;

    // 两种不符各说各的,文案与 Node `stageUpload` 逐字一致(前端原样展示)。
    let too_large = || {
        (
            StatusCode::BAD_REQUEST,
            "uploaded file is larger than declared size".to_string(),
        )
    };
    let mismatch = || {
        (
            StatusCode::BAD_REQUEST,
            "uploaded file does not match declared size".to_string(),
        )
    };
    let mut file = tokio::fs::File::create(path).await.map_err(|error| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("创建暂存文件失败:{error}"),
        )
    })?;
    let mut hasher = Sha256::new();
    let mut written = 0u64;
    let mut stream = body.into_data_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| mismatch())?;
        written += chunk.len() as u64;
        // 多一个字节都不能落盘:后面所有判定都基于「盘上文件 == 声明大小」。
        if written > size {
            return Err(too_large());
        }
        hasher.update(&chunk);
        file.write_all(&chunk).await.map_err(|error| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("暂存待发文件失败:{error}"),
            )
        })?;
    }
    file.flush().await.map_err(|error| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("暂存待发文件失败:{error}"),
        )
    })?;
    if written != size {
        return Err(mismatch());
    }
    // 指纹由 daemon 边收边算:浏览器在局域网 HTTP 下没有 crypto.subtle,
    // 让前端算会逼用户上 HTTPS,对纯 LAN 工具是本末倒置。
    Ok(hex::encode(hasher.finalize()))
}

/// 收件箱内容的响应:文本按纯文本给(前端直接展示),文件按附件下载。
///
/// 正文按路径流式回(见 [`FileStream`]):上限 10GB 后整份读进内存就是 OOM。
/// `Content-Length` 用 `size` 写死,浏览器才有总大小与剩余时间可显示。
fn content_response(meta: &Value, path: &Path, size: u64) -> Response {
    let file = match std::fs::File::open(path) {
        Ok(file) => file,
        // 元数据刚查过还打不开:多半是这期间被删了(收件箱有 60s 清理),按不存在处理。
        Err(_) => return util::error(StatusCode::NOT_FOUND, "收件箱条目不存在"),
    };
    let kind = meta.get("kind").and_then(Value::as_str).unwrap_or("file");
    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_LENGTH, size)
        .header(header::CACHE_CONTROL, "no-store");
    if kind == "text" {
        builder = builder.header(header::CONTENT_TYPE, "text/plain; charset=utf-8");
    } else {
        let name = meta
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("download");
        builder = builder
            .header(header::CONTENT_TYPE, "application/octet-stream")
            .header(
                header::CONTENT_DISPOSITION,
                format!("attachment; filename*=UTF-8''{}", percent_encode_name(name)),
            );
    }
    builder
        .body(Body::from_stream(FileStream {
            file: tokio::fs::File::from_std(file),
            remaining: size,
        }))
        .unwrap_or_else(|_| util::error(StatusCode::INTERNAL_SERVER_ERROR, "internal error"))
}

/// 把文件读成响应体的流:一次 poll 读一块,读满 `remaining` 字节即结束。
///
/// 不引 tokio-util 的 `ReaderStream`:依赖树里没有它,而这里只要「读一块交给 hyper」
/// 这一件事。自己实现还能精确卡住 `Content-Length` 声明的字节数 —— 文件在下载途中
/// 被截短时提前收尾,而不是让连接挂着等一个永远不来的 EOF。
struct FileStream {
    file: tokio::fs::File,
    remaining: u64,
}

impl Stream for FileStream {
    type Item = std::io::Result<Bytes>;

    fn poll_next(self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<Option<Self::Item>> {
        let this = self.get_mut();
        if this.remaining == 0 {
            return Poll::Ready(None);
        }
        let want = this.remaining.min(STREAM_CHUNK_BYTES as u64) as usize;
        let mut buf = vec![0u8; want];
        let mut read_buf = ReadBuf::new(&mut buf);
        match Pin::new(&mut this.file).poll_read(cx, &mut read_buf) {
            Poll::Pending => Poll::Pending,
            Poll::Ready(Err(error)) => Poll::Ready(Some(Err(error))),
            Poll::Ready(Ok(())) => {
                let filled = read_buf.filled().len();
                if filled == 0 {
                    // 盘上文件比 `Content-Length` 短:提前结束,别把连接吊死。
                    return Poll::Ready(None);
                }
                this.remaining -= filled as u64;
                buf.truncate(filled);
                Poll::Ready(Some(Ok(Bytes::from(buf))))
            }
        }
    }
}

/// 与 Node 的 `encodeURIComponent(name).replace(/['()]/g, %XX)` 同口径。
fn percent_encode_name(name: &str) -> String {
    let mut out = String::new();
    for byte in name.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'!' | b'*' => {
                out.push(*byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex};

    use axum::http::{HeaderMap, Method};
    use axum::response::Response;

    use super::*;
    use crate::deps::{ControlDeps, ControlOps, OpResult};

    /// 只记账、不实现状态的假装配。
    ///
    /// 路由层测的是**契约**:校验顺序、状态码、错误文案、响应头。业务状态机在
    /// 装配层另有对拍用例,这里重复实现一遍只会让两处都难维护。
    #[derive(Default)]
    struct FakeOps {
        calls: Mutex<Vec<String>>,
        snapshot: Option<Value>,
        content: Option<(Value, PathBuf, u64)>,
        removed: bool,
        reply_count: usize,
        cancelled: bool,
    }

    impl FakeOps {
        fn log(&self, call: String) {
            self.calls.lock().unwrap().push(call);
        }

        fn calls(&self) -> Vec<String> {
            self.calls.lock().unwrap().clone()
        }
    }

    impl ControlOps for FakeOps {
        fn direct_snapshot(&self) -> OpResult<Value> {
            self.log("snapshot".into());
            Ok(self.snapshot.clone().unwrap_or(Value::Null))
        }

        fn direct_content(&self, id: &str) -> OpResult<(Value, PathBuf, u64)> {
            self.log(format!("content:{id}"));
            match &self.content {
                Some((meta, path, size)) => Ok((meta.clone(), path.clone(), *size)),
                None => Err(crate::deps::OpError::Failed("missing".into())),
            }
        }

        fn direct_remove(&self, id: &str) -> OpResult<bool> {
            self.log(format!("remove:{id}"));
            Ok(self.removed)
        }

        fn direct_reply(
            &self,
            id: Option<&str>,
            batch: Option<&str>,
            accept: bool,
            reason: Option<&str>,
            save_to: Option<&str>,
        ) -> OpResult<usize> {
            self.log(format!(
                "reply:id={:?},batch={:?},accept={accept},reason={:?},saveTo={:?}",
                id,
                batch,
                reason.unwrap_or(""),
                save_to.unwrap_or("")
            ));
            Ok(self.reply_count)
        }

        fn direct_cancel(&self, id: &str) -> OpResult<bool> {
            self.log(format!("cancel:{id}"));
            Ok(self.cancelled)
        }

        fn direct_send_text(&self, ids: &[String], text: &str) -> OpResult<Value> {
            self.log(format!("text:{ids:?}:{text}"));
            Ok(serde_json::json!({ "ids": ids, "results": [] }))
        }

        fn direct_send_file(
            &self,
            ids: &[String],
            name: &str,
            size: u64,
            path: &Path,
            sha256: &str,
            batch: Option<&str>,
            external: bool,
        ) -> OpResult<Value> {
            // 盘上长度也记进来:路由承诺「落盘 == 声明大小」,断的是这条契约。
            let on_disk = std::fs::metadata(path).map(|m| m.len()).unwrap_or(u64::MAX);
            self.log(format!(
                "file:{ids:?}:{name}:{size}:{on_disk}:batch={}:external={external}",
                batch.unwrap_or("")
            ));
            let _ = sha256;
            Ok(serde_json::json!({ "ids": ids, "results": [] }))
        }

        fn direct_stage_zip(
            &self,
            batch: &str,
            name: &str,
            size: u64,
            path: &Path,
        ) -> OpResult<Value> {
            let on_disk = std::fs::metadata(path).map(|m| m.len()).unwrap_or(u64::MAX);
            self.log(format!("stage:{batch}:{name}:{size}:{on_disk}"));
            Ok(serde_json::json!({
                "staged": true,
                "count": 1,
                "name": name,
                "size": size,
            }))
        }

        fn direct_send_zip(
            &self,
            ids: &[String],
            batch: &str,
            name: Option<&str>,
        ) -> OpResult<Value> {
            self.log(format!("zip:{ids:?}:{batch}:{}", name.unwrap_or("")));
            Ok(serde_json::json!({ "ids": ids, "results": [] }))
        }
    }

    /// 临时目录 + 真实 `ConfigStore`,可选接上一个假装配。
    fn temp_state(tag: &str, ops: Option<Arc<FakeOps>>) -> (AppState, PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "syncx-api-direct-route-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let mut deps = ControlDeps::new("test-token", dir.join("config.json"));
        if let Some(ops) = ops {
            deps.ops = Some(ops as Arc<dyn ControlOps>);
        }
        let state = AppState::new(deps);
        (state, dir)
    }

    fn ctx(method: Method, path: &str, query: &str, body: Vec<u8>) -> Ctx {
        Ctx {
            method,
            path: path.into(),
            query: query.into(),
            headers: HeaderMap::new(),
            body,
            remote: String::new(),
        }
    }

    fn get(path: &str) -> Ctx {
        ctx(Method::GET, path, "", Vec::new())
    }

    fn post(path: &str, body: Value) -> Ctx {
        ctx(Method::POST, path, "", serde_json::to_vec(&body).unwrap())
    }

    /// 直发上传是流式入口(`upload`),测试按它的形状构造请求:查询串 + 原始体 + 令牌。
    async fn upload_query(state: &AppState, query: &str, body: Vec<u8>) -> Response {
        let mut request = ctx(Method::POST, "/api/direct/file", query, Vec::new());
        request.headers.insert(
            header::AUTHORIZATION,
            "Bearer test-token".parse().unwrap(),
        );
        upload(state, &request, Body::from(body)).await
    }

    async fn body_bytes(response: Response) -> (StatusCode, HeaderMap, Vec<u8>) {
        let status = response.status();
        let headers = response.headers().clone();
        let bytes = axum::body::to_bytes(response.into_body(), 1024 * 1024)
            .await
            .unwrap()
            .to_vec();
        (status, headers, bytes)
    }

    async fn body_json(response: Response) -> (StatusCode, Value) {
        let (status, _, bytes) = body_bytes(response).await;
        (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }

    fn error_text(body: &Value) -> String {
        body.get("error")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string()
    }

    /// 装配没提供直发时,整个域统一 503 并给出可读原因 —— 前端据此隐藏入口。
    #[tokio::test]
    async fn missing_ops_reports_unsupported_whole_domain() {
        let (state, dir) = temp_state("no-ops", None);
        for request in [
            get("/api/direct/inbox"),
            get("/api/direct/inbox/abc/content"),
            ctx(Method::DELETE, "/api/direct/inbox/abc", "", Vec::new()),
            post("/api/direct/reply", serde_json::json!({ "id": "a", "accept": true })),
            post("/api/direct/text", serde_json::json!({ "deviceIds": ["d"], "text": "hi" })),
            post("/api/direct/zip", serde_json::json!({})),
        ] {
            let response = try_routes(&state, &request).await.expect("直发域必须接管该路径");
            let (status, body) = body_json(response).await;
            assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
            assert_eq!(error_text(&body), "当前后端不支持设备间直发");
        }
        // 上传绕过了 `route()`(体不能先读进内存),503 这条必须自己给出来。
        let (status, body) = body_json(
            upload_query(
                &state,
                "deviceIds=d&name=a.txt&size=3",
                b"abc".to_vec(),
            )
            .await,
        )
        .await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(error_text(&body), "当前后端不支持设备间直发");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 流式入口自己补了认证门:没有令牌一律 401,与 `route()` 第 4 步同一条。
    #[tokio::test]
    async fn upload_requires_auth() {
        let (state, dir) = temp_state("upload-auth", Some(Arc::new(FakeOps::default())));
        let request = ctx(
            Method::POST,
            "/api/direct/file",
            "deviceIds=d&name=a.txt&size=3",
            Vec::new(),
        );
        let response = upload(&state, &request, Body::from(b"abc".to_vec())).await;
        let (status, body) = body_json(response).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert_eq!(error_text(&body), "unauthorized");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 不属于直发的路径必须原样放行(排在 `files` 之前,很容易误吞前缀)。
    #[tokio::test]
    async fn other_paths_fall_through() {
        let (state, dir) = temp_state("fallthrough", Some(Arc::new(FakeOps::default())));
        assert!(try_routes(&state, &get("/api/files")).await.is_none());
        assert!(try_routes(&state, &get("/api/directed")).await.is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 打包投送:批次号与目标设备两个都校验,且必须在进状态机之前。
    #[tokio::test]
    async fn zip_route_requires_batch_and_targets() {
        let (state, dir) = temp_state("zip-shape", Some(Arc::new(FakeOps::default())));
        let expected = "需要批次号与 1 ~ 20 台目标设备";
        for body in [
            serde_json::json!({}),
            serde_json::json!({ "batch": "b1" }),
            serde_json::json!({ "batch": "", "deviceIds": ["d"] }),
            serde_json::json!({ "batch": "../etc", "deviceIds": ["d"] }),
            serde_json::json!({ "batch": "b1", "deviceIds": [] }),
        ] {
            let response = try_routes(&state, &post("/api/direct/zip", body)).await.unwrap();
            let (status, body) = body_json(response).await;
            assert_eq!(status, StatusCode::BAD_REQUEST);
            assert_eq!(error_text(&body), expected);
        }
        let too_many: Vec<String> = (0..21).map(|i| format!("d{i}")).collect();
        let response = try_routes(
            &state,
            &post(
                "/api/direct/zip",
                serde_json::json!({ "batch": "b1", "deviceIds": too_many }),
            ),
        )
        .await
        .unwrap();
        assert_eq!(body_json(response).await.0, StatusCode::BAD_REQUEST);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 合法请求原样透传:批次号、去重后的目标、可选包名。
    #[tokio::test]
    async fn zip_route_passes_batch_targets_and_name() {
        let ops = Arc::new(FakeOps::default());
        let (state, dir) = temp_state("zip-ok", Some(Arc::clone(&ops)));
        let response = try_routes(
            &state,
            &post(
                "/api/direct/zip",
                serde_json::json!({ "batch": "b-1", "deviceIds": ["A", "A", "B"], "name": "报告" }),
            ),
        )
        .await
        .unwrap();
        let (status, body) = body_json(response).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["ids"], serde_json::json!(["A", "B"]));
        assert_eq!(ops.calls(), vec!["zip:[\"A\", \"B\"]:b-1:报告".to_string()]);
        // 不给包名时透传 None(由装配层生成默认名)。
        let response = try_routes(
            &state,
            &post(
                "/api/direct/zip",
                serde_json::json!({ "batch": "b-2", "deviceId": "A" }),
            ),
        )
        .await
        .unwrap();
        assert_eq!(body_json(response).await.0, StatusCode::OK);
        assert_eq!(
            ops.calls().last().unwrap(),
            "zip:[\"A\"]:b-2:",
            "缺省包名不该被路由编出来"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 打包模式的上传:`?zip=<batch>` 只暂存,不需要目标设备。
    #[tokio::test]
    async fn file_route_stages_in_zip_mode() {
        let ops = Arc::new(FakeOps::default());
        let (state, dir) = temp_state("zip-stage", Some(Arc::clone(&ops)));
        let response = upload_query(&state, "zip=b1&name=a.txt&size=3", b"abc".to_vec()).await;
        let (status, body) = body_json(response).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["staged"], true);
        assert_eq!(body["count"], 1);
        assert_eq!(ops.calls(), vec!["stage:b1:a.txt:3:3".to_string()]);
        // 暂存文件在装配层被挪进批次目录(这里由假装配忽略),路由自己收尾不留垃圾。
        assert_eq!(
            std::fs::read_dir(dir.join("inbox/.tmp")).unwrap().count(),
            0,
            "暂存目录不该留下临时文件"
        );

        // 参数校验在暂存之前:批次号、名字、声明大小上限。
        for (query, expected) in [
            ("zip=../etc&name=a.txt&size=3", "批次号格式不正确"),
            (
                "zip=b1&name=&size=3",
                "文件参数不正确（名字、大小必填，单文件不超过 10 GB）",
            ),
            (
                "zip=b1&name=a.txt&size=10737418241",
                "文件参数不正确（名字、大小必填，单文件不超过 10 GB）",
            ),
        ] {
            let response = upload_query(&state, query, b"abc".to_vec()).await;
            let (status, body) = body_json(response).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{query}");
            assert_eq!(error_text(&body), expected, "{query}");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// `id` 与 `batchId` 必须二选一。同时给会让「处理了几条」含混,一个都不给则
    /// 无从定位 —— 两种都回同一句提示,校验必须在进状态机之前。
    #[tokio::test]
    async fn reply_requires_exactly_one_of_id_and_batch() {
        let (state, dir) = temp_state("reply-shape", Some(Arc::new(FakeOps::default())));
        let expected = "需要 id 或 batchId（二者取其一）以及 accept";
        for body in [
            serde_json::json!({ "accept": true }),
            serde_json::json!({ "id": "a", "batchId": "b", "accept": true }),
            serde_json::json!({ "id": "a" }),
            serde_json::json!({ "id": "  ", "accept": true }),
        ] {
            let response = try_routes(&state, &post("/api/direct/reply", body))
                .await.expect("直发域必须接管该路径");
            let (status, raw) = body_json(response).await;
            assert_eq!(status, StatusCode::BAD_REQUEST);
            assert_eq!(error_text(&raw), expected);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 另存会写进用户目录,必须已提权 —— 与删除/终端同一道门。
    #[tokio::test]
    async fn reply_save_to_requires_elevation() {
        let ops = Arc::new(FakeOps {
            reply_count: 1,
            ..FakeOps::default()
        });
        let (state, dir) = temp_state("reply-elevate", Some(ops.clone()));
        let mut request = post(
            "/api/direct/reply",
            serde_json::json!({ "id": "abc", "accept": true, "saveTo": "/tmp/out" }),
        );

        // 未提权:403,且不能落到状态机(否则等于绕过门禁写盘)
        let response = try_routes(&state, &request).await.expect("直发域必须接管该路径");
        let (status, body) = body_json(response).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(
            error_text(&body),
            "另存到指定目录需要验证:请用控制令牌或密码完成验证"
        );
        assert!(ops.calls().is_empty(), "403 时不得调用直发服务");

        // 提权后放行,并把原样的 saveTo 交给状态机(规范化在装配层做)
        let cookie = format!("syncx_su={}", state.auth.elevation_cookie());
        request
            .headers
            .insert(header::COOKIE, cookie.parse().unwrap());
        let response = try_routes(&state, &request).await.expect("直发域必须接管该路径");
        let (status, body) = body_json(response).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body.get("count").and_then(Value::as_u64), Some(1));
        assert_eq!(
            ops.calls(),
            vec!["reply:id=Some(\"abc\"),batch=None,accept=true,reason=\"\",saveTo=\"/tmp/out\""
                .to_string()]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 拒绝时不许带 `saveTo`:那时候根本没有文件要落盘,带着它多半是前端状态没清。
    #[tokio::test]
    async fn reply_rejects_save_to_when_declining() {
        let (state, dir) = temp_state("reply-decline", Some(Arc::new(FakeOps::default())));
        let response = try_routes(
            &state,
            &post(
                "/api/direct/reply",
                serde_json::json!({ "id": "a", "accept": false, "saveTo": "/tmp/out" }),
            ),
        )
        .await.expect("直发域必须接管该路径");
        let (status, body) = body_json(response).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(error_text(&body), "只有接收文件时才能指定保存目录");

        // 非字符串同样要挡住,别让 JSON 里的数字一路走到路径拼接
        let response = try_routes(
            &state,
            &post(
                "/api/direct/reply",
                serde_json::json!({ "id": "a", "accept": true, "saveTo": 123 }),
            ),
        )
        .await.expect("直发域必须接管该路径");
        let (status, body) = body_json(response).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(error_text(&body), "保存目录格式不正确");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 处理到 0 条时的文案按模式分叉:整组要说清「这一组都不在了」,单条说「这条」。
    #[tokio::test]
    async fn reply_empty_result_message_depends_on_mode() {
        let (state, dir) = temp_state("reply-empty", Some(Arc::new(FakeOps::default())));

        let response = try_routes(
            &state,
            &post(
                "/api/direct/reply",
                serde_json::json!({ "batchId": "b1", "accept": true }),
            ),
        )
        .await.expect("直发域必须接管该路径");
        let (status, body) = body_json(response).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(error_text(&body), "该组待确认文件不存在或已处理");

        let response = try_routes(
            &state,
            &post(
                "/api/direct/reply",
                serde_json::json!({ "id": "a1", "accept": true }),
            ),
        )
        .await.expect("直发域必须接管该路径");
        let (status, body) = body_json(response).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(error_text(&body), "待确认项不存在或已处理");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 文件直发的参数校验:目标数、大小与流式字节必须自洽 —— 否则会先落一份错位的
    /// 暂存文件,等对端拒收才发现。
    #[tokio::test]
    async fn file_route_validates_targets_name_size_and_body() {
        let ops = Arc::new(FakeOps::default());
        let (state, dir) = temp_state("file", Some(ops.clone()));
        let payload = b"hello".to_vec();
        let bad_params = "文件参数不正确（名字、大小必填，单文件不超过 10 GB）";
        let bad_targets = "需要 1 ~ 20 台目标设备及合法的文件参数";

        for (query, expected) in [
            // 名字为空 / size 为 0 / size 超上限:都是「文件参数」这一档
            ("deviceIds=d1&name=&size=5", bad_params),
            ("deviceIds=d1&name=a.txt&size=0", bad_params),
            (
                "deviceIds=d1&name=a.txt&size=10737418241",
                bad_params,
            ),
            // 参数齐了但没给目标
            ("name=a.txt&size=5", bad_targets),
            ("name=a.txt&size=5&deviceIds=", bad_targets),
            // 目标超过 20 台
            ("deviceIds=d1&deviceIds=d2&deviceIds=d3&deviceIds=d4&deviceIds=d5&deviceIds=d6&deviceIds=d7&deviceIds=d8&deviceIds=d9&deviceIds=d10&deviceIds=d11&deviceIds=d12&deviceIds=d13&deviceIds=d14&deviceIds=d15&deviceIds=d16&deviceIds=d17&deviceIds=d18&deviceIds=d19&deviceIds=d20&deviceIds=d21&name=a.txt&size=5", bad_targets),
        ] {
            let response = upload_query(&state, query, payload.clone()).await;
            let (status, body) = body_json(response).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "query={query}");
            assert_eq!(error_text(&body), expected, "query={query}");
        }

        // 声明大小与流到的字节数不符:拒收并删掉那份半截暂存。
        // 短于声明 / 长于声明各有一条文案,与 Node `stageUpload` 逐字一致。
        for (query, expected) in [
            ("deviceIds=d1&name=a.txt&size=9", "uploaded file does not match declared size"),
            ("deviceIds=d1&name=a.txt&size=4", "uploaded file is larger than declared size"),
        ] {
            let response = upload_query(&state, query, payload.clone()).await;
            let (status, body) = body_json(response).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "query={query}");
            assert_eq!(error_text(&body), expected, "query={query}");
        }
        assert_eq!(
            std::fs::read_dir(dir.join("inbox/.tmp")).unwrap().count(),
            0,
            "大小不符的暂存必须删掉"
        );

        // 批次号只允许 `[A-Za-z0-9_-]`:它会进文件名,不能带分隔符
        let response = upload_query(
            &state,
            "deviceIds=d1&name=a.txt&size=5&batch=bad%20batch",
            payload.clone(),
        )
        .await;
        let (status, body) = body_json(response).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(error_text(&body), "批次号格式不正确");
        assert!(ops.calls().is_empty(), "校验失败不得落盘");

        // 合法请求:`deviceId` 与 `deviceIds` 合并去重并保持顺序;盘上长度必须等于声明值。
        let response = upload_query(
            &state,
            "deviceId=d0&deviceIds=d1&deviceIds=d0&name=a.txt&size=5&batch=b-1_x",
            payload.clone(),
        )
        .await;
        let (status, body) = body_json(response).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body.get("ids").unwrap().as_array().unwrap().len(), 2);
        assert_eq!(
            ops.calls(),
            vec![r#"file:["d0", "d1"]:a.txt:5:5:batch=b-1_x:external=false"#.to_string()]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 文本直发:目标 1 ~ 20 台,正文必须是字符串(空串允许,状态机自己判)。
    #[tokio::test]
    async fn text_route_validates_targets_and_text() {
        let (state, dir) = temp_state("text", Some(Arc::new(FakeOps::default())));
        let bad = "需要 1 ~ 20 台目标设备和文本内容";
        let many: Vec<String> = (0..21).map(|i| format!("d{i}")).collect();

        for body in [
            serde_json::json!({ "deviceIds": [], "text": "hi" }),
            serde_json::json!({ "deviceIds": many, "text": "hi" }),
            serde_json::json!({ "deviceIds": ["d1"] }),
            serde_json::json!({ "deviceIds": ["d1"], "text": 42 }),
        ] {
            let response =
                try_routes(&state, &post("/api/direct/text", body)).await.expect("直发域必须接管该路径");
            let (status, raw) = body_json(response).await;
            assert_eq!(status, StatusCode::BAD_REQUEST);
            assert_eq!(error_text(&raw), bad);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 收件箱:文本按纯文本给(前端直接展示),文件按附件下载并做 UTF-8 文件名编码。
    /// 正文按路径流式回,`Content-Length` 取装配层给的字节数。
    #[tokio::test]
    async fn content_serves_text_inline_and_file_as_attachment() {
        let (state, dir) = temp_state("content-text", None);
        let text_path = dir.join("note.txt");
        std::fs::write(&text_path, "你好").unwrap();
        let ops = Arc::new(FakeOps {
            content: Some((
                serde_json::json!({ "kind": "text", "name": "note" }),
                text_path.clone(),
                6,
            )),
            ..FakeOps::default()
        });
        let mut deps_state = state;
        deps_state.deps.ops = Some(ops as Arc<dyn ControlOps>);
        let response = try_routes(&deps_state, &get("/api/direct/inbox/abc/content"))
            .await.expect("直发域必须接管该路径");
        let (status, headers, bytes) = body_bytes(response).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            headers.get(header::CONTENT_TYPE).unwrap(),
            "text/plain; charset=utf-8"
        );
        assert!(headers.get(header::CONTENT_DISPOSITION).is_none());
        assert_eq!(headers.get(header::CACHE_CONTROL).unwrap(), "no-store");
        assert_eq!(String::from_utf8(bytes).unwrap(), "你好");

        let (state, dir2) = temp_state("content-file", None);
        let file_path = dir2.join("report.xlsx");
        std::fs::write(&file_path, [1u8, 2, 3]).unwrap();
        let ops = Arc::new(FakeOps {
            content: Some((
                serde_json::json!({ "kind": "file", "name": "报表 (1).xlsx" }),
                file_path.clone(),
                3,
            )),
            ..FakeOps::default()
        });
        let mut state2 = state;
        state2.deps.ops = Some(ops as Arc<dyn ControlOps>);
        let response = try_routes(&state2, &get("/api/direct/inbox/abc/content"))
            .await.expect("直发域必须接管该路径");
        let (status, headers, bytes) = body_bytes(response).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            headers.get(header::CONTENT_TYPE).unwrap(),
            "application/octet-stream"
        );
        assert_eq!(
            headers.get(header::CONTENT_DISPOSITION).unwrap(),
            "attachment; filename*=UTF-8''%E6%8A%A5%E8%A1%A8%20%281%29.xlsx"
        );
        assert_eq!(headers.get(header::CONTENT_LENGTH).unwrap(), "3");
        assert_eq!(bytes, vec![1u8, 2, 3]);
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&dir2);
    }

    /// 条目不存在一律 404,而且**不能**透出内部错误:`direct_content` 的失败原因
    /// 里可能带磁盘路径。
    #[tokio::test]
    async fn missing_entries_are_404_without_leaking_details() {
        let (state, dir) = temp_state("missing", Some(Arc::new(FakeOps::default())));

        let response =
            try_routes(&state, &get("/api/direct/inbox/abc/content")).await.expect("直发域必须接管该路径");
        let (status, body) = body_json(response).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(error_text(&body), "收件箱条目不存在");

        let response = try_routes(
            &state,
            &ctx(Method::DELETE, "/api/direct/inbox/abc", "", Vec::new()),
        )
        .await.expect("直发域必须接管该路径");
        let (status, body) = body_json(response).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(error_text(&body), "收件箱条目不存在");

        let response =
            try_routes(&state, &post("/api/direct/cancel", serde_json::json!({ "id": "x" })))
                .await.expect("直发域必须接管该路径");
        let (status, body) = body_json(response).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(
            error_text(&body),
            "该投送不在排队中(可能已发出或已结束)"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 取消必须带 id;带斜杠的 id 在 DELETE 上直接不当条目(id 是单段路径)。
    #[tokio::test]
    async fn cancel_and_delete_reject_malformed_ids() {
        let (state, dir) = temp_state("bad-ids", Some(Arc::new(FakeOps::default())));

        let response = try_routes(&state, &post("/api/direct/cancel", serde_json::json!({})))
            .await.expect("直发域必须接管该路径");
        let (status, body) = body_json(response).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(error_text(&body), "缺少投送 id");

        // `a/b` 不是条目 id,交给后续路由(而不是当成 id 去删)
        assert!(try_routes(
            &state,
            &ctx(Method::DELETE, "/api/direct/inbox/a/b", "", Vec::new())
        )
        .await
        .is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 快照原样透传:`inbox` 的 JSON 形状由装配层决定,路由不再包一层。
    #[tokio::test]
    async fn snapshot_passes_through_untouched() {
        let ops = Arc::new(FakeOps {
            snapshot: Some(serde_json::json!({ "items": [{ "id": "a" }], "queued": [] })),
            ..FakeOps::default()
        });
        let (state, dir) = temp_state("snapshot", Some(ops));
        let response = try_routes(&state, &get("/api/direct/inbox")).await.expect("直发域必须接管该路径");
        let (status, body) = body_json(response).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, serde_json::json!({ "items": [{ "id": "a" }], "queued": [] }));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 与 Node `encodeURIComponent(name).replace(/['()]/g, '%XX')` 逐字节一致:
    /// 两边后端给出的 `Content-Disposition` 必须能让同一个浏览器存成同一个文件名。
    #[test]
    fn percent_encode_matches_encode_uri_component() {
        assert_eq!(percent_encode_name("a b.txt"), "a%20b.txt");
        // `!*` 是 encodeURIComponent 不转义的少数符号,`'()` 被 Node 额外替换掉
        assert_eq!(percent_encode_name("a!b*c"), "a!b*c");
        assert_eq!(percent_encode_name("it's (1).txt"), "it%27s%20%281%29.txt");
        assert_eq!(percent_encode_name("报表.xlsx"), "%E6%8A%A5%E8%A1%A8.xlsx");
    }

    /// 带提权 cookie 的请求(其余字段与 `post` 相同)。
    fn elevated_post(state: &AppState, body: Value) -> Ctx {
        let mut request = post("/api/direct/send-path", body);
        let cookie = format!("syncx_su={}", state.auth.elevation_cookie());
        request.headers.insert(header::COOKIE, cookie.parse().unwrap());
        request
    }

    /// 按本机路径发送等于「读任意文件再外发」:没有提权一律 403,文案与 Node 一致。
    #[tokio::test]
    async fn send_path_requires_elevation() {
        let (state, dir) = temp_state("send-path-auth", Some(Arc::new(FakeOps::default())));
        let file = dir.join("payload.bin");
        std::fs::write(&file, b"abc").unwrap();
        let body = serde_json::json!({
            "deviceIds": ["d"],
            "path": file.to_string_lossy(),
        });
        let mut forged = post("/api/direct/send-path", body.clone());
        forged
            .headers
            .insert(header::COOKIE, "syncx_su=forged".parse().unwrap());
        for request in [post("/api/direct/send-path", body), forged] {
            let response = try_routes(&state, &request).await.expect("直发域必须接管该路径");
            let (status, body) = body_json(response).await;
            assert_eq!(status, StatusCode::FORBIDDEN);
            assert_eq!(
                error_text(&body),
                "按本机路径发送需要验证:请用控制令牌或密码完成验证"
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 路径与目标的校验顺序、文案与 Node 逐条对齐。
    #[tokio::test]
    async fn send_path_validates_path_batch_and_targets() {
        let (state, dir) = temp_state("send-path-shape", Some(Arc::new(FakeOps::default())));
        // config.json 就在 dir 下:daemon 数据目录里的文件必须拒绝。
        let inside = dir.join("config.json");
        std::fs::write(&inside, b"{}").unwrap();
        let empty = dir.join("empty.txt");
        std::fs::write(&empty, b"").unwrap();
        let sub = dir.join("subdir");
        std::fs::create_dir_all(&sub).unwrap();

        let cases: Vec<(Value, &str)> = vec![
            (serde_json::json!({ "deviceIds": ["d"] }), "需要文件路径"),
            (
                serde_json::json!({ "deviceIds": ["d"], "path": "relative/path.bin" }),
                "请填写绝对路径（指 daemon 所在机器）",
            ),
            (
                serde_json::json!({
                    "deviceIds": ["d"],
                    "path": dir.join("missing.bin").to_string_lossy(),
                }),
                "文件不存在或不可读",
            ),
            (
                serde_json::json!({ "deviceIds": ["d"], "path": sub.to_string_lossy() }),
                "只支持普通文件",
            ),
            (
                serde_json::json!({ "deviceIds": ["d"], "path": empty.to_string_lossy() }),
                "空文件没有内容可发",
            ),
            (
                serde_json::json!({ "deviceIds": ["d"], "path": inside.to_string_lossy() }),
                "不能发送 daemon 数据目录里的文件",
            ),
        ];
        for (body, expected) in cases {
            let response = try_routes(&state, &elevated_post(&state, body))
                .await.expect("直发域必须接管该路径");
            let (status, body) = body_json(response).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{expected}");
            assert_eq!(error_text(&body), expected);
        }

        // 文件本身合法,再单独校验目标数与批次号。
        let outside = std::env::temp_dir().join(format!(
            "syncx-send-path-shape-{}.bin",
            std::process::id()
        ));
        std::fs::write(&outside, b"abc").unwrap();
        let response = try_routes(
            &state,
            &elevated_post(
                &state,
                serde_json::json!({ "path": outside.to_string_lossy() }),
            ),
        )
        .await.expect("直发域必须接管该路径");
        let (status, body) = body_json(response).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(error_text(&body), "需要 1 ~ 20 台目标设备");

        let response = try_routes(
            &state,
            &elevated_post(
                &state,
                serde_json::json!({
                    "deviceIds": ["d"],
                    "path": outside.to_string_lossy(),
                    "batch": "../etc",
                }),
            ),
        )
        .await.expect("直发域必须接管该路径");
        let (status, body) = body_json(response).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(error_text(&body), "批次号格式不正确");
        let _ = std::fs::remove_file(&outside);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 成功路径:external=true 交给状态机,响应顺手续期提权 cookie(滑动窗口)。
    #[tokio::test]
    async fn send_path_dispatches_as_external_and_renews_cookie() {
        let ops = Arc::new(FakeOps::default());
        let (state, dir) = temp_state("send-path-ok", Some(Arc::clone(&ops)));
        let outside = std::env::temp_dir().join(format!(
            "syncx-send-path-ok-{}-{}.bin",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::write(&outside, b"hello").unwrap();

        let response = try_routes(
            &state,
            &elevated_post(
                &state,
                serde_json::json!({
                    "deviceIds": ["B"],
                    "path": outside.to_string_lossy(),
                    "batch": "b1",
                }),
            ),
        )
        .await.expect("直发域必须接管该路径");
        let (status, headers, _) = body_bytes(response).await;
        assert_eq!(status, StatusCode::OK);
        assert!(
            headers
                .get_all(header::SET_COOKIE)
                .iter()
                .filter_map(|v| v.to_str().ok())
                .any(|v| v.starts_with("syncx_su=")),
            "成功请求应续期提权 cookie"
        );
        let calls = ops.calls();
        let call = calls.last().expect("应转到装配层");
        assert!(call.starts_with("file:[\"B\"]:"), "{call}");
        assert!(call.contains(":5:5:"), "盘上长度要如实上报:{call}");
        assert!(call.ends_with("batch=b1:external=true"), "{call}");
        let _ = std::fs::remove_file(&outside);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
