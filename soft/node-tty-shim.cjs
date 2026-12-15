// ptylib soft/node-tty-shim: polling fallback tty shim, ported verbatim from
// the browser-pty proof (which ran it inside a bolo process worker).
// Userland tty shim: runs INSIDE the process worker (required by the
// generated launcher). Stand-in for what bolo's process shim would do natively
// once Process.input / spawn({terminal}) / Process.resize exist upstream.
// Transport (all existing bolo surface, nothing patched):
//   host -> process : VFS files  $PTY_DIR/in (base64 frames), $PTY_DIR/ctl (json)  [polled, sync fs]
//   process -> host : OSC 777;pty;... in the stdout stream (mode changes)
const fs = require("fs");
const EventEmitter = require("events");
const dir = process.env.PTY_DIR;
const osc = (s) => process.stdout.write("\x1b]777;pty;" + s + "\x07");
const readCtl = () => { try { return JSON.parse(fs.readFileSync(dir + "/ctl", "utf8")); } catch { return null; } };
let ctl = readCtl() || { cols: 80, rows: 24, sig: 0, signame: "", eof: 0 };

const stdin = new EventEmitter();
Object.assign(stdin, { isTTY: true, fd: 0, isRaw: false, readable: true });
stdin.setRawMode = (f) => { stdin.isRaw = !!f; osc("raw=" + (f ? 1 : 0)); return stdin; };
stdin.setEncoding = () => stdin; stdin.ref = stdin.unref = () => stdin;
stdin.pause = () => { resumed = false; flowing = false; stop(); return stdin; };
stdin.resume = () => { resumed = true; flowing = true; start(); return stdin; };
stdin.read = () => null;
stdin.pipe = (d) => { stdin.on("data", (c) => d.write(c)); return d; };
stdin[Symbol.asyncIterator] = async function* () {
  const q = []; let wake, done = false;
  stdin.on("data", (c) => { q.push(c); wake?.(); }); stdin.on("end", () => { done = true; wake?.(); });
  while (!done || q.length) { if (!q.length) await new Promise((r) => (wake = r)); while (q.length) yield q.shift(); }
};
const so = process.stdout, se = process.stderr;
for (const s of [so, se]) { s.isTTY = true; s.columns = ctl.cols; s.rows = ctl.rows;
  s.getWindowSize = () => [s.columns, s.rows]; s.hasColors = () => true; s.getColorDepth = () => 8; }
process.stdin = stdin;

let resumed = false, flowing = false, timer = null, frames = 0, sigSeen = ctl.sig, eofSeen = 0, dims = ctl.cols + "x" + ctl.rows;
const dec = new TextDecoder();
let dbgN=0;
function pump() {
  if (process.env.PTY_DEBUG && dbgN++ % 25 === 0) { let t='?'; try{t=fs.readFileSync(dir+'/in','utf8').length}catch(e){t='ERR '+e.message} process.stderr.write('[shim pump flowing='+flowing+' inlen='+t+' frames='+frames+']\n'); }
  const c = readCtl(); if (!c) return;
  if (c.cols + "x" + c.rows !== dims) {
    dims = c.cols + "x" + c.rows; so.columns = se.columns = c.cols; so.rows = se.rows = c.rows;
    so.emit("resize"); process.emit("SIGWINCH", "SIGWINCH");
  }
  if (c.sig !== sigSeen) { sigSeen = c.sig;
    // Node default action for SIGINT with no handler: terminate, 128+2.
    if (process.listenerCount(c.signame) === 0) process.exit(128 + ({ SIGINT: 2, SIGQUIT: 3, SIGHUP: 1, SIGTSTP: 20 }[c.signame] || 2));
    process.emit(c.signame, c.signame); }
  if (flowing) {
    let txt = ""; try { txt = fs.readFileSync(dir + "/in", "utf8"); } catch {}
    const lines = txt ? txt.split("\n").filter(Boolean) : [];
    for (; frames < lines.length; frames++) {
      const bin = atob(lines[frames]); const u8 = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
      stdin.emit("data", dec.decode(u8));
    }
    if (c.eof && !eofSeen) { eofSeen = 1; stdin.readable = false; stdin.emit("end"); stdin.emit("close"); }
  }
}
function start() { if (!timer) { timer = setInterval(pump, 20); } }
function stop() { if (timer) { clearInterval(timer); timer = null; } }
// stdin flows as soon as someone listens (node semantics); signals/resize are
// polled by the same timer, so a process that never reads stdin but handles
// SIGINT still needs the timer: start it when such a listener appears.
const hook = (target, names, fn) => {
  for (const m of ["on", "once", "addListener", "prependListener"]) {
    const orig = target[m]; if (!orig) continue;
    target[m] = function (ev, ...rest) { if (names.includes(ev)) fn(ev); return orig.call(this, ev, ...rest); };
  }
};
hook(stdin, ["data", "readable", "end"], () => { flowing = true; start(); });
// node: a stdin with no data/readable listeners (and not resume()d) must not keep the loop alive
for (const m of ["removeListener", "off", "removeAllListeners"]) {
  const orig = stdin[m]; if (!orig) continue;
  stdin[m] = function (...a) { const r = orig.apply(this, a);
    if (!resumed && !stdin.listenerCount("data") && !stdin.listenerCount("readable")) { flowing = false; stop(); } return r; };
}
// signals/resize never keep a node process alive: the unref'd guard below polls for them.
// A process with no listeners must still die on ^C: poll cheaply with an unref'd timer.
const guard = setInterval(pump, 50); guard.unref?.();

// WORKAROUND for bolo readline shim (node-web-shims/src/readline.ts:115): Interface.close()
// never pauses input nor removes its data/end listeners (node does), so stdin would keep the loop alive.
try {
  const rlm = require("readline"); const orig = rlm.createInterface;
  rlm.createInterface = function (...a) {
    const rl = orig.apply(this, a); const inp = (a[0] && a[0].input) || a[0];
    if (inp === stdin) rl.on("close", () => { stdin.removeAllListeners("data"); stdin.removeAllListeners("end"); stdin.pause(); });
    return rl;
  };
} catch (e) { process.stderr.write("[shim] readline patch failed: " + e.message + "\n"); }
