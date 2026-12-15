import assert from "node:assert/strict";
import { test } from "node:test";
import { createPty, makeRaw, uvRaw, defaultTermios, type Signal } from "../soft/pty.ts";
import type { Termios } from "../soft/ldisc.ts";

const dec = new TextDecoder();

/** Fresh pty with captured terminal output, process input, signals. */
function rig(opts?: Parameters<typeof createPty>[0]) {
  const pty = createPty(opts);
  const rec = { echo: "", lines: [] as string[], eof: 0, sigs: [] as Array<[Signal, unknown]> };
  pty.master.onData((d) => (rec.echo += dec.decode(d)));
  pty.slave.onData((d) => rec.lines.push(dec.decode(d)));
  pty.slave.onEof(() => rec.eof++);
  pty.onSignal((s, j) => rec.sigs.push([s, j]));
  return { pty, rec };
}

// ---- the three required cases -------------------------------------------

test("required: 'ls -la\\r' echoes the line and delivers 'ls -la\\n'", () => {
  const { pty, rec } = rig();
  pty.master.write("ls -la\r");
  assert.equal(rec.echo, "ls -la\r\n"); // terminal sees CRLF (echo + OPOST/ONLCR)
  assert.deepEqual(rec.lines, ["ls -la\n"]); // ICRNL: process sees \n
});

test("required: 'abc\\x7f\\x7f' erases visually, pending line is 'a'", () => {
  const { pty, rec } = rig();
  pty.master.write("abc\x7f\x7f");
  assert.equal(rec.echo, "abc\b \b\b \b");
  assert.deepEqual(rec.lines, []); // nothing delivered before Enter
  pty.master.write("\r");
  assert.deepEqual(rec.lines, ["a\n"]); // 'b','c' were erased
});

test("required: '\\x03' raises SIGINT for the foreground job and flushes the line", () => {
  const { pty, rec } = rig();
  const job = { tag: "node server.js" };
  pty.setForeground(job);
  pty.master.write("partial");
  pty.master.write("\x03");
  assert.deepEqual(rec.sigs, [["SIGINT", job]]);
  assert.ok(rec.echo.endsWith("^C"));
  pty.master.write("\r");
  assert.deepEqual(rec.lines, ["\n"]); // 'partial' was flushed, not delivered
});

// ---- the rest of the checklist -------------------------------------------

test("^U kills the whole line visibly", () => {
  const { pty, rec } = rig();
  pty.master.write("abcd\x15");
  assert.equal(rec.echo, "abcd" + "\b \b".repeat(4));
  pty.master.write("x\r");
  assert.deepEqual(rec.lines, ["x\n"]);
});

test("^W erases a word, keeps preceding text", () => {
  const { pty, rec } = rig();
  pty.master.write("git commit\x17\r");
  assert.deepEqual(rec.lines, ["git \n"]);
  assert.ok(rec.echo.includes("\b \b".repeat(6)));
});

test("^R reprints the line", () => {
  const { pty, rec } = rig();
  pty.master.write("ab\x12");
  assert.equal(rec.echo, "ab^R\r\nab");
});

test("UTF-8: backspace removes one code point, not one byte", () => {
  const { pty, rec } = rig();
  pty.master.write("é€😀\x7f\x7f\r");
  assert.deepEqual(rec.lines, ["é\n"]);
});

test("^D on empty line = EOF; ^D mid-line flushes without newline", () => {
  const { pty, rec } = rig();
  pty.master.write("\x04");
  assert.equal(rec.eof, 1);
  pty.master.write("ab\x04");
  assert.deepEqual(rec.lines, ["ab"]);
});

test("control char echo as ^X, erase removes both columns", () => {
  const { pty, rec } = rig();
  pty.master.write("\x01\x7f"); // ^A then backspace
  assert.equal(rec.echo, "^A" + "\b \b\b \b");
});

test("^V quotes the next byte (literal ^C reaches the line)", () => {
  const { pty, rec } = rig();
  pty.master.write("\x16\x03\r");
  assert.deepEqual(rec.sigs, []);
  assert.deepEqual(rec.lines, ["\x03\n"]);
});

test("raw mode (vim/top): no echo, no buffering, no ICRNL, ^C is a byte, arrows pass through", () => {
  const { pty, rec } = rig();
  pty.slave.setRawMode(true);
  pty.master.write("a\x03\r\x1b[A");
  assert.equal(rec.echo, "");
  assert.deepEqual(rec.lines, ["a\x03\r\x1b[A"]);
  assert.deepEqual(rec.sigs, []);
});

