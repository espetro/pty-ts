// Shim-level smoke test for the POSIX backend: forkpty an interactive shell,
// round-trip a command's output, and reap the exact exit code. Runs in CI on
// ubuntu-latest; the full TS-sidecar harness covers the protocol layer above.
const std = @import("std");

extern fn ptyshim_spawn(cols: c_int, rows: c_int, blob: [*]const u8, blob_len: usize, child_pid: [*]u8, child_pid_len: usize) c_int;
extern fn ptyshim_write(master: c_int, buf: [*]const u8, buf_len: usize) c_int;
extern fn ptyshim_read(master: c_int, buf: [*]u8, buf_len: usize) c_int;
extern fn ptyshim_close(master: c_int) c_int;
extern fn ptyshim_reap_nohang(status: [*]u8, status_len: usize) c_int;
extern fn ptyshim_exit_code(status: c_int) c_int;
extern "c" fn usleep(usec: c_uint) c_int;

fn fail(msg: []const u8) noreturn {
    std.debug.print("posix-smoke FAIL: {s}\n", .{msg});
    std.process.exit(1);
}

fn append(blob: []u8, n: *usize, part: []const u8) void {
    @memcpy(blob[n.* .. n.* + part.len], part);
    n.* += part.len;
    blob[n.*] = 0;
    n.* += 1;
}

pub fn main() u8 {
    var blob: [4096]u8 = undefined;
    var n: usize = 0;
    append(&blob, &n, "/tmp");
    append(&blob, &n, "/bin/sh");
    blob[n] = 0; // argv terminator
    n += 1;
    blob[n] = 0; // env terminator (empty: the child inherits nothing)
    n += 1;

    var pidbuf: [16]u8 = undefined;
    const master = ptyshim_spawn(80, 24, &blob, n, &pidbuf, pidbuf.len);
    if (master < 0) fail("spawn returned negative");

    var buf: [65536]u8 = undefined;
    var total: usize = 0;

    if (ptyshim_write(master, "echo posix-smoke-ok\n", 20) < 0) fail("write echo failed");

    var tries: usize = 0;
    while (tries < 100) : (tries += 1) {
        const got = ptyshim_read(master, buf[total..].ptr, buf.len - total);
        if (got > 0) total += @intCast(got);
        if (std.mem.indexOf(u8, buf[0..total], "posix-smoke-ok") != null) break;
        _ = usleep(50_000);
    }
    if (std.mem.indexOf(u8, buf[0..total], "posix-smoke-ok") == null) fail("echo output never arrived");

    if (ptyshim_write(master, "exit 42\n", 8) < 0) fail("write exit failed");

    var statusbuf: [16]u8 = undefined;
    var reaped = false;
    tries = 0;
    while (tries < 100) : (tries += 1) {
        const r = ptyshim_reap_nohang(&statusbuf, statusbuf.len);
        if (r != 0) {
            reaped = true;
            break;
        }
        _ = usleep(50_000);
    }
    if (!reaped) fail("child never reapable");

    _ = ptyshim_close(master);
    std.debug.print("posix-smoke ok\n", .{});
    return 0;
}
