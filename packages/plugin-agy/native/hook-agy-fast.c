//go:build ignore

/*
 * Ultra-fast zero-dependency POSIX thin client for Antigravity (AGY) lifecycle hooks.
 *
 * Eliminates the ~42 ms Node.js cold-start overhead on every SessionStart / PreInvocation / Stop
 * by forwarding stdin directly to the persistent `magic-memoryd` Unix Domain Socket (`hook.sock`).
 *
 * Strict fail-open guarantees:
 * 1. Instant recursion guard (~0.3 ms): AGY_INTERNAL_INVOCATION=1 or MAGIC_MEMORY_INTERNAL=1
 *    writes "{}\n" and exits 0 immediately without touching sockets or Node.
 * 2. Custom MAGIC_MEMORY_DB isolation: falls back directly to standalone `node hook-agy.mjs`
 *    unless MAGIC_MEMORY_HOOK_SOCK is explicitly set.
 * 3. Seamless Node.js fallback: if the daemon socket is unavailable, refuses connection, times
 *    out, or signals DB mismatch (0-byte EOF), replays buffered stdin into `node hook-agy.mjs`.
 * 4. Ultimate fail-open: if even fallback execution fails, outputs "{}\n" and exits 0.
 */

#include <errno.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <sys/types.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

#ifdef __APPLE__
#include <mach-o/dyld.h>
#endif

#define INITIAL_BUF_CAP 8192
#define MAX_STDIN_BYTES (2 * 1024 * 1024)
#define MAX_RESP_BYTES (4 * 1024 * 1024)
#define PIPE_INLINE_LIMIT 16384
#define MAX_UNIX_SUN_PATH_BYTES 96
#define DAEMON_SEND_TIMEOUT_SEC 2
#define DAEMON_READ_TIMEOUT_SEC 3
#define DAEMON_READ_TIMEOUT_MS 3000

static void write_all(int fd, const char *buf, size_t len) {
  size_t off = 0;
  while (off < len) {
    ssize_t n = write(fd, buf + off, len - off);
    if (n < 0) {
      if (errno == EINTR) continue;
      return;
    }
    if (n == 0) return;
    off += (size_t)n;
  }
}

