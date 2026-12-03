//! 接收侧的磁盘空间守卫:入向体积不足时不开始收,宁可推迟也不写到一半失败。
//!
//! 与 Node 的 `checkDiskSpace` / MoonBit 的 `daemon/diskguard.mbt` 同一口径:
//!
//!  - **净需**而不是总量。调用方(会话层)算的是 `Σ max(0, 目标尺寸 − 被覆盖本地
//!    尺寸 − 盘上已收中间态)`,本模块只负责「这块盘还放不放得下这么多」。
//!  - **留水位**。盘写满的后果不是「这一条失败」,而是整个 daemon(索引库、历史、
//!    回收站)一起坏掉,所以要求可用空间 ≥ 净需 + [`DISK_GUARD_HEADROOM_BYTES`]。
//!  - **量不到盘就放行**。守卫是防御性的:拿不到结论时退回「不拦」,与没有这道
//!    守卫的行为一致,不会把同步卡死在一条读不出容量的路径上(网络盘、受限沙箱、
//!    非 Unix 平台都可能读不出)。
//!
//! 平台差异是刻意的:Unix 走 `statvfs`(macOS / Linux / Android 都有);Windows
//! 暂不实现 —— 那需要 `GetDiskFreeSpaceExW`,而这条分支在开发机上无法编译验证,
//! 写一份没人跑过的 FFI 比「放行」更危险。README 的能力表按此如实标注。

use std::path::Path;

/// 守卫要求保留的可用水位。
///
/// 256MB 的取法:一次典型同步的单个文件远小于它,而盘写满会让索引库(几十 MB 级)
/// 与历史追加同时失败 —— 那时连「为什么不同步」都写不进日志。
pub const DISK_GUARD_HEADROOM_BYTES: u64 = 256 * 1024 * 1024;

/// 给定路径所在文件系统的可用字节数。读不出返回 `None`。
#[cfg(unix)]
pub fn free_bytes_at(path: &Path) -> Option<u64> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let raw = CString::new(path.as_os_str().as_bytes()).ok()?;
    // SAFETY:`raw` 是有效的 NUL 结尾字符串,`buf` 是合法的 statvfs 结构体;
    // statvfs 只写 `buf`,不保留 `path` 的引用。
    let mut buf: libc::statvfs = unsafe { std::mem::zeroed() };
    let rc = unsafe { libc::statvfs(raw.as_ptr(), &mut buf) };
    if rc != 0 {
        return None;
    }
    // `f_bavail` 是「非特权用户可用块数」,比 `f_bfree` 更贴近实际能写的量。
    Some((buf.f_bavail as u64).saturating_mul(buf.f_frsize as u64))
}

/// 非 Unix:读不出容量,守卫放行。
#[cfg(not(unix))]
pub fn free_bytes_at(_path: &Path) -> Option<u64> {
    None
}

/// 这块盘还能不能接下 `needed` 净字节。
///
/// `needed == 0` 直接放行,不去碰文件系统:绝大多数轮次(纯删除、纯外推、全在途)
/// 都是 0,量盘本身是系统调用,不该在热路径上白付。
pub fn disk_allows(path: &Path, needed: u64) -> bool {
    if needed == 0 {
        return true;
    }
    match free_bytes_at(path) {
        Some(free) => free >= needed.saturating_add(DISK_GUARD_HEADROOM_BYTES),
        None => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zero_need_always_passes() {
        // 即使路径不存在也放行:净需为 0 时根本不该去量盘
        assert!(disk_allows(Path::new("/definitely/not/here"), 0));
    }

    #[cfg(unix)]
    #[test]
    fn temp_dir_reports_some_free_bytes() {
        let free = free_bytes_at(&std::env::temp_dir()).expect("临时目录应能量出可用空间");
        assert!(free > 0);
    }

    #[cfg(unix)]
    #[test]
    fn absurd_need_is_refused_and_tiny_need_is_accepted() {
        let dir = std::env::temp_dir();
        assert!(!disk_allows(&dir, u64::MAX / 2), "天量需求必须被拦下");
        assert!(disk_allows(&dir, 1), "1 字节需求不该被拦");
    }

    #[cfg(not(unix))]
    #[test]
    fn unknown_capacity_lets_everything_through() {
        // 量不到盘 = 放行:守卫是防御性的,不能反过来把同步卡死
        assert!(disk_allows(Path::new("/whatever"), u64::MAX / 2));
    }
}
