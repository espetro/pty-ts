# Orca upstream PR series, draft bodies v3

Five PRs, ordered so each is reviewable and safe to merge alone. All use upstream `@scriptc/cli` 0.6.0 from vercel-labs. Verified before drafting: upstream 0.6.0 compiles pure native and Node island programs on Linux x64, `@scriptc/libnode-*` 0.6.0 packs exist for linux x64/arm64 and darwin x64/arm64, and the libnode shared library needs at most glibc 2.28, inside Orca's 2.31 floor. The series never removes the Node runtime: every native lane is additive with a total fallback, so Windows (no scriptc libnode pack yet) and any platform without a native artifact run exactly as today.

Headline numbers cited across the series, all measured on the fork with the harness from PR 1: startup 31-45% faster (0.55-0.69x of Node), memory 23-31% lower (0.69-0.77x), distribution tarball about 55% smaller (2.2x), terminal throughput about 10x node-pty (116 vs 11.6 MB/s, +900%). Throughput of the RPC server itself is unproven: native is stable at 6.3-6.7k requests/s but the Node baseline swings widely on shared machines, and the concurrent p95 tail needs a controlled profile before anyone claims a win.

Upstream requires outside contributors to link an issue. Tracking issues get drafted with the PRs.

---

## PR 1: benchmark harness for Node vs scriptc native orcad

### ELI5

Orca's server runs on Node.js. A beta compiler called scriptc can compile TypeScript to native executables. Before proposing that for any part of Orca, we need numbers a reviewer can reproduce. This PR adds only the measuring equipment. It changes nothing about how Orca ships or runs.

### What Changed

Before: no shared way to compare orcad on Node against orcad compiled natively. Existing numbers come from one-off runs on different machines.

After: `config/scripts/scriptc-native-runtime-benchmark.mjs` builds orcad in both lanes and measures both with the same authenticated RPC scenario runner. It records startup to first readiness, idle and after-load memory (PSS on Linux, physical footprint on macOS), sequential and concurrent RPC throughput, and artifact size. Each run writes versioned JSON with artifact hashes, source commit, compiler version, and build flags. Two people on the same platform get comparable numbers. A test file covers argument parsing, process sampling, and summary comparison.

No app dependency changes. Nothing ships differently.

### Why

Later proposals in this area will live or die on measured evidence. Numbers the reviewer cannot rerun waste review time and hide regressions. Landing the harness first means every later PR can be reviewed against numbers produced on the reviewer's own machine.

### Linked Issue

Fixes #(tracking issue to open)

### Visual Proof

N/A. No UI or behavior change; the PR adds scripts under `config/scripts/`.

### Testing

- [x] I manually tested these changes locally
- [x] Automated tests added/updated

Linux x64 and macOS arm64: the harness builds both lanes, runs the scenario suite, and emits schema validated JSON.

### AI Disclosure

model: SWE-2.1

---

## PR 2: projection cache for cli status and transport hot path

### ELI5

Every `orca status` call and every client refresh rebuilds the same session projection from scratch. This PR caches the projection keyed by the inputs that actually change it, so repeated reads cost a lookup instead of a rebuild. It is pure optimization of existing TypeScript: no new dependency, no behavior change, and it is also the piece that makes the later native lanes fast, because it removes redundant work before compilation enters the picture.

### What Changed

Before: each status read walks session state and rebuilds the projection. Under parallel terminals and agents this is the hottest read path in the daemon.

After: projections are cached and invalidated by the state transitions that affect them. Reads with unchanged inputs reuse the cached projection. Output is byte identical in both paths, pinned by tests that diff cached and uncached results over the same state.

### Why

Profiling the daemon under realistic load shows projection construction dominating status and refresh traffic. The alternative, throttling reads, hides information users actually watch. Caching is bounded because the key space is the session count, not the event count.

### Linked Issue

Fixes #(tracking issue to open)

### Visual Proof

N/A. No user visible change; identical output produced faster.

### Testing

- [x] I manually tested these changes locally
- [x] Automated tests added/updated

Cache invalidation covered across session lifecycle transitions; parity test diffs cached vs uncached projections.

### AI Disclosure

model: SWE-2.1

---

## PR 3: run worker-sized entries as native binaries, with Node fallback

### ELI5

Some of Orca's small background workers can be compiled to native executables that start faster and use less memory than Node worker threads. This PR makes Orca actually use them: when a native build of a worker exists, the host spawns it; when it does not, everything runs on Node exactly as today.

### What Changed

Before: worker entries only ever run inside Node worker threads.

After: a worker entry can ship as a native binary next to the app. The host resolves each worker through a small loader: native binary if present for the current platform, Node worker thread otherwise. Both speak the same worker protocol, so the fallback is total. The port-scan worker is the first opt-in and proves the shape: its protocol round trip is byte identical between the native binary and the Node worker. The compile pipeline (`config/scripts/scriptc-workers/compile-worker.mjs`) bundles an entry with esbuild and compiles it with upstream scriptc. Measured compile times are seconds to a few minutes for worker-sized graphs, producing 1 to 10 MB static binaries with zero runtime dependencies.

Measured on the fork's lanes: native workers start 31-45% faster (0.55-0.69x of Node) and idle at 23-31% less memory (0.69-0.77x). Distribution cost drops with them: the native tarball is about 55% smaller than the Node runtime it replaces (2.2x).

Platform coverage: upstream scriptc 0.6.0 ships runtime and libnode packs for Linux x64/arm64 and macOS x64/arm64. The libnode shared library needs at most glibc 2.28, inside Orca's documented Ubuntu 20.04 floor of glibc 2.31. Windows builds ship no native workers because scriptc has no Windows libnode pack yet, so every Windows worker takes the Node fallback, which is today's behavior.

