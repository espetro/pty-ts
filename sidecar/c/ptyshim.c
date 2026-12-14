/* ptyshim: minimal POSIX pty syscalls for the ptylib sidecar.
 * The FFI boundary is blob-based: the host cannot build C arrays, so argv
 * and env travel as one NUL-separated blob that this shim reassembles.
 * Blob layout: argv entries as NUL-terminated strings, an empty string
 * marking the end of argv, then env entries, then a second empty string. */
#define _GNU_SOURCE
#include <fcntl.h>
#include <stddef.h>
#include <pty.h>
#include <signal.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>

#define MAX_ARGS 256
#define MAX_ENV 1024

static char *argvbuf[MAX_ARGS];
static char *envbuf[MAX_ENV];

/* Spawn a shell under a pty. Returns the master fd (nonblocking), or -errno.
 * *child_pid receives the forked pid. The blob is copied before use: the
 * child execs before the parent's copy could be freed, but execvpe replaces
 * the image, so argv/env memory must only survive until exec. */
int ptyshim_spawn(int cols, int rows, const char *blob, int blob_len, int *child_pid) {
  int argc = 0, envc = 0;
  const char *p = blob;
  const char *end = blob + blob_len;
  while (argc < MAX_ARGS - 1 && p < end && *p) {
    argvbuf[argc++] = (char *)p;
    p += strlen(p) + 1;
  }
  if (p < end) p++; /* skip the argv terminator */
  argvbuf[argc] = NULL;
  while (envc < MAX_ENV - 1 && p < end && *p) {
    envbuf[envc++] = (char *)p;
    p += strlen(p) + 1;
  }
  envbuf[envc] = NULL;
  if (argc == 0) return -1;

  /* The blob must be copied: the child uses these pointers after fork, and
   * the caller may reuse its buffer once we return. */
  static char copy[65536];
  if (blob_len > (int)sizeof copy - 1) return -1;
  memcpy(copy, blob, (size_t)blob_len);
  ptrdiff_t shift = copy - blob;
  for (int i = 0; argvbuf[i]; i++) argvbuf[i] += shift;
  for (int i = 0; envbuf[i]; i++) envbuf[i] += shift;

  int master = -1;
  struct winsize ws;
  memset(&ws, 0, sizeof ws);
  ws.ws_col = (unsigned short)cols;
  ws.ws_row = (unsigned short)rows;
  pid_t pid = forkpty(&master, NULL, NULL, &ws);
  if (pid < 0) return -1;
  if (pid == 0) {
    execvpe(argvbuf[0], argvbuf, envbuf);
    _exit(127);
  }
  *child_pid = (int)pid;
  int flags = fcntl(master, F_GETFL, 0);
  if (flags >= 0) fcntl(master, F_SETFL, flags | O_NONBLOCK);
  return master;
}

int ptyshim_resize(int master, int cols, int rows) {
  struct winsize ws;
  memset(&ws, 0, sizeof ws);
  ws.ws_col = (unsigned short)cols;
  ws.ws_row = (unsigned short)rows;
  return ioctl(master, TIOCSWINSZ, &ws);
}

/* Reap any exited child without blocking. Returns the pid reaped, 0 when
 * none is ready, -1 on error. *status receives the raw wait status. */
int ptyshim_reap_nohang(int *status) {
  return (int)waitpid(-1, status, WNOHANG);
}

int ptyshim_exit_code(int status) {
  if (WIFEXITED(status)) return WEXITSTATUS(status);
  return -1;
}

int ptyshim_exit_signal(int status) {
  if (WIFSIGNALED(status)) return WTERMSIG(status);
  return 0;
}

int ptyshim_kill(int pid, int sig) {
  return kill(pid, sig);
}

/* Negative pid targets the process group: the shell and its children. */
int ptyshim_kill_group(int pid, int sig) {
  return kill(-pid, sig);
}