static int write_all_checked(int fd, const char *buf, size_t len) {
  size_t off = 0;
  while (off < len) {
    ssize_t n = write(fd, buf + off, len - off);
    if (n < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    if (n == 0) return -1;
    off += (size_t)n;
  }
  return 0;
}

static void fail_open_exit(void) {
  write_all(STDOUT_FILENO, "{}\n", 3);
  _exit(0);
}

static int env_is_one(const char *name) {
  const char *v = getenv(name);
  return v != NULL && v[0] == '1' && v[1] == '\0';
}

static char *read_all_fd(int fd, size_t max_bytes, size_t *out_len) {
  size_t cap = INITIAL_BUF_CAP;
  size_t len = 0;
  char *buf = (char *)malloc(cap);
  if (!buf) return NULL;

  for (;;) {
    if (len == cap) {
      if (cap >= max_bytes) break;
      size_t next_cap = cap * 2;
      if (next_cap > max_bytes) next_cap = max_bytes;
      char *grown = (char *)realloc(buf, next_cap);
      if (!grown) {
        free(buf);
        return NULL;
      }
      buf = grown;
      cap = next_cap;
    }
    ssize_t n = read(fd, buf + len, cap - len);
    if (n < 0) {
      if (errno == EINTR) continue;
      free(buf);
      return NULL;
    }
    if (n == 0) break;
    len += (size_t)n;
  }

  *out_len = len;
  return buf;
}

static int64_t monotonic_now_ms(void) {
  struct timespec ts;
  if (clock_gettime(CLOCK_MONOTONIC, &ts) == 0) {
    return (int64_t)ts.tv_sec * 1000 + (int64_t)(ts.tv_nsec / 1000000);
  }
  struct timeval tv;
  if (gettimeofday(&tv, NULL) == 0) {
    return (int64_t)tv.tv_sec * 1000 + (int64_t)(tv.tv_usec / 1000);
  }
  return 0;
}

static char *read_all_socket_timeout(int fd, size_t max_bytes, int timeout_ms, size_t *out_len) {
  size_t cap = INITIAL_BUF_CAP;
  size_t len = 0;
  char *buf = (char *)malloc(cap);
  if (!buf) return NULL;

  int64_t deadline = monotonic_now_ms() + (int64_t)timeout_ms;

  for (;;) {
    if (len == cap) {
      if (cap >= max_bytes) break;
      size_t next_cap = cap * 2;
      if (next_cap > max_bytes) next_cap = max_bytes;
      char *grown = (char *)realloc(buf, next_cap);
      if (!grown) {
        free(buf);
        return NULL;
      }
      buf = grown;
      cap = next_cap;
    }

    int64_t remaining = deadline - monotonic_now_ms();
    if (remaining <= 0) {
      free(buf);
      return NULL;
    }
    struct pollfd pfd;
    pfd.fd = fd;
    pfd.events = POLLIN;
    pfd.revents = 0;
    int pr = poll(&pfd, 1, (int)remaining);
    if (pr < 0) {
      if (errno == EINTR) continue;
      free(buf);
      return NULL;
    }
    if (pr == 0) {
      free(buf);
      return NULL;
    }

    ssize_t n = read(fd, buf + len, cap - len);
    if (n < 0) {
      if (errno == EINTR) continue;
      free(buf);
      return NULL;
    }
    if (n == 0) break;
    len += (size_t)n;
  }

  *out_len = len;
  return buf;
}

static uint32_t fnv1a_32(const char *s) {
  uint32_t h = 2166136261u;
  for (const unsigned char *p = (const unsigned char *)s; *p != '\0'; p++) {
    h ^= (uint32_t)(*p);
    h *= 16777619u;
  }
  return h;
}

static void strip_trailing_slashes(char *path) {
  size_t len = strlen(path);
  while (len > 1 && path[len - 1] == '/') {
    path[len - 1] = '\0';
    len--;
  }
}

/* Strip protocol frame delimiters (\t, \r, \n) from header field values. */
static size_t sanitize_header_field(const char *src, char *dst, size_t dst_cap) {
  if (dst_cap == 0) return 0;
  size_t out = 0;
  if (src != NULL) {
    for (size_t i = 0; src[i] != '\0' && out + 1 < dst_cap; i++) {
      unsigned char ch = (unsigned char)src[i];
      if (ch == '\t' || ch == '\r' || ch == '\n') continue;
      dst[out++] = (char)ch;
    }
  }
  dst[out] = '\0';
  return out;
}

static int resolve_socket_path(char *out, size_t out_cap) {
  const char *explicit_sock = getenv("MAGIC_MEMORY_HOOK_SOCK");
  if (explicit_sock && explicit_sock[0] != '\0') {
    size_t n = strlen(explicit_sock);
    if (n == 0 || n >= out_cap) return -1;
    memcpy(out, explicit_sock, n + 1);
    return 0;
  }

  char shared_home[PATH_MAX];
  const char *mm_home = getenv("MAGIC_MEMORY_PROFILE");
  if (!mm_home || mm_home[0] == '\0') {
    mm_home = getenv("MAGIC_MEMORY_HOME");
  }
  if (mm_home && mm_home[0] != '\0') {
    int n = 0;
    if (mm_home[0] == '/') {
      n = snprintf(shared_home, sizeof(shared_home), "%s", mm_home);
    } else {
      char cwd[PATH_MAX];
      if (!getcwd(cwd, sizeof(cwd))) return -1;
      strip_trailing_slashes(cwd);
      n = (strcmp(cwd, "/") == 0)
        ? snprintf(shared_home, sizeof(shared_home), "/%s", mm_home)
        : snprintf(shared_home, sizeof(shared_home), "%s/%s", cwd, mm_home);
    }
    if (n <= 0 || (size_t)n >= sizeof(shared_home)) return -1;
    strip_trailing_slashes(shared_home);
  } else {
    const char *home = getenv("HOME");
    if (!home || home[0] == '\0') return -1;
    char home_clean[PATH_MAX];
    int hn = snprintf(home_clean, sizeof(home_clean), "%s", home);
    if (hn <= 0 || (size_t)hn >= sizeof(home_clean)) return -1;
    strip_trailing_slashes(home_clean);
    int n = (strcmp(home_clean, "/") == 0)
      ? snprintf(shared_home, sizeof(shared_home), "/.magic-memory")
      : snprintf(shared_home, sizeof(shared_home), "%s/.magic-memory", home_clean);
    if (n <= 0 || (size_t)n >= sizeof(shared_home)) return -1;
  }

  char preferred[PATH_MAX];
  int pn = (strcmp(shared_home, "/") == 0)
    ? snprintf(preferred, sizeof(preferred), "/hook.sock")
    : snprintf(preferred, sizeof(preferred), "%s/hook.sock", shared_home);
  if (pn <= 0 || (size_t)pn >= sizeof(preferred)) return -1;

  if ((size_t)pn < MAX_UNIX_SUN_PATH_BYTES && (size_t)pn < out_cap) {
    memcpy(out, preferred, (size_t)pn + 1);
    return 0;
  }

  uint32_t hash = fnv1a_32(shared_home);
  int fn = snprintf(out, out_cap, "/tmp/mm-%lu/mm-%08x.sock", (unsigned long)getuid(), hash);
  return (fn > 0 && (size_t)fn < out_cap) ? 0 : -1;
}

static int resolve_fallback_script(char *out, size_t out_cap) {
  const char *plugin_root = getenv("PLUGIN_ROOT");
  if (plugin_root && plugin_root[0] != '\0') {
    int n = snprintf(out, out_cap, "%s/dist/hook-agy.mjs", plugin_root);
    if (n > 0 && (size_t)n < out_cap && access(out, R_OK) == 0) return 0;
  }

  if (access("./dist/hook-agy.mjs", R_OK) == 0) {
    if (strlen("./dist/hook-agy.mjs") < out_cap) {
      strcpy(out, "./dist/hook-agy.mjs");
      return 0;
    }
  }

  /* Sibling of current executable (used during local monorepo builds/tests). */
  char self_path[PATH_MAX];
  self_path[0] = '\0';
#ifdef __APPLE__
  uint32_t sz = (uint32_t)sizeof(self_path);
  if (_NSGetExecutablePath(self_path, &sz) == 0) {
    char *slash = strrchr(self_path, '/');
    if (slash) {
      *slash = '\0';
      int n = snprintf(out, out_cap, "%s/hook-agy.mjs", self_path);
      if (n > 0 && (size_t)n < out_cap && access(out, R_OK) == 0) return 0;
    }
  }
#elif defined(__linux__)
  ssize_t rlen = readlink("/proc/self/exe", self_path, sizeof(self_path) - 1);
  if (rlen > 0) {
    self_path[rlen] = '\0';
    char *slash = strrchr(self_path, '/');
    if (slash) {
      *slash = '\0';
      int n = snprintf(out, out_cap, "%s/hook-agy.mjs", self_path);
      if (n > 0 && (size_t)n < out_cap && access(out, R_OK) == 0) return 0;
    }
  }
#endif

  const char *home = getenv("HOME");
  if (home && home[0] != '\0') {
    int n = snprintf(out, out_cap, "%s/.gemini/config/plugins/magic-memory/dist/hook-agy.mjs", home);
    if (n > 0 && (size_t)n < out_cap && access(out, R_OK) == 0) return 0;
  }

  return -1;
}

static void exec_node_fallback(const char *stdin_buf, size_t stdin_len) {
  char script_path[PATH_MAX];
  if (resolve_fallback_script(script_path, sizeof(script_path)) != 0) {
    fail_open_exit();
  }

  int pfd[2];
  if (pipe(pfd) != 0) {
    fail_open_exit();
  }

  if (stdin_len <= PIPE_INLINE_LIMIT) {
    write_all(pfd[1], stdin_buf, stdin_len);
    close(pfd[1]);
  } else {
    pid_t feeder = fork();
    if (feeder < 0) {
      close(pfd[0]);
      close(pfd[1]);
      fail_open_exit();
    }
    if (feeder == 0) {
      close(pfd[0]);
      write_all(pfd[1], stdin_buf, stdin_len);
      close(pfd[1]);
      _exit(0);
    }
    close(pfd[1]);
  }

  if (dup2(pfd[0], STDIN_FILENO) < 0) {
    close(pfd[0]);
    fail_open_exit();
  }
  close(pfd[0]);

  char *const argv_path[] = {"node", script_path, NULL};
  execvp("node", argv_path);

  const char *candidates[] = {"/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node", NULL};
  for (int i = 0; candidates[i] != NULL; i++) {
    if (access(candidates[i], X_OK) == 0) {
      char *const argv_abs[] = {(char *)candidates[i], script_path, NULL};
      execv(candidates[i], argv_abs);
    }
  }

  fail_open_exit();
}

static int try_daemon_socket(const char *stdin_buf, size_t stdin_len) {
  const char *explicit_sock = getenv("MAGIC_MEMORY_HOOK_SOCK");
  const char *db_env = getenv("MAGIC_MEMORY_DB");
  /* Custom MAGIC_MEMORY_DB without explicit hook socket goes straight to standalone fallback. */
  if (db_env && db_env[0] != '\0' && (!explicit_sock || explicit_sock[0] == '\0')) {
    return -1;
  }

  struct sockaddr_un addr;
  memset(&addr, 0, sizeof(addr));
  addr.sun_family = AF_UNIX;
  if (resolve_socket_path(addr.sun_path, sizeof(addr.sun_path)) != 0) {
    return -1;
  }

  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) return -1;

  struct timeval snd_tv;
  snd_tv.tv_sec = DAEMON_SEND_TIMEOUT_SEC;
  snd_tv.tv_usec = 0;
  setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &snd_tv, sizeof(snd_tv));

  struct timeval rcv_tv;
  rcv_tv.tv_sec = DAEMON_READ_TIMEOUT_SEC;
  rcv_tv.tv_usec = 0;
  setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &rcv_tv, sizeof(rcv_tv));

  if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
    close(fd);
    return -1;
  }

  const char *plugin_root = getenv("PLUGIN_ROOT");
  if (!plugin_root) plugin_root = "";
  if (!db_env) db_env = "";

  char safe_plugin_root[PATH_MAX];
  char safe_db_env[PATH_MAX];
  sanitize_header_field(plugin_root, safe_plugin_root, sizeof(safe_plugin_root));
  sanitize_header_field(db_env, safe_db_env, sizeof(safe_db_env));

  char header[PATH_MAX * 2 + 16];
  int hlen = snprintf(header, sizeof(header), "V1\t%s\t%s\n", safe_plugin_root, safe_db_env);
  if (hlen <= 0 || (size_t)hlen >= sizeof(header)) {
    close(fd);
    return -1;
  }

  if (write_all_checked(fd, header, (size_t)hlen) != 0 ||
      write_all_checked(fd, stdin_buf, stdin_len) != 0) {
    close(fd);
    return -1;
  }
  shutdown(fd, SHUT_WR);

  size_t resp_len = 0;
  char *resp = read_all_socket_timeout(fd, MAX_RESP_BYTES, DAEMON_READ_TIMEOUT_MS, &resp_len);
  close(fd);
  if (!resp || resp_len == 0) {
    free(resp);
    return -1;
  }

  size_t first_non_ws = 0;
  while (first_non_ws < resp_len &&
         (resp[first_non_ws] == ' ' || resp[first_non_ws] == '\t' ||
          resp[first_non_ws] == '\r' || resp[first_non_ws] == '\n')) {
    first_non_ws++;
  }
  if (first_non_ws >= resp_len || resp[first_non_ws] != '{') {
    free(resp);
    return -1;
  }

  write_all(STDOUT_FILENO, resp, resp_len);
  if (resp[resp_len - 1] != '\n') {
    write_all(STDOUT_FILENO, "\n", 1);
  }
  free(resp);
  return 0;
}

