// smoke: spawn bash through the compiled sidecar, write a command, expect output
import { spawn } from "node:child_process";

const child = spawn(process.env["PTY_TS_SIDECAR"] ?? "/tmp/pty-ts-sidecar", [], { stdio: ["pipe", "pipe", "inherit"] });

function frame(type, payload) {
  const out = Buffer.alloc(5 + payload.length);
  out.writeUInt32LE(payload.length + 1, 0);
  out[4] = type;
  payload.copy ? payload.copy(out, 5) : out.set(payload, 5);
  return out;
}

const spec = {
  id: 1, shell: "/bin/bash", args: [], cwd: "/tmp", cols: 80, rows: 24,
  env: { TERM: "xterm-256color", PATH: "/usr/bin:/bin" },
};
child.stdin.write(frame(1, Buffer.from(JSON.stringify(spec))));

let buf = Buffer.alloc(0);
let spawned = false;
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
      console.log("SPAWNED", JSON.parse(payload.toString()));
      spawned = true;
      const cmd = Buffer.from("echo pty-$((40+2))-`pwd`\n");
      const w = Buffer.alloc(4 + cmd.length);
      w.writeUInt32LE(1, 0);
      cmd.copy(w, 4);
      child.stdin.write(frame(2, w));
    } else if (type === 67) {
      const text = payload.slice(4).toString();
      console.log("DATA:", JSON.stringify(text.slice(0, 90)));
      if (/pty-42-(\/private)?\/tmp/.test(text)) {
        console.log("SMOKE-PASS in", Date.now() - start, "ms");
        child.kill();
        process.exit(0);
      }
    } else if (type === 68) {
      console.log("EXIT", payload.readUInt32LE(4));
    } else if (type === 66 || type === 69) {
      console.log("ERROR:", payload.toString());
    }
  }
});
setTimeout(() => { console.log("TIMEOUT — no pty-42 in 8s. spawned:", spawned); process.exit(1); }, 8000);
