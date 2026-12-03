// 控制端口可用性预检(同步 FFI)。
//
// 为什么需要它:控制端口的 bind 交给 `@http.Server`(moonbitlang/async 的
// worker 线程池)。在当前版本(0.22.5)上,**port 已被占用时那次 bind 的唤醒
// 会丢**:进程既不报错也不退出,只是静默挂住(实测 macOS 15 + 本仓二进制)。
// 启动前的这个预检把那种情况变成一条可读错误 + 退出码 1。
//
// 判定方式用 `connect(2)` 而不是「试着 bind 一下」:
//   * 能连上 → 有人在监听 → 占用;
//   * ECONNREFUSED → 没人监听(端口空闲;**TIME_WAIT 残留也是这个结果**,
//     不会误判成占用 —— 而 bind 探路在 BSD/macOS 上会被 SO_REUSEADDR 骗过,
//     两个都设了该选项的 socket 可以绑同一地址);
//   * 其它错误/超时 → 未知(保守地不拦,交给后续 bind 自己决定)。
//
// 返回:0 = 空闲;1 = 被占用;-1 = 未知(地址不可解析 / 探测失败)。
#include "moonbit.h"

#include <stdio.h>
#include <string.h>
#include <stdlib.h>

#if defined(_WIN32) || defined(_WIN64)
#include <winsock2.h>
#include <ws2tcpip.h>
typedef SOCKET syncx_fd_t;
#define SYNX_INVALID_FD INVALID_SOCKET
#else
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <netinet/in.h>
#include <sys/select.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <unistd.h>
typedef int syncx_fd_t;
#define SYNX_INVALID_FD (-1)
#endif

#define SYNEX_PROBE_TIMEOUT_MS 300

#if defined(_WIN32) || defined(_WIN64)
static void syncx_sock_close(syncx_fd_t fd) { closesocket(fd); }
#else
static void syncx_sock_close(syncx_fd_t fd) { close(fd); }
#endif

// 非阻塞 connect 之后最多等 `timeout_ms`:1 = 已连接,0 = 超时,-1 = 报错
// (errno 由调用方经 SO_ERROR 读)。
static int syncx_wait_connect(syncx_fd_t fd, int timeout_ms) {
  fd_set wfds;
  FD_ZERO(&wfds);
  FD_SET(fd, &wfds);
  struct timeval tv;
  tv.tv_sec = timeout_ms / 1000;
  tv.tv_usec = (timeout_ms % 1000) * 1000;
  int rc = select((int)fd + 1, NULL, &wfds, NULL, &tv);
  return rc > 0 ? 1 : (rc == 0 ? 0 : -1);
}

// 探测 host:port 是否有人监听。host 为空/`0.0.0.0` 视作本机回环。
int syncx_probe_port(moonbit_bytes_t host_bytes, int32_t host_len,
                     int32_t port) {
  char host[256];
  int32_t len = host_len;
  if (len < 0 || len >= (int32_t)sizeof(host)) {
    return -1;
  }
  memcpy(host, host_bytes, (size_t)len);
  host[len] = '\0';
  if (host[0] == '\0' || strcmp(host, "0.0.0.0") == 0 ||
      strcmp(host, "::") == 0) {
    strcpy(host, "127.0.0.1");
  }

#if defined(_WIN32) || defined(_WIN64)
  WSADATA wsa;
  if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) {
    return -1;
  }
#endif

  char port_str[16];
  snprintf(port_str, sizeof(port_str), "%d", (int)port);

  struct addrinfo hints;
  memset(&hints, 0, sizeof(hints));
  hints.ai_family = AF_UNSPEC;
  hints.ai_socktype = SOCK_STREAM;
  hints.ai_flags = AI_NUMERICHOST; // 只认数字地址:不做 DNS,避免启动期解析抖动

  struct addrinfo *res = NULL;
  int result = -1;
  if (getaddrinfo(host, port_str, &hints, &res) != 0 || res == NULL) {
    goto done;
  }

  for (struct addrinfo *ai = res; ai != NULL; ai = ai->ai_next) {
    syncx_fd_t fd = socket(ai->ai_family, ai->ai_socktype, ai->ai_protocol);
    if (fd == SYNX_INVALID_FD) {
      continue;
    }
#if !defined(_WIN32) && !defined(_WIN64)
    int flags = fcntl(fd, F_GETFL, 0);
    if (flags >= 0) {
      fcntl(fd, F_SETFL, flags | O_NONBLOCK);
    }
#endif
    int rc = connect(fd, ai->ai_addr, (int)ai->ai_addrlen);
    if (rc == 0) {
      // 立刻连上 = 确实有人在听
      syncx_sock_close(fd);
      result = 1;
      break;
    }
#if defined(_WIN32) || defined(_WIN64)
    int in_progress = (WSAGetLastError() == WSAEWOULDBLOCK);
#else
    int in_progress = (errno == EINPROGRESS);
#endif
    if (!in_progress) {
      // 常见的是 ECONNREFUSED:没人监听(含 TIME_WAIT 残留)
#if defined(_WIN32) || defined(_WIN64)
      int refused = (WSAGetLastError() == WSAECONNREFUSED);
#else
      int refused = (errno == ECONNREFUSED);
#endif
      syncx_sock_close(fd);
      if (refused) {
        result = 0;
        break;
      }
      continue;
    }
    if (syncx_wait_connect(fd, SYNEX_PROBE_TIMEOUT_MS) == 1) {
      int err = 0;
      socklen_t err_len = (socklen_t)sizeof(err);
      if (getsockopt(fd, SOL_SOCKET, SO_ERROR, (char *)&err, &err_len) != 0) {
        err = -1;
      }
      syncx_sock_close(fd);
      if (err == 0) {
        result = 1; // 连上了
        break;
      }
#if defined(_WIN32) || defined(_WIN64)
      if (err == WSAECONNREFUSED) {
#else
      if (err == ECONNREFUSED) {
#endif
        result = 0;
        break;
      }
      continue;
    }
    // 超时:当作未知,不拦(可能是防火墙丢包,也可能根本没有监听者)
    syncx_sock_close(fd);
  }

done:
  if (res != NULL) {
    freeaddrinfo(res);
  }
#if defined(_WIN32) || defined(_WIN64)
  WSACleanup();
#endif
  return result;
}
