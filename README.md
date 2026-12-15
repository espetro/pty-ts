# ptylib

Pseudo-terminal management for JavaScript runtimes with pluggable backends.

The host process loads no native addons. Terminals live in a small sidecar
process that speaks a framed binary protocol over stdin/stdout, so any runtime
that can spawn a child process — Node, Bun, or a TypeScript program compiled
to a native binary — gets real pseudo-terminals without NAPI, node-gyp
rebuilds, or Electron ABI pain.

## Why

node-pty is the incumbent, and it works, but it is a native addon. Every
runtime upgrade, every Electron version, every cross-compile, and every
unusual distribution shape (single-file executables, ahead-of-time compiled
TypeScript) has to carry that addon's build machinery. Projects that compile
TypeScript to a native binary can't load it at all.

ptylib moves the syscall surface into a separate executable. The host-side
adapter is plain TypeScript with no native dependencies. The sidecar itself
is also written in TypeScript — compiled ahead-of-time with
scriptc — with a thin zig shim over zigpty for
the four syscalls TypeScript can't express (forkpty, TIOCSWINSZ, waitpid,
process-group kill). The static binary is about 900 KB.

## Measured

Same machine, same workload (`cat` of a 4 MB file inside the pty, 200x50
terminal):

| backend | throughput | first-byte latency |
|---|---|---|
| ptylib sidecar | 116 MB/s | ~0 ms |
| node-pty | 11.6 MB/s | ~3 ms |

The number depends on one detail worth knowing: pseudo-terminal reads chunk
at the kernel's line-discipline size, about 4 KB, so per-read overhead
dominates naive implementations. The shim drains everything the terminal has
in one FFI call and the frames carry up to 64 KB each, which is most of the
difference.

## Usage

```ts
import { SidecarPtyBackend } from "ptylib/sidecar";
// or: import { NodePtyBackend } from "ptylib/node-pty";

const backend = new SidecarPtyBackend({ binaryPath: "/path/to/ptylib-sidecar" });
const proc = await backend.spawn({
  shell: "/bin/bash",
  args: [],
  cwd: "/home/user/project",
  cols: 80,
  rows: 24,
  env: { TERM: "xterm-256color", PATH: "/usr/bin:/bin" },
});

proc.onData((data) => process.stdout.write(data));
proc.onExit(({ exitCode, signal }) => console.log("exit", exitCode, signal));
proc.write("ls -la\n");
proc.resize(120, 40);
proc.kill("SIGTERM");
```

Both backends implement the same `PtyBackend` interface, so backend selection
is a one-line decision at composition time. node-pty becomes one backend among
equals rather than a hard dependency.

## How it works

```
host process (any runtime)              ptylib-sidecar (native binary)
┌─────────────────────────┐            ┌──────────────────────────┐
│  SidecarPtyBackend      │  frames    │  TS server: protocol,    │
│  - encodes spawn/write/ │ ────────►  │  session lifecycle,      │
│    resize/kill          │  stdin     │  write queues, reaping   │
│  - decodes data/exit    │            │                          │
│                         │ ◄────────  │  zig shim: forkpty,      │
│                         │  stdout    │  ioctl, waitpid, kill    │
└─────────────────────────┘            └───────────┬──────────────┘
                                                    │ master fd
                                              ┌─────▼─────┐
                                              │  shell    │
                                              └───────────┘
```

Frames are length-prefixed: a u32le length, one type byte, then the payload.
Control messages carry JSON; data frames carry raw bytes. The protocol is
compiler-agnostic — anything that implements it can serve as the backend
binary, and the host side never changes.

The lifecycle is crash-safe by construction. The sidecar reads stdin; when
the host dies, the pipe closes, the sidecar exits, the kernel closes the pty
masters, and the shells get SIGHUP. There is no orphan reaping logic because
there is nothing to reap.

## Soft PTY backend (browser and other non-native runtimes)

For runtimes that cannot spawn the sidecar — a browser tab running processes
in WASM, an in-process worker host — `ptylib/soft` provides a userspace
pseudo-terminal: a byte-level line discipline (canonical mode, echo, erase
keys, signals, termios, winsize) implemented in pure TypeScript with no
`node:` or DOM imports. It is the same object model a kernel pty has: a
`master` (the terminal side, e.g. xterm.js) and a `slave` (the process side).

```ts
import { createPty } from "ptylib/soft";

const pty = createPty({ cols: 80, rows: 24 });
pty.master.write("ls -la\r");        // keystrokes -> line discipline
pty.slave.onData((line) => ...);     // "ls -la\n" -> process stdin
pty.slave.write("total 0\n");        // process stdout -> master.onData (with ONLCR)
pty.setForeground(job);              // tcsetpgrp: who gets ^C/^\/^Z/SIGWINCH
```

`ptylib/backend-soft` implements the same `PtyBackend` contract as the other
backends. A runtime supplies one seam — `SoftRuntime.spawnOnPty(input, pty)`
returning `{ output, exit, kill }` — and ptylib owns the pty pair, signal
escalation (cooperative signal, then hard kill after a grace period), and the
`PtyProcess` surface:

```ts
import { createSoftBackend } from "ptylib/backend-soft";

const backend = createSoftBackend({
  spawnOnPty: async (input, pty) => ({
    output: jobStdoutStream,   // ReadableStream<string>, pre-OPOST bytes
    exit: jobExitPromise,      // Promise<number>
    kill: () => job.kill(),
  }),
});
const proc = await backend.spawn({ shell, args, cwd, cols, rows, env });
```

