///|
/// 收件前的空闲余量下限(与 Node `DISK_GUARD_MIN_FREE_BYTES`、Rust 直发服务同值):
/// 留出索引/日志/系统运行的余地,让「盘快满了」提前到提议阶段失败,
/// 而不是传到一半写失败、留下反复重试的半截文件。
pub const DISK_GUARD_MIN_FREE_BYTES : Int64 = 256L * 1024L * 1024L

///|
/// 量盘(实现见 disk.c):statvfs 的 f_bavail * f_frsize,即非特权进程还能写
/// 多少字节。
#borrow(path)
extern "C" fn c_free_bytes_at(path : Bytes, len : Int32) -> Int64 = "syncx_direct_free_bytes_at"

///|
/// 目录所在分区的可用字节。取不到(statvfs 失败 / Windows 未实现)= None,
/// 调用方必须按「无意见」放行 —— 与 Node `freeBytesAt` 返回 undefined 同口径。
pub fn free_bytes_at(dir : String) -> Int64? {
  let bytes = @utf8.encode(dir)
  let value = c_free_bytes_at(bytes, bytes.length())
  if value < 0L {
    None
  } else {
    Some(value)
  }
}