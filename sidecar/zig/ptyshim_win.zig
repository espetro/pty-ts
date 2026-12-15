// ptyshim for Windows: ConPTY lifecycle behind the same export surface as the
// POSIX shim. Structural difference: there is no master fd. IO travels over
// the two anonymous pipes CreatePseudoConsole binds to, and process handles
// are kernel objects, so the shim keeps a static session table and hands out
// small integer keys where the POSIX shim returns fds. The TS server treats
// the key as an opaque number either way.
//
// The blob layout matches POSIX: cwd, argv strings NUL-separated, an empty
// terminator, env entries, an empty terminator. Windows consumes them
// differently: argv becomes one quoted command line, env a UTF-16 block.
//
// UNTESTED STATUS: cross-compiled on Linux, never run on Windows. Read the
// verification notes in the repo README before trusting it in production.

const std = @import("std");
const windows = std.os.windows;

const MAX_SESSIONS = 256;
const MAX_ARGS = 256;
const MAX_ENV = 1024;
const BLOB_CAP = 65536;
const CMDLINE_CAP = 32768;
const ENVBLOCK_CAP = 65536;

const HANDLE = windows.HANDLE;
const DWORD = windows.DWORD;
const HRESULT = c_int; // windows.HRESULT is i32; zig std does not alias it

const HPCON = *anyopaque;

const COORD = extern struct { X: i16, Y: i16 };

const STARTUPINFOEXW = extern struct {
    StartupInfo: windows.STARTUPINFOW,
    lpAttributeList: ?[*]u8,
};

const PROCESS_INFORMATION = extern struct {
    hProcess: HANDLE,
    hThread: HANDLE,
    dwProcessId: DWORD,
    dwThreadId: DWORD,
};

extern "kernel32" fn GetLastError() u32;
extern "kernel32" fn CreatePseudoConsole(size: COORD, hInput: HANDLE, hOutput: HANDLE, dwFlags: DWORD, phPC: *HPCON) HRESULT;
extern "kernel32" fn ResizePseudoConsole(hPC: HPCON, size: COORD) HRESULT;
extern "kernel32" fn ClosePseudoConsole(hPC: HPCON) void;
extern "kernel32" fn CreatePipe(hReadPipe: *HANDLE, hWritePipe: *HANDLE, lpPipeAttributes: ?*const anyopaque, nSize: DWORD) c_int;
extern "kernel32" fn CreateProcessW(lpApplicationName: ?[*:0]const u16, lpCommandLine: ?[*:0]u16, lpProcessAttributes: ?*const anyopaque, lpThreadAttributes: ?*const anyopaque, bInheritHandles: c_int, dwCreationFlags: DWORD, lpEnvironment: ?*const anyopaque, lpCurrentDirectory: ?[*:0]const u16, lpStartupInfo: *STARTUPINFOEXW, lpProcessInformation: *PROCESS_INFORMATION) c_int;
extern "kernel32" fn InitializeProcThreadAttributeList(lpAttributeList: ?[*]u8, dwAttributeCount: DWORD, dwFlags: DWORD, lpSize: *usize) c_int;
extern "kernel32" fn UpdateProcThreadAttribute(lpAttributeList: ?[*]u8, dwFlags: DWORD, attribute: usize, lpValue: *const anyopaque, cbSize: usize, lpPreviousValue: ?*anyopaque, lpReturnSize: ?*usize) c_int;
extern "kernel32" fn DeleteProcThreadAttributeList(lpAttributeList: ?[*]u8) void;
extern "kernel32" fn GetExitCodeProcess(hProcess: HANDLE, lpExitCode: *DWORD) c_int;
extern "kernel32" fn WaitForSingleObject(hHandle: HANDLE, dwMilliseconds: DWORD) DWORD;
extern "kernel32" fn CloseHandle(hObject: HANDLE) c_int;
extern "kernel32" fn ReadFile(hFile: HANDLE, lpBuffer: [*]u8, nNumberOfBytesToRead: DWORD, lpNumberOfBytesRead: ?*DWORD, lpOverlapped: ?*anyopaque) c_int;
extern "kernel32" fn WriteFile(hFile: HANDLE, lpBuffer: [*]const u8, nNumberOfBytesToWrite: DWORD, lpNumberOfBytesWritten: ?*DWORD, lpOverlapped: ?*anyopaque) c_int;
extern "kernel32" fn PeekNamedPipe(hNamedPipe: HANDLE, lpBuffer: ?*anyopaque, nBufferSize: DWORD, lpBytesRead: ?*DWORD, lpTotalBytesAvail: ?*DWORD, lpBytesLeftThisMessage: ?*DWORD) c_int;
extern "kernel32" fn CreateJobObjectW(lpJobAttributes: ?*const anyopaque, lpName: ?[*:0]const u16) ?HANDLE;
extern "kernel32" fn AssignProcessToJobObject(hJob: HANDLE, hProcess: HANDLE) c_int;
extern "kernel32" fn TerminateJobObject(hJob: HANDLE, uExitCode: u32) c_int;
extern "kernel32" fn SetInformationJobObject(hJob: HANDLE, JobObjectInformationClass: c_int, lpJobObjectInformation: *const anyopaque, cbJobObjectInformationLength: DWORD) c_int;
extern "kernel32" fn SetHandleInformation(hObject: HANDLE, dwMask: DWORD, dwFlags: DWORD) c_int;
extern "kernel32" fn MultiByteToWideChar(cp: u32, dwFlags: DWORD, lpMultiByteStr: [*]const u8, cbMultiByte: c_int, lpWideCharStr: ?[*]u16, cchWideChar: c_int) c_int;

const PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE: usize = 0x00020016;
const EXTENDED_STARTUPINFO_PRESENT: DWORD = 0x00080000;
const CREATE_UNICODE_ENVIRONMENT: DWORD = 0x00000400;
const WAIT_OBJECT_0: DWORD = 0;
const CP_UTF8: u32 = 65001;
const HANDLE_FLAG_INHERIT: DWORD = 0x00000001;

const SECURITY_ATTRIBUTES = extern struct {
    nLength: DWORD,
    lpSecurityDescriptor: ?*const anyopaque,
    bInheritHandle: c_int,
};
const JobObjectExtendedLimitInformation: c_int = 9;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: DWORD = 0x2000;

const JOBOBJECT_EXTENDED_LIMIT_INFORMATION = extern struct {
    BasicLimitInformation: [48]u8 align(8), // opaque; only the limit flags matter
    IoInfo: [16]u8,
    ProcessMemoryLimit: usize,
    JobMemoryLimit: usize,
    PeakProcessMemoryUsed: usize,
    PeakJobMemoryUsed: usize,
};

fn makeKillOnCloseJob() ?HANDLE {
    const job = CreateJobObjectW(null, null) orelse return null;
    // BasicLimitInformation layout: 8 bytes prio+affinity padding then LimitFlags at offset 8
    var info = std.mem.zeroes(JOBOBJECT_EXTENDED_LIMIT_INFORMATION);
    std.mem.writeInt(u32, info.BasicLimitInformation[8..12], JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, .little);
    if (SetInformationJobObject(job, JobObjectExtendedLimitInformation, &info, @sizeOf(JOBOBJECT_EXTENDED_LIMIT_INFORMATION)) == 0) {
        _ = CloseHandle(job);
        return null;
    }
    return job;
}

const Session = struct {
    used: bool = false,
    hpc: HPCON = undefined,
    pipe_in_write: HANDLE = undefined, // host writes shell input here
    pipe_out_read: HANDLE = undefined, // host reads shell output here
    process: HANDLE = undefined,
    thread: HANDLE = undefined,
    job: ?HANDLE = null,
    pid: u32 = 0,
};