`ptylib/soft/streams` adapts a `SoftPty` to web `ReadableStream`/
`WritableStream` pairs (master and slave directions); `ptylib/soft/node-streams`
does the same for `node:stream`. `ptylib/soft/node-tty-shim` ships the
polling `node:tty` fallback used by the browser-pty proof until a runtime
exposes a real ttyWrap-style hook.

Notable semantics, matching a kernel tty and libuv:

- `slave.setRawMode(true)` is libuv raw mode (`uvRaw`): it clears
  ISIG/ICANON/ECHO but keeps OPOST/ONLCR, so `\n` does not stair-step. Full
  `cfmakeraw` is still available as `makeRaw`.
- `createPty({ passthrough: true })` reproduces pre-ldisc byte-passthrough
  behavior for runtimes migrating an existing guest-side line editor.
- `createPty({ resizeSignals: false })` suppresses SIGWINCH delivery for
  runtimes that fan out resize signals themselves.
- `setForeground` accepts a single job or a set (pipeline stages);
  `slave.takeAvailable()`/`onReadable()`/`isEof()` support pull-mode readers
  that must hold a `read(0)` across an incomplete line.
- `Termios` is a plain JSON-serializable object, safe to ship in a spawn spec
  or `postMessage`.

Conformance: `node --test test/` (32 cases, ported from the soft-pty proof
plus libuv raw-mode, pull-API and resize-reporting coverage).

## Building the sidecar

Requires zig 0.17.1 (minimum 0.16.0, which zigpty needs; 0.14 does not build) and a scriptc toolchain.

The POSIX shim (`sidecar/zig/ptyshim.zig`) is a thin C-ABI layer over
[zigpty](https://github.com/pithings/zigpty) (pi0, MIT), vendored unmodified at
`sidecar/zig/zigpty/` and pinned to commit `60a6002` (see `sidecar/zig/zigpty/VENDORED.md`).
zigpty provides forkpty, chdir, exec with env, winsize, termios defaults,
fd hygiene and resize on both Linux and macOS. The shim keeps only blob
parsing, O_NONBLOCK on the master, drain-read, write, close, kill, group kill,
any-child reap and exit-status decoding. The zig side is built as two modules,
`root` (the shim) and `zigpty`:

```sh
cd sidecar/zig
zig build-lib -O ReleaseFast -static -lc -target <zig-target> \
  --dep zigpty -Mroot=ptyshim.zig -Mzigpty=zigpty/lib.zig \
  -femit-bin=libptyshim-<target>.a
cd ..
scriptc build src/main.ts --ffi ffi.<target>.json -o ptylib-sidecar
```

Each target has its own FFI file, which names the archive it links:

| ptylib target | zig target | ffi json |
|---|---|---|
| darwin-arm64 | aarch64-macos | `ffi.darwin-arm64.json` |
| darwin-x64 | x86_64-macos | `ffi.darwin-x64.json` |
| linux-x64-gnu | x86_64-linux-gnu | `ffi.linux-x64-gnu.json` (links `util`) |
| linux-arm64-gnu | aarch64-linux-gnu | `ffi.linux-arm64-gnu.json` (links `util`) |
| linux-x64-musl | x86_64-linux-musl | `ffi.linux-x64-musl.json` |
| linux-arm64-musl | aarch64-linux-musl | `ffi.linux-arm64-musl.json` |
| windows-x64-gnu | x86_64-windows-gnu | `ffi.windows-x64-gnu.json` (separate shim, below) |

glibc needs `-lutil` at scriptc link time for forkpty (the ffi json does it);
musl and macOS have forkpty in libc. zig cross-compiles every target from one
machine; the archives are not run-tested off the build host (see Status).

Windows is not on zigpty yet: it keeps its own ConPTY-based shim instead of forkpty
(`sidecar/zig/ptyshim_win.zig`), because zigpty's Windows backend has a blocking read and no
kill-on-close job object; the protocol and the TypeScript server don't
change. On Windows the shim keys sessions by table index rather than fd,
drives IO over the ConPTY pipe pair, and puts each spawned shell in a
kill-on-close job object so terminating it takes the whole process tree.
It cross-compiles with `zig build-lib -target x86_64-windows-gnu`. It has not
yet run on a Windows machine — treat it as untested until that verification
happens.

## Status

Verified on Linux: interactive shell round-trips, exact exit codes, resize
propagation to the kernel (SIGWINCH semantics), process-group kill, and
host-death cleanup. Used as the terminal backend in a T3 Code fork behind
its `PtyAdapter` seam.

## License

MIT

## Windows shim status (2026-12-14)

Cross-compiles clean; CI runs a real smoke on windows-latest. Working:
process creation, pseudoconsole attach, output flow, exit-code propagation —
proven by the `cmd /c echo` control round-tripping end to end. Open defect:
interactive shells (both cmd.exe and powershell.exe, so not shell-specific)
exit with code 0 within ~50ms of attach, before any input is written, having
emitted only the console init VT sequences. Eliminated as causes: input write
timing/bytes, environment block contents, pipe inheritance, pipe-close
ordering, HPCON marshalling (that one was real — fixed — but not sufficient).
Resolution (same day): the C reference implementation in `sidecar/zig/conpty_ref.c`
— a straight transcription of the MSDN pseudoconsole sample — fails byte-for-byte
identically on the windows-latest runner (85 init bytes, echo missing, child exit
0), and the spawned shell's prompt text leaks into the runner's own stdout in both
implementations. The shim is exonerated: the pseudoconsole attach silently does
not happen in the GitHub Actions runner environment at all, for any client.
Interactive validation therefore cannot run on GitHub-hosted runners; what CI
proves is build correctness, process creation, output flow, and exit-code
propagation via the one-shot probe, plus byte-identical behavior with the
platform reference. Interactive behavior needs validating on a real Windows
desktop/session — the posix lane has no such caveat.