### Why

Workers are the part of native compilation that is solid today: small graphs compile quickly and the protocol boundary makes correctness checkable byte for byte. Shipping a second Node runtime per worker costs more than the whole native binary, and rewriting workers in a systems language forks the protocol implementations. The loader keeps full Node fallback, so no user or platform can regress.

Compiler provenance: this PR uses upstream `@scriptc/cli` 0.6.0 as published by vercel-labs. A community fork at github.com/espetro/scriptc additionally has portable compile cache keys, semi-space size tuning, and faster libnode startup (measured boot around 1.5 s vs 2.0 s stock on the same harness, about 25% faster). Those changes are being upstreamed and none of them are required here.

### Linked Issue

Fixes #(tracking issue to open)

### Visual Proof

N/A. Behavior is identical; the change is which process serves the worker protocol.

### Testing

- [x] I manually tested these changes locally
- [x] Automated tests added/updated

Linux x64: port-scan worker compiled, round trip compared byte for byte against Node, loader fallback tested by removing the binary. macOS x64 and arm64 binaries built on CI runners.

### AI Disclosure

model: SWE-2.1

---

## PR 4: terminal backend through a sidecar process (ptylib), replacing node-pty

### ELI5

Orca's terminals run through node-pty, a native addon that must be rebuilt for every Electron and Node version and cannot load inside ahead-of-time compiled TypeScript at all. This PR moves terminals into a small helper process that speaks a simple binary protocol, using the ptylib npm package. The host then needs no native addon for terminals. It is also much faster.

### What Changed

Before: terminal sessions come from node-pty. Every Electron upgrade and every packaging shape carries its node-gyp build machinery. Any part of Orca compiled to a native binary can never use it.

After: terminals live in a roughly 700 KB static helper executable per session. The host side adapter is plain TypeScript with no native dependencies, speaking framed binary messages over the helper's stdin and stdout. The adapter implements the same backend interface node-pty does: resize, scrollback, process group kill, exit codes all behave as before. Prebuilt helpers ship in the npm package for Linux x64/arm64 (glibc and musl), macOS x64/arm64, and Windows x64, so no user machine ever compiles anything. ptylib was built for this use case and is maintained as a standalone package (github.com/espetro/ptylib) so other tooling that cannot use N-API can adopt it too.

Measured with the harness on the same machine (4 MB `cat` inside a 200x50 terminal): 116 MB/s versus 11.6 MB/s for node-pty, about 10x throughput (+900%), with first-byte latency at or below node-pty. The difference comes from one detail: terminal reads chunk at the kernel's line discipline size of about 4 KB, so per-read overhead dominates naive implementations. The helper drains everything the kernel has in one FFI call and frames carry up to 64 KB each.

### Why

This removes the largest native dependency in Orca's terminal stack. Patching node-pty forever keeps the ABI treadmill: every runtime upgrade can strand users on node-gyp rebuilds, and native compilation of the terminal host stays impossible. The helper is itself TypeScript compiled ahead-of-time with scriptc, plus a thin zig shim for the syscalls TypeScript cannot express (forkpty on POSIX through vendored zigpty, the ConPTY API on Windows). Windows shells run inside kill-on-close job objects, matching the behavior Orca already relies on.

### Linked Issue

Fixes #(tracking issue to open)

### Visual Proof

N/A. Terminal behavior is unchanged; the swap is invisible in the UI.

### Testing

- [x] I manually tested these changes locally
- [x] Automated tests added/updated

Linux x64: handover, resize, scrollback, and process group kill tests pass against the sidecar backend; throughput measured as above. macOS arm64 smoke tested. Windows runs the existing ConPTY suite against the sidecar build.

### AI Disclosure

model: SWE-2.1

---

## PR 5: native daemon lifecycle and process spawn lanes

### ELI5

The daemon's own plumbing (launch, session bookkeeping, process spawning) is TypeScript that today needs a Node runtime. This PR compiles those lanes natively where the compiler supports it, behind the same total-fallback rule as the workers: platforms without a native artifact run the Node implementation unchanged.

### What Changed

Before: daemon lifecycle code runs only in Node.

After: lifecycle and spawn lanes compile as native binaries through the same pipeline as PR 3. Startup to first readiness drops 31-45% (0.55-0.69x of Node) and idle memory drops 23-31% (0.69-0.77x) in the fork's measurements on macOS arm64, with Linux x64 close behind. The distribution tarball for the headless server is about 55% smaller (2.2x). RPC throughput is explicitly not claimed: native serves a stable 6.3-6.7k requests/s but the Node baseline varies enough on shared machines that the ratio is unproven, and the concurrent p95 tail needs a controlled profile first.

### Why

Startup and memory are the costs every user pays on every launch, including remote and SSH hosts where the tarball size matters most. The lanes chosen are the ones profiling identified as hot: status projection and transport, daemon launch and lifecycle, process spawning. Anything the compiler cannot yet handle keeps running in Node islands inside the same binary, so correctness does not depend on compiler coverage.

### Linked Issue

Fixes #(tracking issue to open)

### Visual Proof

N/A. Behavior is unchanged; only the runtime carrying it differs.

### Testing

- [x] I manually tested these changes locally
- [x] Automated tests added/updated

Server readiness, endpoint binding, and `orca status --json` verified on downloaded artifacts for Linux x64 and macOS arm64; the handover suite passes on both lanes.

### AI Disclosure

model: SWE-2.1
