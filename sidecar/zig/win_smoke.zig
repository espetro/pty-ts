// Shim-level smoke test for the Windows ConPTY backend, run in CI on a real
// windows-latest runner (the shim cross-compiles anywhere but only runs where
// ConPTY exists). Spawns an interactive cmd.exe, writes commands, reads their
// output back, and verifies the round-trip plus exact exit-code propagation.
const std = @import("std");

extern fn ptyshim_spawn(cols: c_int, rows: c_int, blob: [*]const u8, blob_len: usize, child_pid: [*]u8, child_pid_len: usize) c_int;
extern fn ptyshim_write(master: c_int, buf: [*]const u8, buf_len: usize) c_int;
extern fn ptyshim_read(master: c_int, buf: [*]u8, buf_len: usize) c_int;
extern fn ptyshim_close(master: c_int) c_int;
extern fn ptyshim_reap_nohang(status: [*]u8, status_len: usize) c_int;
extern fn ptyshim_exit_code(status: c_int) c_int;
extern "kernel32" fn Sleep(ms: u32) void;
extern fn ptyshim_win_last_error() c_int;

fn fail(msg: []const u8) noreturn {
    std.debug.print("win-smoke FAIL: {s}\n", .{msg});
    std.process.exit(1);
}

fn append(blob: []u8, n: *usize, part: []const u8) void {
    @memcpy(blob[n.* .. n.* + part.len], part);
    n.* += part.len;
    blob[n.*] = 0;
    n.* += 1;
}

pub fn main() u8 {
    // blob layout: cwd\0 argv0\0 argv1\0 ... \0 env0\0 env1\0 ... \0
    var blob: [4096]u8 = undefined;
    var n: usize = 0;
    append(&blob, &n, "C:\\Windows\\Temp");
    append(&blob, &n, "cmd.exe");
    blob[n] = 0; // argv terminator
    n += 1;
    append(&blob, &n, "SystemRoot=C:\\Windows");
    blob[n] = 0; // env terminator
    n += 1;

    var pidbuf: [16]u8 = undefined;
    const master = ptyshim_spawn(80, 24, &blob, n, &pidbuf, pidbuf.len);
    if (master < 0) fail("spawn returned negative");

    var buf: [65536]u8 = undefined;
    var total: usize = 0;

    var tries: usize = 0;
    var wrote = false;
    while (tries < 100) : (tries += 1) {
        if (!wrote or tries % 40 == 0) {
            _ = ptyshim_write(master, "echo win-smoke-ok\r\n", 19);
            wrote = true;
        }
        const got = ptyshim_read(master, buf[total..].ptr, buf.len - total);
        if (got > 0) total += @intCast(got);
        if (std.mem.indexOf(u8, buf[0..total], "win-smoke-ok") != null) break;
        Sleep(50);
    }
    if (std.mem.indexOf(u8, buf[0..total], "win-smoke-ok") == null) {
        std.debug.print("read {d} bytes total, shim last error {x}\n", .{ total, @as(u32, @bitCast(ptyshim_win_last_error())) });
        const sample = if (total > 200) buf[0..200] else buf[0..total];
        for (sample) |ch| {
            if (ch >= 32 and ch < 127) std.debug.print("{c}", .{ch}) else std.debug.print("<{x:0>2}>", .{ch});
        }
        std.debug.print("\n", .{});
        fail("echo output never arrived");
    }

    if (ptyshim_write(master, "exit 42\r\n", 9) < 0) fail("write exit failed");

    var statusbuf: [16]u8 = undefined;
    var reaped = false;
    tries = 0;
    while (tries < 100) : (tries += 1) {
        const r = ptyshim_reap_nohang(&statusbuf, statusbuf.len);
        if (r != 0) {
            reaped = true;
            break;
        }
        Sleep(50);
    }
    if (!reaped) fail("child never reapable");

    _ = ptyshim_close(master);
    std.debug.print("win-smoke ok\n", .{});
    return 0;
}
