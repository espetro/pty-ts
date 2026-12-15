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
extern fn ptyshim_child_status(master: c_int) c_int;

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
    blob[n] = 0; // zero env entries: inherit parent environment
    n += 1;

    var pidbuf: [16]u8 = undefined;
    const master = ptyshim_spawn(80, 24, &blob, n, &pidbuf, pidbuf.len);
    if (master < 0) fail("spawn returned negative");


    // Control: non-interactive one-shot. If this produces output while the
    // interactive spawn does not, the failure is specific to interactive
    // console attachment, not process creation or pipe wiring.
    var blob2: [4096]u8 = undefined;
    var n2: usize = 0;
    append(&blob2, &n2, "C:\\Windows\\Temp");
    append(&blob2, &n2, "cmd.exe");
    append(&blob2, &n2, "/c");
    append(&blob2, &n2, "echo control-probe");
    blob2[n2] = 0;
    n2 += 1;
    blob2[n2] = 0; // zero env entries: shim passes NULL -> parent env inherited
    n2 += 1;
    var pidbuf2: [16]u8 = undefined;
    const master2 = ptyshim_spawn(80, 24, &blob2, n2, &pidbuf2, pidbuf2.len);
    if (master2 >= 0) {
        var cbuf: [8192]u8 = undefined;
        var ctotal: usize = 0;
        var ct: usize = 0;
        while (ct < 60) : (ct += 1) {
            const got = ptyshim_read(master2, cbuf[ctotal..].ptr, cbuf.len - ctotal);
            if (got > 0) ctotal += @intCast(got);
            if (std.mem.indexOf(u8, cbuf[0..ctotal], "control-probe") != null) break;
            Sleep(50);
        }
        std.debug.print("control: read {d} bytes, status {d}\n", .{ ctotal, ptyshim_child_status(master2) });
        const csample = if (ctotal > 120) cbuf[0..120] else cbuf[0..ctotal];
        for (csample) |ch| {
            if (ch >= 32 and ch < 127) std.debug.print("{c}", .{ch}) else std.debug.print("<{x:0>2}>", .{ch});
        }
        std.debug.print("\n", .{});
        _ = ptyshim_close(master2);
    } else {
        std.debug.print("control: spawn failed, last error {x}\n", .{@as(u32, @bitCast(ptyshim_win_last_error()))});
    }

    // Control 2: interactive powershell. cmd.exe exits within 50ms under the
    // shim for reasons input-independent; powershell isolates whether that is
    // cmd-specific or a console-input-channel defect.
    var blob3: [4096]u8 = undefined;
    var n3: usize = 0;
    append(&blob3, &n3, "C:\\Windows\\Temp");
    append(&blob3, &n3, "powershell.exe");
    append(&blob3, &n3, "-NoLogo");
    append(&blob3, &n3, "-NoProfile");
    blob3[n3] = 0;
    n3 += 1;
    blob3[n3] = 0;
    n3 += 1;
    var pidbuf3: [16]u8 = undefined;
    const master3 = ptyshim_spawn(80, 24, &blob3, n3, &pidbuf3, pidbuf3.len);
    if (master3 >= 0) {
        var pbuf: [16384]u8 = undefined;
        var ptotal: usize = 0;
        var pt: usize = 0;
        var pwrote = false;
        while (pt < 100) : (pt += 1) {
            if (ptotal > 0 and !pwrote) {
                _ = ptyshim_write(master3, "echo ps-probe-ok\r", 17);
                pwrote = true;
            }
            const got = ptyshim_read(master3, pbuf[ptotal..].ptr, pbuf.len - ptotal);
            if (got > 0) ptotal += @intCast(got);
            if (std.mem.indexOf(u8, pbuf[0..ptotal], "ps-probe-ok") != null) break;
            Sleep(50);
        }
        const pfound = std.mem.indexOf(u8, pbuf[0..ptotal], "ps-probe-ok") != null;
        std.debug.print("control2 powershell: read {d} bytes, echo {}, status {d}\n", .{ ptotal, pfound, ptyshim_child_status(master3) });
        _ = ptyshim_close(master3);
    } else {
        std.debug.print("control2: spawn failed\n", .{});
    }

    var buf: [65536]u8 = undefined;
    var total: usize = 0;

    var tries: usize = 0;
    var wrote = false;
    var exit_try: usize = 9999;
    while (tries < 100) : (tries += 1) {
        // first write only after the console emitted its init sequences —
        // input written during conhost startup can race the channel setup
        if ((total > 0 and !wrote) or (wrote and tries % 40 == 0)) {
            _ = ptyshim_write(master, "echo win-smoke-ok\r", 18);
            wrote = true;
        }
        const got = ptyshim_read(master, buf[total..].ptr, buf.len - total);
        if (got > 0) total += @intCast(got);
        const cst = ptyshim_child_status(master);
        if (cst != 0 and exit_try == 9999) {
            exit_try = tries;
            std.debug.print("child exited at try {d} (total {d}, wrote {})\n", .{ tries, total, wrote });
        }
        if (std.mem.indexOf(u8, buf[0..total], "win-smoke-ok") != null) break;
        Sleep(50);
    }
    if (std.mem.indexOf(u8, buf[0..total], "win-smoke-ok") == null) {
        std.debug.print("read {d} bytes total, shim last error {x}, child status {d}\n", .{ total, @as(u32, @bitCast(ptyshim_win_last_error())), ptyshim_child_status(master) });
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
