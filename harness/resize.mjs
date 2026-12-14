import { SidecarPtyBackend } from "/home/ubuntu/repos/ptylib/src/backend-sidecar.ts";
const backend = new SidecarPtyBackend({ binaryPath: process.env["PTYLIB_SIDECAR"] ?? "/tmp/ptylib-sidecar" });
const proc = await backend.spawn({
  shell: "/bin/bash", args: [], cwd: "/tmp", cols: 80, rows: 24,
  env: { PATH: "/usr/bin:/bin", TERM: "xterm", HOME: "/tmp" },
});
let acc = "";
proc.onData((d) => { acc += d; });
await new Promise(r => setTimeout(r, 300));
proc.write("stty size\n");
await new Promise(r => setTimeout(r, 400));
const before = acc.match(/(\d+) (\d+)\r?\n/);
console.log("before resize:", before ? `rows=${before[1]} cols=${before[2]}` : "unparsed");
proc.resize(132, 43);
await new Promise(r => setTimeout(r, 200));
acc = "";
proc.write("stty size\n");
await new Promise(r => setTimeout(r, 400));
const after = acc.match(/(\d+) (\d+)\r?\n/);
console.log("after resize(132,43):", after ? `rows=${after[1]} cols=${after[2]}` : "unparsed");
const pass = before && after && before[1] === "24" && before[2] === "80" && after[1] === "43" && after[2] === "132";
console.log(pass ? "PASS resize" : "FAIL resize");
process.exit(pass ? 0 : 1);
