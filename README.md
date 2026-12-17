# @espetro/pty-ts

Real pseudo-terminals for TypeScript runtimes that cannot load native addons.

```
host process (any runtime)              pty-ts-sidecar (prebuilt binary)
┌─────────────────────────┐            ┌──────────────────────────┐
│  SidecarPtyBackend      │  frames    │  forkpty / ConPTY,       │
│  plain TypeScript,      │ ────────►  │  resize, signals,        │
│  zero native deps       │  stdin     │  reaping                 │
│                         │ ◄────────  │  ~700 KB static binary   │
└─────────────────────────┘  stdout    └──────────────────────────┘
```

node-pty is the standard answer to terminals in JavaScript, and it is a native
addon. Every runtime upgrade, every Electron version, and every cross-compile
carries its node-gyp build machinery, and anything compiled ahead of time
cannot load it at all. pty-ts moves the syscall surface into a small helper
process that speaks a framed binary protocol over stdin and stdout. The host
side is plain TypeScript with no native dependencies, so any runtime that can
spawn a child process gets real pseudo-terminals: Node, Bun, Electron, or a
binary compiled with [scriptc](https://github.com/vercel-labs/scriptc).

```sh
npm install @espetro/pty-ts
```

```ts
import { SidecarPtyBackend } from "@espetro/pty-ts/sidecar";

const backend = new SidecarPtyBackend(); // prebuilt binary for the host platform
const proc = await backend.spawn({
  shell: "/bin/bash",
  cwd: "/home/user/project",
  cols: 200,
  rows: 50,
  env: { TERM: "xterm-256color", PATH: "/usr/bin:/bin" },
});

proc.onData((data) => process.stdout.write(data));
proc.onExit(({ exitCode, signal }) => console.log("exit", exitCode, signal));
proc.write("ls -la\n");
proc.resize(120, 40);
proc.kill("SIGTERM");
```

The same `PtyBackend` interface has a node-pty implementation, so node-pty
becomes one backend among equals instead of a hard dependency, and switching
is a one-line decision at composition time.

## Why it exists

pty-ts was built for [Orca](https://github.com/stablyai/orca), a desktop IDE
whose terminal stack needs to ship inside ahead-of-time compiled TypeScript.
It fits any tooling in the same position: terminal UIs built on
[vercel-labs/tui](https://github.com/vercel-labs/tui), programs compiled with
[scriptc](https://github.com/vercel-labs/scriptc) or
[pyscriptc](https://github.com/sigilco/pyscriptc), single-file executables,
and Electron apps tired of rebuilding addons for every release. The terminal
emulation problem is orthogonal; this library owns only the kernel side:
forkpty on POSIX, ConPTY on Windows, resize, process-group signals, reaping.

## Measured

Same machine, same workload (a 4 MB `cat` inside the terminal, 200x50):

| backend | throughput | first-byte latency |
|---|---|---|
| pty-ts sidecar | 116 MB/s | ~0 ms |
| node-pty | 11.6 MB/s | ~3 ms |

## Soft PTY backend (browser and other non-native runtimes)

For runtimes that cannot spawn the sidecar — a browser tab running processes
in WASM, an in-process worker host — `@espetro/pty-ts/soft` provides a userspace
pseudo-terminal: a byte-level line discipline (canonical mode, echo, erase
keys, signals, termios, winsize) implemented in pure TypeScript with no
`node:` or DOM imports. It is the same object model a kernel pty has: a
`master` (the terminal side, e.g. xterm.js) and a `slave` (the process side).

```ts
import { createPty } from "@espetro/pty-ts/soft";

const pty = createPty({ cols: 80, rows: 24 });
pty.master.write("ls -la\r");        // keystrokes -> line discipline
pty.slave.onData((line) => ...);     // "ls -la\n" -> process stdin
pty.slave.write("total 0\n");        // process stdout -> master.onData (with ONLCR)
pty.setForeground(job);              // tcsetpgrp: who gets ^C/^\/^Z/SIGWINCH
```

`@espetro/pty-ts/backend-soft` implements the same `PtyBackend` contract as the other
backends. A runtime supplies one seam — `SoftRuntime.spawnOnPty(input, pty)`
returning `{ output, exit, kill }` — and pty-ts owns the pty pair, signal
escalation (cooperative signal, then hard kill after a grace period), and the
`PtyProcess` surface:

```ts
import { createSoftBackend } from "@espetro/pty-ts/backend-soft";

const backend = createSoftBackend({
  spawnOnPty: async (input, pty) => ({
    output: jobStdoutStream,   // ReadableStream<string>, pre-OPOST bytes
    exit: jobExitPromise,      // Promise<number>
    kill: () => job.kill(),
  }),
});
const proc = await backend.spawn({ shell, args, cwd, cols, rows, env });
```

`@espetro/pty-ts/soft/streams` adapts a `SoftPty` to web `ReadableStream`/
`WritableStream` pairs (master and slave directions); `@espetro/pty-ts/soft/node-streams`
does the same for `node:stream`.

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

Kernel terminal reads chunk at the line-discipline size of about 4 KB, so
per-read overhead dominates naive implementations. The sidecar drains
everything the kernel has in one FFI call and frames carry up to 64 KB each.

## Platforms

Prebuilt sidecars ship in the npm package for Linux x64/arm64 (glibc and
musl), macOS x64/arm64, and Windows x64. The POSIX shim is a thin C-ABI layer
over [zigpty](https://github.com/pithings/zigpty) (vendored, pinned,
unmodified); the Windows shim drives the ConPTY API directly and puts every
shell in a kill-on-close job object. Both compile from one Linux host with
zig, and the TypeScript server compiles with scriptc, which is also what the
helper itself is written in. Building from source:

```sh
npm install
node scripts/build-sidecars.mjs   # all targets, or pass target names
```

Linux is verified end to end: interactive shell round-trips, exact exit
codes, resize propagation, process-group kill, host-death cleanup. The
Windows shim passes process creation, output flow, and exit-code propagation
in CI; interactive ConPTY sessions cannot run on GitHub-hosted runners (the
reference MSDN sample fails identically there), so desktop validation of
interactive Windows sessions is the remaining open item.

The lifecycle is crash-safe by construction. The sidecar reads stdin; when
the host dies the pipe closes, the sidecar exits, the kernel closes the pty
masters, and the shells get SIGHUP. There is no orphan reaping logic because
there is nothing to reap.

## License

MIT
