// host-death cascade: kill the host adapter process tree root, verify the
// sidecar exits and the child shell is reaped (no orphans)
import { spawn } from "node:child_process";
process.env.PTYLIB_BACKEND_URL = new URL("../src/backend-sidecar.ts", import.meta.url).href;

// launch a "host" that spawns the sidecar and one long-running shell, then reports pids
const host = spawn("node", ["--experimental-strip-types", "-e", `
const { SidecarPtyBackend } = await import(process.env.PTYLIB_BACKEND_URL);
const backend = new SidecarPtyBackend({ binaryPath: process.env["PTYLIB_SIDECAR"] ?? "/tmp/ptylib-sidecar" });
const proc = await backend.spawn({
  shell: "/bin/bash", args: ["-c", "sleep 300"], cwd: "/tmp", cols: 80, rows: 24,
  env: { PATH: "/usr/bin:/bin" },
});
console.log("SHELLPID:" + proc.pid);
setInterval(() => {}, 1000);
`], { stdio: ["pipe", "pipe", "inherit"] });

let shellPid = 0;
host.stdout.on("data", (chunk) => {
  const m = chunk.toString().match(/SHELLPID:(\d+)/);
  if (m) shellPid = parseInt(m[1]);
});
await new Promise(r => setTimeout(r, 1500));
if (!shellPid) { console.log("FAIL: no shell pid reported"); process.exit(1); }

// find the sidecar pid (child of host)
const { execSync } = await import("node:child_process");
const psOut = execSync("ps -eo pid,ppid,comm").toString();
const sidecarLine = psOut.split("\n").find(l => l.includes("ptylib-sidecar") && parseInt(l.trim().split(/\s+/)[1]) === host.pid);
const sidecarPid = sidecarLine ? parseInt(sidecarLine.trim().split(/\s+/)[0]) : 0;
console.log("host:", host.pid, "sidecar:", sidecarPid, "shell:", shellPid);

// SIGKILL the host — the worst case, no cleanup opportunity
process.kill(host.pid, "SIGKILL");
await new Promise(r => setTimeout(r, 1500));

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
const sidecarAlive = alive(sidecarPid);
const shellAlive = alive(shellPid);
console.log("after host SIGKILL: sidecar alive:", sidecarAlive, "shell alive:", shellAlive);
if (!sidecarAlive && !shellAlive) { console.log("PASS death-cascade"); process.exit(0); }
console.log("FAIL death-cascade" + (shellAlive ? " (shell orphaned)" : "") + (sidecarAlive ? " (sidecar orphaned)" : ""));
process.exit(1);