var sessions: [MAX_SESSIONS]Session = @splat(.{}); // was `[_]Session{.{}} ** N`: zig 0.17 rejects that spacing

var blobcopy: [BLOB_CAP]u8 = undefined;
var argvptrs: [MAX_ARGS]?[]const u8 = undefined;
var envptrs: [MAX_ENV]?[]const u8 = undefined;
var cmdline16: [CMDLINE_CAP]u16 = undefined;
var envblock16: [ENVBLOCK_CAP]u16 = undefined;
var cwd16: [1024]u16 = undefined;

fn allocSession() ?usize {
    for (&sessions, 0..) |*s, i| {
        if (!s.used) {
            s.used = true;
            return i;
        }
    }
    return null;
}

fn utf8ToUtf16(src: []const u8, dst: []u16) usize {
    if (src.len == 0) return 0;
    const n = MultiByteToWideChar(CP_UTF8, 0, src.ptr, @intCast(src.len), dst.ptr, @intCast(dst.len));
    return if (n > 0) @intCast(n) else 0;
}

// CommandLineToArgvW-compatible quoting: double quotes inside are escaped
// with a backslash; a run of backslashes before a quote or at the end is
// doubled. The whole argument is quoted when empty or whitespace-bearing.
fn appendQuotedArg(cmdline: []u8, used: *usize, arg: []const u8) bool {
    const needQuote = arg.len == 0 or std.mem.indexOfAny(u8, arg, " \t\"") != null;
    if (!needQuote) {
        if (used.* + arg.len > cmdline.len) return false;
        @memcpy(cmdline[used.*..][0..arg.len], arg);
        used.* += arg.len;
        return true;
    }
    var out = used.*;
    if (out + 1 >= cmdline.len) return false;
    cmdline[out] = '"';
    out += 1;
    var i: usize = 0;
    while (i < arg.len) : (i += 1) {
        if (arg[i] == '\\') {
            var run: usize = 0;
            while (i + run < arg.len and arg[i + run] == '\\') run += 1;
            const followedByQuote = i + run < arg.len and arg[i + run] == '"';
            const atEnd = i + run == arg.len;
            const reps = if (followedByQuote or atEnd) run * 2 else run;
            if (out + reps >= cmdline.len) return false;
            for (0..reps) |k| cmdline[out + k] = '\\';
            out += reps;
            i += run - 1;
            continue;
        }
        if (arg[i] == '"') {
            if (out + 2 >= cmdline.len) return false;
            cmdline[out] = '\\';
            cmdline[out + 1] = '"';
            out += 2;
            continue;
        }
        if (out + 1 >= cmdline.len) return false;
        cmdline[out] = arg[i];
        out += 1;
    }
    if (out + 1 >= cmdline.len) return false;
    cmdline[out] = '"';
    out += 1;
    used.* = out;
    return true;
}

