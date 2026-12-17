# harness

Verification scripts, run with `node` (or `node --experimental-strip-types`
for the adapter-level ones). Point `PTY_TS_SIDECAR` at the binary under test.

- `smoke.mjs` — spawn a shell, round-trip one command
- `lifecycle.mjs` — exit-code capture and SIGKILL semantics
- `resize.mjs` — resize propagation verified through `stty size`
- `death-cascade.mjs` — SIGKILL the host; sidecar and shells must not orphan
- `throughput.mjs` — 4 MB `cat` throughput through the library API