test("cbreak (isig on, icanon off, echo off): ^C still signals", () => {
  const { pty, rec } = rig();
  const t = makeRaw(pty.slave.getTermios());
  pty.slave.setTermios({ ...t, isig: true });
  pty.master.write("x\x03");
  assert.deepEqual(rec.lines, ["x"]);
  assert.equal(rec.sigs.length, 1);
});

test("canonical -> raw switch makes the pending partial line readable", () => {
  const { pty, rec } = rig();
  pty.master.write("typeahead");
  assert.deepEqual(rec.lines, []);
  pty.slave.setRawMode(true);
  assert.deepEqual(rec.lines, ["typeahead"]);
});

test("^Z and ^\\ map to SIGTSTP / SIGQUIT", () => {
  const { pty, rec } = rig();
  pty.master.write("\x1a\x1c");
  assert.deepEqual(rec.sigs.map((s) => s[0]), ["SIGTSTP", "SIGQUIT"]);
});

test("resize: winsize updates, onResize fires, SIGWINCH goes to foreground job", () => {
  const { pty, rec } = rig({ cols: 80, rows: 24 });
  const sizes: unknown[] = [];
  pty.slave.onResize((s) => sizes.push(s));
  pty.setForeground("job1");
  pty.master.resize(120, 40);
  pty.master.resize(120, 40); // no-op, same size: no duplicate signal (kernel does the same)
  assert.deepEqual(pty.slave.getWindowSize(), { cols: 120, rows: 40 });
  assert.deepEqual(sizes, [{ cols: 120, rows: 40 }]);
  assert.deepEqual(rec.sigs, [["SIGWINCH", "job1"]]);
});

test("OPOST/ONLCR: process '\\n' reaches terminal as '\\r\\n'", () => {
  const { pty, rec } = rig();
  pty.slave.write("hi\n");
  assert.equal(rec.echo, "hi\r\n");
});

test("XOFF/XON: ^S holds terminal output until ^Q", () => {
  const { pty, rec } = rig();
  pty.master.write("\x13");
  pty.slave.write("held");
  assert.equal(rec.echo, "");
  pty.master.write("\x11");
  assert.equal(rec.echo, "held");
  assert.deepEqual(rec.lines, []); // ^S/^Q never reach the process
});

test("bracketed paste: markers and embedded newlines pass through verbatim in raw mode", () => {
  const { pty, rec } = rig();
  pty.slave.write("\x1b[?2004h"); // app enables it; ldisc just forwards to xterm
  pty.slave.setRawMode(true);
  const paste = "\x1b[200~line1\nline2\x1b[201~";
  pty.master.write(paste);
  assert.deepEqual(rec.lines, [paste]);
});

test("master.close(): SIGHUP to fg job and EOF to the process", () => {
  const { pty, rec } = rig();
  pty.setForeground("j");
  pty.master.close();
  assert.deepEqual(rec.sigs, [["SIGHUP", "j"]]);
  assert.equal(rec.eof, 1);
});

// ---- libuv raw-mode fix (the demo's uvRaw, now upstream) -------------------

test("setRawMode(true) keeps OPOST/ONLCR (libuv UV_TTY_MODE_RAW): '\\n' does not stair-step", () => {
  const { pty, rec } = rig();
  pty.slave.write("hi\n");
  assert.equal(rec.echo, "hi\r\n");
  rec.echo = "";
  pty.slave.setRawMode(true);
  // uvRaw: ISIG/ICANON/ECHO off but OPOST/ONLCR preserved.
  const t = pty.slave.getTermios();
  assert.equal(t.opost, true);
  assert.equal(t.onlcr, true);
  assert.equal(t.icanon, false);
  assert.equal(t.echo, false);
  pty.slave.write("hi\n");
  assert.equal(rec.echo, "hi\r\n"); // still CRLF, unlike full cfmakeraw
});

test("makeRaw (full cfmakeraw) does clear OPOST: contrast case for programs that ask for it", () => {
  const { pty, rec } = rig();
  pty.slave.setTermios(makeRaw(pty.slave.getTermios()));
  pty.slave.write("hi\n");
  assert.equal(rec.echo, "hi\n");
});

test("uvRaw() is exported and preserves only the output flags", () => {
  const t = uvRaw(defaultTermios());
  assert.equal(t.opost, true);
  assert.equal(t.onlcr, true);
  assert.equal(t.isig, false);
  assert.equal(t.icanon, false);
});