export fn ptyshim_spawn(cols: c_int, rows: c_int, blob: [*]const u8, blob_len: usize, child_pid: [*]u8, child_pid_len: usize) c_int {
    if (blob_len > BLOB_CAP - 1 or child_pid_len < 4) return -1;
    const len = blob_len;
    @memcpy(blobcopy[0..len], blob[0..len]);

    // Parse: cwd, argv, terminator, env, terminator
    var p: usize = 0;
    const cwd_start = p;
    while (p < len and blobcopy[p] != 0) p += 1;
    const cwd = blobcopy[cwd_start..p];
    p += 1;
    var argc: usize = 0;
    while (argc < MAX_ARGS - 1 and p < len and blobcopy[p] != 0) {
        const start = p;
        while (p < len and blobcopy[p] != 0) p += 1;
        argvptrs[argc] = blobcopy[start..p];
        argc += 1;
        p += 1;
    }
    if (p < len) p += 1;
    var envc: usize = 0;
    while (envc < MAX_ENV - 1 and p < len and blobcopy[p] != 0) {
        const start = p;
        while (p < len and blobcopy[p] != 0) p += 1;
        envptrs[envc] = blobcopy[start..p];
        envc += 1;
        p += 1;
    }
    if (argc == 0) return -1;

    // Command line: argv joined with spaces, each quoted per win32 rules
    var cmdline8: [8192]u8 = undefined;
    var used: usize = 0;
    for (0..argc) |i| {
        if (i > 0) {
            if (used + 1 >= cmdline8.len) return -1;
            cmdline8[used] = ' ';
            used += 1;
        }
        if (!appendQuotedArg(&cmdline8, &used, argvptrs[i].?)) return -1;
    }
    const cmdlen16 = utf8ToUtf16(cmdline8[0..used], cmdline16[0 .. cmdline16.len - 1]);
    if (cmdlen16 == 0) return -1;
    cmdline16[cmdlen16] = 0;

    // Environment block: UTF-16 entries separated by NUL, terminated by two
    var ep: usize = 0;
    for (0..envc) |i| {
        const entry = envptrs[i].?;
        const want = utf8ToUtf16(entry, envblock16[ep .. envblock16.len - ep - 2]);
        if (want == 0 and entry.len > 0) return -1;
        ep += want;
        envblock16[ep] = 0;
        ep += 1;
    }
    envblock16[ep] = 0;
    ep += 1;

    const cwdlen16 = utf8ToUtf16(cwd, cwd16[0 .. cwd16.len - 1]);
    if (cwd.len > 0 and cwdlen16 == 0) return -1;
    cwd16[cwdlen16] = 0;

    // Pipes: host-write end feeds conpty input, host-read end drains conpty output
    var in_read: HANDLE = undefined;
    var in_write: HANDLE = undefined;
    var out_read: HANDLE = undefined;
    var out_write: HANDLE = undefined;
    var sa = SECURITY_ATTRIBUTES{
        .nLength = @sizeOf(SECURITY_ATTRIBUTES),
        .lpSecurityDescriptor = null,
        .bInheritHandle = 1,
    };
    if (CreatePipe(&in_read, &in_write, &sa, 0) == 0) return -1;
    if (CreatePipe(&out_read, &out_write, &sa, 0) == 0) {
        _ = CloseHandle(in_read);
        _ = CloseHandle(in_write);
        return -1;
    }

    _ = SetHandleInformation(in_write, HANDLE_FLAG_INHERIT, 0);
    _ = SetHandleInformation(out_read, HANDLE_FLAG_INHERIT, 0);

    var hpc: HPCON = undefined;
    const size = COORD{ .X = @intCast(cols), .Y = @intCast(rows) };
    if (CreatePseudoConsole(size, in_read, out_write, 0, &hpc) != 0) {
        _ = CloseHandle(in_read);
        _ = CloseHandle(in_write);
        _ = CloseHandle(out_read);
        _ = CloseHandle(out_write);
        return -1;
    }

    // STARTUPINFOEX with the pseudoconsole attribute. Note the attribute
    // takes the HPCON value itself as lpValue, not a pointer to it —
    // passing &hpc yields a child that crashes at init with 0xC0000142.
    var attr_size: usize = 0;
    _ = InitializeProcThreadAttributeList(null, 1, 0, &attr_size);
    var attr_storage: [256]u8 align(16) = undefined;
    if (attr_size > attr_storage.len) {
        ClosePseudoConsole(hpc);
        _ = CloseHandle(in_write);
        _ = CloseHandle(out_read);
        return -1;
    }
    if (InitializeProcThreadAttributeList(&attr_storage, 1, 0, &attr_size) == 0) {
        ClosePseudoConsole(hpc);
        _ = CloseHandle(in_write);
        _ = CloseHandle(out_read);
        return -1;
    }
    if (UpdateProcThreadAttribute(&attr_storage, 0, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, hpc, @sizeOf(HPCON), null, null) == 0) {
        DeleteProcThreadAttributeList(&attr_storage);
        ClosePseudoConsole(hpc);
        _ = CloseHandle(in_write);
        _ = CloseHandle(out_read);
        return -1;
    }

    var si = std.mem.zeroes(STARTUPINFOEXW);
    si.StartupInfo.cb = @sizeOf(STARTUPINFOEXW);
    si.lpAttributeList = &attr_storage;
    var pi: PROCESS_INFORMATION = undefined;

    const use_env: ?*const anyopaque = if (envc == 0) null else @ptrCast(&envblock16);
    const env_flag: DWORD = if (envc == 0) 0 else CREATE_UNICODE_ENVIRONMENT;
    // bInheritHandles must be FALSE: with TRUE the child inherits the host
    // process's std handles and the pseudoconsole attach silently does not
    // own the child's stdio — the child writes its banner to the host's
    // stdout and interactive shells read the host stdin EOF and exit.
    const created = CreateProcessW(
        null,
        @ptrCast(&cmdline16),
        null,
        null,
        0,
        EXTENDED_STARTUPINFO_PRESENT | env_flag,
        use_env,
        @ptrCast(&cwd16),
        &si,
        &pi,
    );
    DeleteProcThreadAttributeList(&attr_storage);
    if (created == 0) {
        last_error = GetLastError() | 0x40000000;
        ClosePseudoConsole(hpc);
        _ = CloseHandle(in_read);
        _ = CloseHandle(out_write);
        _ = CloseHandle(in_write);
        _ = CloseHandle(out_read);
        return -1;
    }
    // NOTE: deliberately not closing in_read/out_write here. If the console
    // host duplicates them lazily rather than at CreatePseudoConsole time,
    // closing them drops the input channel — the interactive-shell instant
    // exit under test. Leaking two handles per session is acceptable while
    // the hypothesis is tested.

    var job: ?HANDLE = makeKillOnCloseJob();
    if (job) |j| {
        if (AssignProcessToJobObject(j, pi.hProcess) == 0) {
            _ = CloseHandle(j);
            job = null;
        }
    }

    const index = allocSession() orelse {
        _ = CloseHandle(pi.hProcess);
        _ = CloseHandle(pi.hThread);
        ClosePseudoConsole(hpc);
        _ = CloseHandle(in_write);
        _ = CloseHandle(out_read);
        return -1;
    };
    sessions[index] = .{
        .used = true,
        .hpc = hpc,
        .pipe_in_write = in_write,
        .pipe_out_read = out_read,
        .process = pi.hProcess,
        .thread = pi.hThread,
        .job = job,
        .pid = pi.dwProcessId,
    };
    child_pid[0] = @intCast(pi.dwProcessId & 0xff);
    child_pid[1] = @intCast((pi.dwProcessId >> 8) & 0xff);
    child_pid[2] = @intCast((pi.dwProcessId >> 16) & 0xff);
    child_pid[3] = @intCast((pi.dwProcessId >> 24) & 0xff);
    return @intCast(index);
}

