// ptyshim (POSIX): C-ABI surface for the ptylib sidecar, built on the vendored
// zigpty library (sidecar/zig/zigpty, pithings/zigpty, MIT). zigpty owns the
// forkpty/chdir/exec/winsize/termios/fd-hygiene core; this file keeps only the
// residual surface zigpty does not cover: blob parsing, O_NONBLOCK on the
// master, drain-read, write, close, kill/group-kill, any-child reap, and
// exit-status decoding.
//
// The FFI boundary is blob-based: cwd, argv and env travel as one NUL-separated
// blob (cwd, argv strings, empty terminator, env strings, empty terminator)
// because the TS host cannot build C arrays.
const std = @import("std");
const builtin = @import("builtin");
const zigpty = @import("zigpty");

const MAX_ARGS = 256;
const MAX_ENV = 1024;
const BLOB_CAP = 65536;

var argvbuf: [MAX_ARGS]?[*:0]const u8 = undefined;
var envbuf: [MAX_ENV]?[*:0]const u8 = undefined;
var blobcopy: [BLOB_CAP]u8 = undefined;

extern "c" fn fcntl(fd: c_int, cmd: c_int, ...) c_int;
extern "c" fn read(fd: c_int, buf: [*]u8, n: usize) isize;
extern "c" fn write(fd: c_int, buf: [*]const u8, n: usize) isize;
extern "c" fn close(fd: c_int) c_int;
extern "c" fn kill(pid: c_int, sig: c_int) c_int;
extern "c" fn waitpid(pid: c_int, status: ?*c_int, flags: c_int) c_int;

const O_NONBLOCK: c_int = if (builtin.os.tag == .macos) 0x4 else 0o4000;

fn putLe32(out: [*]u8, v: c_int) void {
    out[0] = @intCast(v & 0xff);
    out[1] = @intCast((v >> 8) & 0xff);
    out[2] = @intCast((v >> 16) & 0xff);
    out[3] = @intCast((v >> 24) & 0xff);
}

// scriptc FFI passes bytes/mutable-bytes as (ptr, len) argument pairs.
export fn ptyshim_spawn(cols: c_int, rows: c_int, blob: [*]const u8, blob_len: usize, child_pid: [*]u8, child_pid_len: usize) c_int {
    if (blob_len > BLOB_CAP - 1 or child_pid_len < 4) return -1;
    @memcpy(blobcopy[0..blob_len], blob[0..blob_len]);
    blobcopy[blob_len] = 0;

    var argc: usize = 0;
    var envc: usize = 0;
    var p: usize = 0;
    // first blob string is the child working directory, not argv
    const cwd: [*:0]const u8 = @ptrCast(&blobcopy[p]);
    while (p < blob_len and blobcopy[p] != 0) p += 1;
    p += 1;
    while (argc < MAX_ARGS - 1 and p < blob_len and blobcopy[p] != 0) {
        argvbuf[argc] = @ptrCast(&blobcopy[p]);
        argc += 1;
        while (p < blob_len and blobcopy[p] != 0) p += 1;
        p += 1;
    }
    if (p < blob_len) p += 1; // skip argv terminator
    argvbuf[argc] = null;
    while (envc < MAX_ENV - 1 and p < blob_len and blobcopy[p] != 0) {
        envbuf[envc] = @ptrCast(&blobcopy[p]);
        envc += 1;
        while (p < blob_len and blobcopy[p] != 0) p += 1;
        p += 1;
    }
    envbuf[envc] = null;
    if (argc == 0) return -1;

    const res = zigpty.forkPty(.{
        .file = argvbuf[0].?,
        .argv = @ptrCast(&argvbuf),
        .envp = @ptrCast(&envbuf),
        .cwd = cwd,
        .cols = @intCast(cols),
        .rows = @intCast(rows),
    }) catch return -1;

    putLe32(child_pid, res.pid);
    const flags = fcntl(res.fd, 3); // F_GETFL
    if (flags >= 0) _ = fcntl(res.fd, 4, flags | O_NONBLOCK); // F_SETFL
    return res.fd;
}

export fn ptyshim_resize(master: c_int, cols: c_int, rows: c_int) c_int {
    zigpty.resize(master, @intCast(cols), @intCast(rows), 0, 0) catch return -1;
    return 0;
}

// Drain: the master is nonblocking, read until EAGAIN/EOF.
export fn ptyshim_read(master: c_int, buf: [*]u8, buf_len: usize) c_int {
    var total: usize = 0;
    while (total < buf_len) {
        const n = read(master, buf + total, buf_len - total);
        if (n <= 0) break;
        total += @intCast(n);
    }
    return @intCast(total);
}

export fn ptyshim_write(master: c_int, buf: [*]const u8, buf_len: usize) c_int {
    const n = write(master, buf, buf_len);
    return if (n < 0) -1 else @intCast(n);
}

export fn ptyshim_close(master: c_int) c_int {
    return close(master);
}

export fn ptyshim_reap_nohang(status: [*]u8, status_len: usize) c_int {
    if (status_len < 4) return -1;
    var raw: c_int = 0;
    const pid = waitpid(-1, &raw, 1); // WNOHANG = 1
    if (pid > 0) putLe32(status, raw);
    return pid;
}

export fn ptyshim_exit_code(status: c_int) c_int {
    return if ((status & 0x7f) == 0) (status >> 8) & 0xff else -1;
}

export fn ptyshim_exit_signal(status: c_int) c_int {
    return if ((status & 0x7f) != 0 and (status & 0x7f) != 0x7f) status & 0x7f else 0;
}

export fn ptyshim_kill(pid: c_int, sig: c_int) c_int {
    return if (kill(pid, sig) < 0) -1 else 0;
}

export fn ptyshim_kill_group(pid: c_int, sig: c_int) c_int {
    return if (kill(-pid, sig) < 0) -1 else 0;
}
