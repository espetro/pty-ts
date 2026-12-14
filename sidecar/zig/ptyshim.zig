// ptyshim: POSIX pty syscalls for the ptylib sidecar, exposing a C ABI.
// The FFI boundary is blob-based: argv/env travel as one NUL-separated blob
// (argv strings, empty-string terminator, env strings, empty terminator)
// because the TS host cannot build C arrays.
const std = @import("std");

const MAX_ARGS = 256;
const MAX_ENV = 1024;
const BLOB_CAP = 65536;

var argvbuf: [MAX_ARGS]?[*:0]const u8 = undefined;
var envbuf: [MAX_ENV]?[*:0]const u8 = undefined;
var blobcopy: [BLOB_CAP]u8 = undefined;

extern "c" fn forkpty(amaster: ?*c_int, name: ?*anyopaque, termp: ?*const anyopaque, winp: ?*const anyopaque) c_int;
extern "c" fn execvpe(file: [*:0]const u8, argv: [*:null]const ?[*:0]const u8, envp: [*:null]const ?[*:0]const u8) c_int;

const Winsize = extern struct {
    ws_row: c_ushort = 0,
    ws_col: c_ushort = 0,
    ws_xpixel: c_ushort = 0,
    ws_ypixel: c_ushort = 0,
};

// scriptc FFI passes bytes/mutable-bytes as (ptr, len) argument pairs.
export fn ptyshim_spawn(cols: c_int, rows: c_int, blob: [*]const u8, blob_len: usize, child_pid: [*]u8, child_pid_len: usize) c_int {
    if (blob_len > BLOB_CAP - 1) return -1;
    if (child_pid_len < 4) return -1;
    const len: usize = blob_len;
    @memcpy(blobcopy[0..len], blob[0..len]);

    var argc: usize = 0;
    var envc: usize = 0;
    var p: usize = 0;
    // first blob string is the child working directory, not argv
    const cwd: [*:0]const u8 = @ptrCast(&blobcopy[p]);
    while (p < len and blobcopy[p] != 0) p += 1;
    p += 1;
    while (argc < MAX_ARGS - 1 and p < len and blobcopy[p] != 0) {
        argvbuf[argc] = @ptrCast(&blobcopy[p]);
        argc += 1;
        while (p < len and blobcopy[p] != 0) p += 1;
        p += 1;
    }
    if (p < len) p += 1; // skip argv terminator
    argvbuf[argc] = null;
    while (envc < MAX_ENV - 1 and p < len and blobcopy[p] != 0) {
        envbuf[envc] = @ptrCast(&blobcopy[p]);
        envc += 1;
        while (p < len and blobcopy[p] != 0) p += 1;
        p += 1;
    }
    envbuf[envc] = null;
    if (argc == 0) return -1;

    var ws = Winsize{
        .ws_col = @intCast(cols),
        .ws_row = @intCast(rows),
    };
    var master: c_int = -1;
    const pid = forkpty(&master, null, null, &ws);
    if (pid < 0) return -1;
    if (pid == 0) {
        _ = std.os.linux.chdir(cwd);
        _ = execvpe(argvbuf[0].?, @ptrCast(&argvbuf), @ptrCast(&envbuf));
        _exit(127);
    }
    child_pid[0] = @intCast(pid & 0xff);
    child_pid[1] = @intCast((pid >> 8) & 0xff);
    child_pid[2] = @intCast((pid >> 16) & 0xff);
    child_pid[3] = @intCast((pid >> 24) & 0xff);
    const F_GETFL: c_int = 3;
    const F_SETFL: c_int = 4;
    const O_NONBLOCK: c_int = 0o4000;
    const flags = fcntl(master, F_GETFL, 0);
    if (flags >= 0) _ = fcntl(master, F_SETFL, flags | O_NONBLOCK);
    return master;
}

export fn ptyshim_resize(master: c_int, cols: c_int, rows: c_int) c_int {
    var ws = Winsize{
        .ws_col = @intCast(cols),
        .ws_row = @intCast(rows),
    };
    // TIOCSWINSZ on linux is 0x5414
    const rc = std.os.linux.ioctl(@intCast(master), 0x5414, @intFromPtr(&ws));
    const signed: isize = @bitCast(rc);
    if (signed < 0) return -1;
    return 0;
}

extern "c" fn _exit(code: c_int) noreturn;
extern "c" fn fcntl(fd: c_int, cmd: c_int, arg: c_int) c_int;
extern "c" fn waitpid(pid: c_int, status: ?*c_int, flags: c_int) c_int;

extern "c" fn read(fd: c_int, buf: [*]u8, n: usize) isize;
extern "c" fn write(fd: c_int, buf: [*]const u8, n: usize) isize;
extern "c" fn close(fd: c_int) c_int;

export fn ptyshim_read(master: c_int, buf: [*]u8, buf_len: usize) c_int {
    var total: usize = 0;
    while (total < buf_len) {
        const n = read(master, buf + total, buf_len - total);
        if (n < 0) break; // EAGAIN: the fd is nonblocking, drained for now
        if (n == 0) break;
        total += @intCast(n);
    }
    if (total == 0) return 0;
    return @intCast(total);
}

export fn ptyshim_write(master: c_int, buf: [*]const u8, buf_len: usize) c_int {
    const n = write(master, buf, buf_len);
    if (n < 0) return -1;
    return @intCast(n);
}

export fn ptyshim_close(master: c_int) c_int {
    return close(master);
}

export fn ptyshim_reap_nohang(status: [*]u8, status_len: usize) c_int {
    if (status_len < 4) return -1;
    var raw: c_int = 0;
    const pid = waitpid(-1, &raw, 1); // WNOHANG = 1
    if (pid > 0) {
        status[0] = @intCast(raw & 0xff);
        status[1] = @intCast((raw >> 8) & 0xff);
        status[2] = @intCast((raw >> 16) & 0xff);
        status[3] = @intCast((raw >> 24) & 0xff);
    }
    return pid;
}

export fn ptyshim_exit_code(status: c_int) c_int {
    if ((status & 0x7f) == 0) return (status >> 8) & 0xff;
    return -1;
}

export fn ptyshim_exit_signal(status: c_int) c_int {
    if ((status & 0x7f) != 0 and (status & 0x7f) != 0x7f) return status & 0x7f;
    return 0;
}

export fn ptyshim_kill(pid: c_int, sig: c_int) c_int {
    const rc = std.os.linux.kill(pid, @enumFromInt(@as(u32, @intCast(sig))));
    const signed: isize = @bitCast(rc);
    if (signed < 0) return -1;
    return 0;
}

export fn ptyshim_kill_group(pid: c_int, sig: c_int) c_int {
    const rc = std.os.linux.kill(-pid, @enumFromInt(@as(u32, @intCast(sig))));
    const signed: isize = @bitCast(rc);
    if (signed < 0) return -1;
    return 0;
}