fn sessionOf(key: c_int) ?*Session {
    if (key < 0 or key >= MAX_SESSIONS) return null;
    const s = &sessions[@intCast(key)];
    return if (s.used) s else null;
}

var last_error: u32 = 0;

export fn ptyshim_win_last_error() c_int {
    return @intCast(last_error);
}

export fn ptyshim_child_status(master: c_int) c_int {
    const s = sessionOf(master) orelse return -2;
    const w = WaitForSingleObject(s.process, 0);
    if (w == WAIT_OBJECT_0) {
        var code: DWORD = 0;
        if (GetExitCodeProcess(s.process, &code) == 0) return -3;
        // exited: encode exit code + 1000 so 42 becomes 1042
        return if (code > 0x7fffffff) -@as(c_int, @intCast(code & 0xffff)) else @intCast(@as(c_int, @intCast(code)) + 1000);
    }
    if (w == 0x102) return 0; // WAIT_TIMEOUT: still running
    return -4;
}

export fn ptyshim_resize(master: c_int, cols: c_int, rows: c_int) c_int {
    const s = sessionOf(master) orelse return -1;
    const size = COORD{ .X = @intCast(cols), .Y = @intCast(rows) };
    return if (ResizePseudoConsole(s.hpc, size) == 0) 0 else -1;
}

