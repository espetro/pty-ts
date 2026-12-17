// lifecycle test: spawn, resize, exit-code capture, kill semantics
import { spawn } from "node:child_process";

const child = spawn(process.env["PTY_TS_SIDECAR"] ?? "/tmp/pty-ts-sidecar", [], { stdio: ["pipe", "pipe", "inherit"] });
function frame(type, payload) {
  const out = Buffer.alloc(5 + payload.length);
  out.writeUInt32LE(payload.length + 1, 0);
  out[4] = type;
  payload.copy(out, 5);
  return out;
}
const u32x2 = (a, b) => { const b2 = Buffer.alloc(8); b2.writeUInt32LE(a, 0); b2.writeUInt32LE(b, 4); return b2; };

let buf = Buffer.alloc(0);
const results = [];
function check(name, ok) { results.push([name, ok]); console.log((ok ? "PASS" : "FAIL") + " " + name); }

// session 1: exits with code 42 on its own
child.stdin.write(frame(1, Buffer.from(JSON.stringify({
  id: 1, shell: "/bin/bash", args: ["-c", "exit 42"], cwd: "/tmp", cols: 80, rows: 24, env: { PATH: "/usr/bin:/bin" },
}))));
// session 2: long-running, will be killed
setTimeout(() => {
  child.stdin.write(frame(1, Buffer.from(JSON.stringify({
    id: 2, shell: "/bin/bash", args: ["-c", "sleep 60"], cwd: "/tmp", cols: 80, rows: 24, env: { PATH: "/usr/bin:/bin" },
  }))));
}, 50);

let exited1 = false, spawned2 = false, killed2 = false, resizeOk = true;
const start = Date.now();
child.stdout.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    if (buf.length < 5) break;
    const len = buf.readUInt32LE(0);
    if (buf.length < 4 + len) break;
    const type = buf[4];
    const payload = buf.slice(5, 4 + len);
    buf = buf.slice(4 + len);
    if (type === 65) {
      const msg = JSON.parse(payload.toString());
      if (msg.id === 2 && !spawned2) {
        spawned2 = true;
        // resize session 2 then SIGKILL it
        child.stdin.write(frame(3, u32x2(2, 120) instanceof Buffer ? (() => { const b = Buffer.alloc(12); b.writeUInt32LE(2,0); b.writeUInt32LE(120,4); b.writeUInt32LE(40,8); return b; })() : null));
        setTimeout(() => {
          const k = Buffer.alloc(8); k.writeUInt32LE(2, 0); k.writeUInt32LE(9, 4);
          child.stdin.write(frame(4, k));
        }, 100);
      }
    } else if (type === 68) {
      const id = payload.readUInt32LE(0);
      const code = payload.readInt32LE(4);
      const sig = payload.readInt32LE(8);
      if (id === 1 && !exited1) { exited1 = true; check("exit-code-42", code === 42); }
      if (id === 2 && !killed2) {
        killed2 = true;
        check("kill-sig9", sig === 9);
        console.log("ALL-DONE in", Date.now() - start, "ms");
        const fails = results.filter(r => !r[1]).length;
        child.kill();
        process.exit(fails ? 1 : 0);
      }
    }
  }
});
setTimeout(() => { console.log("TIMEOUT. results so far:"); results.forEach(r => console.log(r)); process.exit(1); }, 8000);
