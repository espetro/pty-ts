// end-to-end through the actual library API + throughput measurement
import { SidecarPtyBackend } from "/home/ubuntu/repos/ptylib/src/backend-sidecar.ts";

const backend = new SidecarPtyBackend({ binaryPath: process.env["PTYLIB_SIDECAR"] ?? "/tmp/ptylib-sidecar" });

// correctness: interactive round-trip through the adapter API
const proc = await backend.spawn({
  shell: "/bin/bash", args: [], cwd: "/tmp", cols: 80, rows: 24,
  env: { PATH: "/usr/bin:/bin", TERM: "xterm-256color", HOME: "/tmp" },
});
console.log("spawned pid", proc.pid);
let acc = "";
proc.onData((d) => { acc += d; });
proc.write("echo api-$((6*7))\n");
await new Promise((r) => {
  const iv = setInterval(() => {
    if (acc.includes("api-42")) { clearInterval(iv); r(); }
  }, 20);
});
console.log("PASS api-roundtrip");

// throughput: cat a 4MB file inside the pty, measure wall time end-to-end
const tp = await backend.spawn({
  shell: "/bin/bash", args: [], cwd: "/tmp", cols: 200, rows: 50,
  env: { PATH: "/usr/bin:/bin", TERM: "xterm", HOME: "/tmp" },
});
await import("node:fs").then((fs) => {
  const buf = Buffer.alloc(4 * 1024 * 1024);
  for (let i = 0; i < buf.length; i++) buf[i] = 65 + (i % 26);
  fs.writeFileSync("/tmp/tp-blob.bin", buf);
});
let received = 0;
let firstByteAt = 0;
const t0 = Date.now();
tp.onData(() => {});
// count raw bytes via a second listener capturing lengths
const origWrite = tp.write.bind(tp);
let done = false;
const countingProc = tp;
let bytes = 0;
countingProc.onData((d) => {
  if (firstByteAt === 0) firstByteAt = Date.now();
  bytes += d.length;
  if (!done && bytes >= 4 * 1024 * 1024 * 0.95) {
    done = true;
    const wall = Date.now() - t0;
    const mbps = (bytes / 1024 / 1024) / (wall / 1000);
    console.log(`throughput: ${(bytes/1024/1024).toFixed(1)}MB in ${wall}ms = ${mbps.toFixed(1)} MB/s (first-byte latency ${firstByteAt - t0}ms)`);
    finish();
  }
});
origWrite("cat /tmp/tp-blob.bin\n");

async function finish() {
  // baseline comparison: node-pty if available
  try {
    const nodePty = await import("node-pty");
    const np = nodePty.spawn("/bin/bash", [], { cols: 200, rows: 50, cwd: "/tmp", env: { PATH: "/usr/bin:/bin" } });
    let nb = 0;
    const n0 = Date.now();
    np.onData((d) => {
      nb += d.length;
      if (nb >= 4 * 1024 * 1024 * 0.95) {
        const wall = Date.now() - n0;
        console.log(`node-pty baseline: ${(nb/1024/1024).toFixed(1)}MB in ${wall}ms = ${((nb/1024/1024)/(wall/1000)).toFixed(1)} MB/s`);
        np.kill();
        process.exit(0);
      }
    });
    np.write("cat /tmp/tp-blob.bin\n");
    setTimeout(() => { console.log("node-pty baseline timeout, nb:", nb); process.exit(0); }, 15000);
  } catch (e) {
    console.log("node-pty not available for baseline:", String(e).slice(0, 80));
    process.exit(0);
  }
}
setTimeout(() => { console.log("TIMEOUT at bytes:", bytes); process.exit(1); }, 20000);
