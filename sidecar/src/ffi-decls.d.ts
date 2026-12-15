// Ambient signature-only declarations for the zig pty shim (scriptc FFI).
declare function ptySpawn(cols: number, rows: number, blob: Uint8Array, childPidOut: Uint8Array): number;
declare function ptyResize(master: number, cols: number, rows: number): number;
declare function ptyReapNohang(statusOut: Uint8Array): number;
declare function ptyExitCode(status: number): number;
declare function ptyExitSignal(status: number): number;
declare function ptyKill(pid: number, sig: number): number;
declare function ptyKillGroup(pid: number, sig: number): number;
declare function ptyRead(master: number, buf: Uint8Array): number;
declare function ptyWrite(master: number, buf: Uint8Array): number;
declare function ptyClose(master: number): number;