// Nonblocking read: PeekNamedPipe reports availability, ReadFile only runs
// when bytes are waiting, so the pump loop never stalls on an empty pipe.
export fn ptyshim_read(master: c_int, buf: [*]u8, buf_len: usize) c_int {
    const s = sessionOf(master) orelse return -1;
    var total: usize = 0;
    while (total < buf_len) {
        var avail: DWORD = 0;
        if (PeekNamedPipe(s.pipe_out_read, null, 0, null, &avail, null) == 0) {
            last_error = GetLastError();
            break;
        }
        if (avail == 0) break;
        const want: DWORD = @intCast(@min(buf_len - total, avail));
        var got: DWORD = 0;
        if (ReadFile(s.pipe_out_read, buf + total, want, &got, null) == 0) {
            last_error = GetLastError();
            break;
        }
        if (got == 0) break;
        total += @intCast(got);
    }
    if (total == 0) return 0;
    return @intCast(total);
}

export fn ptyshim_write(master: c_int, buf: [*]const u8, buf_len: usize) c_int {
    const s = sessionOf(master) orelse return -1;
    var wrote: DWORD = 0;
    if (WriteFile(s.pipe_in_write, buf, @intCast(buf_len), &wrote, null) == 0) return -1;
    return @intCast(wrote);
}

export fn ptyshim_close(master: c_int) c_int {
    const s = sessionOf(master) orelse return -1;
    ClosePseudoConsole(s.hpc);
    _ = CloseHandle(s.pipe_in_write);
    _ = CloseHandle(s.pipe_out_read);
    _ = CloseHandle(s.process);
    _ = CloseHandle(s.thread);
    if (s.job) |j| _ = CloseHandle(j);
    s.used = false;
    return 0;
}

// Polls all sessions for exited processes. Returns (index+1) of the first
// exited one and writes its exit code little-endian into status; the TS side
// maps keys back to sessions the same way it does POSIX pids.
export fn ptyshim_reap_nohang(status: [*]u8, status_len: usize) c_int {
    if (status_len < 4) return -1;
    for (&sessions, 0..) |*s, i| {
        if (!s.used) continue;
        if (WaitForSingleObject(s.process, 0) == WAIT_OBJECT_0) {
            var code: DWORD = 0;
            _ = GetExitCodeProcess(s.process, &code);
            status[0] = @intCast(code & 0xff);
            status[1] = @intCast((code >> 8) & 0xff);
            status[2] = @intCast((code >> 16) & 0xff);
            status[3] = @intCast((code >> 24) & 0xff);
            return @intCast(i + 1);
        }
    }
    return 0;
}

export fn ptyshim_exit_code(status: c_int) c_int {
    return status; // windows reports the exit code directly
}

export fn ptyshim_exit_signal(status: c_int) c_int {
    _ = status;
    return 0; // no unix-style exit signals on windows
}

// Keys in the kill path are session indices on windows, not pids; the TS
// server keys sessions by the spawn return value either way.
export fn ptyshim_kill(key: c_int, sig: c_int) c_int {
    _ = sig;
    const s = sessionOf(key) orelse return -1;
    // The job object is what makes this a tree kill: every child the shell
    // spawned is in it, and terminating the job ends them all.
    if (s.job) |j| return if (TerminateJobObject(j, 1) != 0) 0 else -1;
    return -1;
}

export fn ptyshim_kill_group(key: c_int, sig: c_int) c_int {
    return ptyshim_kill(key, sig); // the job already covers the group
}