int main(void) {
  signal(SIGPIPE, SIG_IGN);

  if (env_is_one("AGY_INTERNAL_INVOCATION") || env_is_one("MAGIC_MEMORY_INTERNAL")) {
    fail_open_exit();
  }

  if (isatty(STDIN_FILENO)) {
    fail_open_exit();
  }

  size_t stdin_len = 0;
  char *stdin_buf = read_all_fd(STDIN_FILENO, MAX_STDIN_BYTES, &stdin_len);
  if (!stdin_buf || stdin_len == 0) {
    free(stdin_buf);
    fail_open_exit();
  }

  /* Trim check: empty/whitespace-only stdin exits immediately. */
  size_t non_ws = 0;
  while (non_ws < stdin_len &&
         (stdin_buf[non_ws] == ' ' || stdin_buf[non_ws] == '\t' ||
          stdin_buf[non_ws] == '\r' || stdin_buf[non_ws] == '\n')) {
    non_ws++;
  }
  if (non_ws >= stdin_len) {
    free(stdin_buf);
    fail_open_exit();
  }

  if (try_daemon_socket(stdin_buf, stdin_len) == 0) {
    free(stdin_buf);
    return 0;
  }

  exec_node_fallback(stdin_buf, stdin_len);
  free(stdin_buf);
  fail_open_exit();
  return 0;
}
