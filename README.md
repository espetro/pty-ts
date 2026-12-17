# ptylib

Real pseudo-terminals for TypeScript runtimes that cannot load native addons.

```
host process (any runtime)              ptylib-sidecar (prebuilt binary)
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
cannot load it at all. ptylib moves the syscall surface into a small helper
process that speaks a framed binary protocol over stdin and stdout. The host
side is plain TypeScript with no native dependencies, so any runtime that can
spawn a child process gets real pseudo-terminals: Node, Bun, Electron, or a
binary compiled with [scriptc](https://github.com/vercel-labs/scriptc).

```sh
npm install ptylib
```

```ts
import { SidecarPtyBackend } from "ptylib/sidecar";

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

ptylib was built for [Orca](https://github.com/stablyai/orca), a desktop IDE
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
| ptylib sidecar | 116 MB/s | ~0 ms |
| node-pty | 11.6 MB/s | ~3 ms |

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