test("setRawMode(false) restores cooked defaults but keeps cc", () => {
  const { pty } = rig();
  const cc = pty.slave.getTermios().cc;
  pty.slave.setRawMode(true);
  pty.slave.setRawMode(false);
  const t = pty.slave.getTermios();
  assert.equal(t.icanon, true);
  assert.equal(t.echo, true);
  assert.deepEqual(t.cc, cc); // control chars survive the round trip
});

// ---- consumer-facing additions ------------------------------------------------

test("pull mode: takeAvailable/onReadable/isEof deliver canonical lines without onData", () => {
  const pty = createPty();
  let readableFired = 0;
  pty.slave.onReadable(() => readableFired++);
  assert.equal(pty.slave.takeAvailable(), null);
  pty.master.write("one\r");
  assert.equal(readableFired, 1);
  const chunk = pty.slave.takeAvailable();
  assert.equal(dec.decode(chunk!), "one\n");
  assert.equal(pty.slave.takeAvailable(), null);
  assert.equal(pty.slave.isEof(), false);
  pty.master.close();
  assert.equal(pty.slave.isEof(), true);
  assert.equal(pty.slave.takeAvailable(), null); // EOF is signalled, not queued
});

test("onData subscriber receives backlog queued before it subscribed", () => {
  const pty = createPty();
  pty.master.write("early\r"); // no slave consumer yet: queued, not lost
  const got: string[] = [];
  pty.slave.onData((d) => got.push(dec.decode(d)));
  assert.deepEqual(got, ["early\n"]);
});

test("setForeground accepts a set: onSignal fires once per member (pipeline)", () => {
  const { pty, rec } = rig();
  const a = { tag: "a" };
  const b = { tag: "b" };
  pty.setForeground([a, b]);
  pty.master.write("\x03");
  assert.deepEqual(rec.sigs, [
    ["SIGINT", a],
    ["SIGINT", b],
  ]);
  pty.master.resize(100, 30);
  assert.deepEqual(rec.sigs.slice(2), [
    ["SIGWINCH", a],
    ["SIGWINCH", b],
  ]);
});

test("onTermiosChange fires on setTermios and setRawMode with a snapshot", () => {
  const pty = createPty();
  const seen: Termios[] = [];
  pty.onTermiosChange((t) => seen.push(t));
  pty.slave.setRawMode(true);
  pty.slave.setRawMode(false);
  assert.equal(seen.length, 2);
  assert.equal(seen[0]!.icanon, false);
  assert.equal(seen[1]!.icanon, true);
  // snapshot is a copy: mutating it must not corrupt ldisc state
  seen[1]!.icanon = false;
  assert.equal(pty.slave.getTermios().icanon, true);
});

test("termios is JSON-serializable (plain object, spawn-spec safe)", () => {
  const { pty } = rig();
  const t = pty.slave.getTermios();
  const round = JSON.parse(JSON.stringify(t)) as Termios;
  assert.deepEqual(round, t);
});

test("passthrough: bytes flow verbatim, no echo, no ISIG, no OPOST", () => {
  const { pty, rec } = rig({ passthrough: true });
  pty.master.write("a\x03\r"); // ^C is data, \r stays \r
  assert.equal(rec.echo, "");
  assert.deepEqual(rec.lines, ["a\x03\r"]);
  assert.deepEqual(rec.sigs, []);
  rec.lines = [];
  pty.slave.write("out\n");
  assert.equal(rec.echo, "out\n"); // no ONLCR
});

test("resizeSignals:false updates winsize + onResize but sends no SIGWINCH", () => {
  const { pty, rec } = rig({ resizeSignals: false });
  const sizes: unknown[] = [];
  pty.slave.onResize((s) => sizes.push(s));
  pty.setForeground("j");
  pty.master.resize(100, 30);
  assert.deepEqual(pty.slave.getWindowSize(), { cols: 100, rows: 30 });
  assert.deepEqual(sizes, [{ cols: 100, rows: 30 }]);
  assert.deepEqual(rec.sigs, []);
});

test("winsize carries optional pixel size", () => {
  const { pty } = rig();
  pty.master.resize(100, 30, { xpixel: 800, ypixel: 480 });
  assert.deepEqual(pty.slave.getWindowSize(), { cols: 100, rows: 30, xpixel: 800, ypixel: 480 });
});

test("master.resize reports whether the size changed (runtime SIGWINCH gate)", () => {
  const { pty } = rig();
  assert.equal(pty.master.resize(100, 30), true);
  assert.equal(pty.master.resize(100, 30), false);
  pty.master.close();
  assert.equal(pty.master.resize(90, 20), false);
});
