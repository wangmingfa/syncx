// 直发收件侧的量盘(statvfs):提议到达与用户确认时各量一次,盘装不下就别收。
// 对齐 Node src/disk.ts 的 freeBytesAt 与 Rust 直发服务的 free_bytes_at。
//
// 为什么不复用 api 包 platform.c 的同款函数:direct 包的测试只链接本包的
// native stub(`moon test` 的依赖闭包不含 api),共享符号会让 direct 单独测试时
// 链接失败。两边各留一份二十行的小函数,比给测试再造一套假链接简单。
//
// Windows 无 statvfs:固定 -1(=「查不到」),上层按「无意见」放行 ——
// 守卫不能因为自己读不到而比没有守卫时更糟。
#include <stdint.h>
#include <string.h>
#include <stdlib.h>
#if !defined(_WIN32) && !defined(_WIN64)
#include <sys/statvfs.h>
#endif

int64_t syncx_direct_free_bytes_at(const uint8_t *path, int32_t len) {
#if defined(_WIN32) || defined(_WIN64)
  (void)path;
  (void)len;
  return -1;
#else
  if (path == NULL || len <= 0) {
    return -1;
  }
  char stack_buf[1024];
  char *buf = stack_buf;
  if (len >= (int32_t)sizeof(stack_buf)) {
    buf = (char *)malloc((size_t)len + 1);
    if (buf == NULL) {
      return -1;
    }
  }
  memcpy(buf, path, (size_t)len);
  buf[len] = '\0';
  struct statvfs st;
  int64_t out = -1;
  if (statvfs(buf, &st) == 0) {
    // f_frsize 是块大小(部分平台为 0,回退 f_bsize);f_bavail 是非特权可用块。
    uint64_t frsize = st.f_frsize != 0 ? (uint64_t)st.f_frsize : (uint64_t)st.f_bsize;
    out = (int64_t)((uint64_t)st.f_bavail * frsize);
  }
  if (buf != stack_buf) {
    free(buf);
  }
  return out;
#endif
}