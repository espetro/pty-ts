/// <reference path="./ffi-decls.d.ts" />
/**
 * ptylib sidecar server: owns pseudo-terminals on behalf of a host process.
 * Speaks the framed protocol on stdin/stdout; the host is our parent, so its
 * exit closes our stdin and we exit, taking the ptys with us.
 *
 * scriptc-compilable by design: no optional chaining on hot paths, indexed
 * loops, concrete types, all syscalls through the zig shim FFI.
 */
import * as fs from "node:fs";
import { FrameDecoder, FrameType, encodeFrame, encodeJson } from "../../protocol/frames.ts";


interface Session {
  id: number;
  master: number;
  pid: number;
  exited: boolean;
  writeQueue: Array<Uint8Array>;
}

interface SpawnSpec {
  id: number;
  shell: string;
  args: string[];
  cwd: string;
  cols: number;
  rows: number;
  env: Record<string, string>;
}

const sessions = new Map<number, Session>();
const decoder = new FrameDecoder();
const encoder = new TextEncoder();

const READ_CAP = 65536;
const readBuf = new Uint8Array(READ_CAP);
const childPidOut = new Uint8Array(4);
const reapStatusOut = new Uint8Array(4);

function i32Of(bytes: Uint8Array): number {
  return new DataView(bytes.buffer, bytes.byteOffset).getInt32(0, true);
}

function writeFrame(frame: Uint8Array): void {
  fs.writeSync(1, frame);
}

function spawnPty(spec: SpawnSpec): void {
  // Blob: argv strings NUL-separated, empty terminator, env entries, empty terminator.
  const parts: Array<string> = [];
  parts.push(spec.cwd);
  parts.push(spec.shell);
  for (let i = 0; i < spec.args.length; i++) parts.push(spec.args[i]!);
  parts.push("");
  const envKeys = Object.keys(spec.env);
  for (let i = 0; i < envKeys.length; i++) {
    const key = envKeys[i]!;
    parts.push(key + "=" + spec.env[key]!);
  }
  parts.push("");
  const blob = encoder.encode(parts.join("\0"));
  // The spec's cwd applies in the child; forkpty cannot chdir, so the shell
  // is told through its own means: cwd is exported for shells that honor it
  // and passed as a leading `cd` for the rest. v1: env PWD plus shell args.
  const master = ptySpawn(spec.cols, spec.rows, blob, childPidOut);
  if (master < 0) {
    writeFrame(encodeJson(FrameType.SpawnError, { id: spec.id, message: "ptySpawn failed: " + master }));
    return;
  }
  const pid = i32Of(childPidOut);
  sessions.set(spec.id, { id: spec.id, master, pid, exited: false, writeQueue: [] });
  writeFrame(encodeJson(FrameType.Spawned, { id: spec.id, pid }));
}

function destroySession(session: Session): void {
  if (sessions.delete(session.id)) {
    try {
      fs.closeSync(session.master);
    } catch {}
  }
}

function handleControl(frame: { type: FrameType; payload: Uint8Array }): void {
  if (frame.type === FrameType.Spawn) {
    const spec = JSON.parse(new TextDecoder().decode(frame.payload)) as SpawnSpec;
    spawnPty(spec);
    return;
  }
  const view = new DataView(frame.payload.buffer, frame.payload.byteOffset);
  if (frame.type === FrameType.Write) {
    const id = view.getUint32(0, true);
    const session = sessions.get(id);
    if (session !== undefined && !session.exited) {
      session.writeQueue.push(frame.payload.slice(4));
    }
    return;
  }
  if (frame.type === FrameType.Resize) {
    const id = view.getUint32(0, true);
    const session = sessions.get(id);
    if (session !== undefined) {
      ptyResize(session.master, view.getUint32(4, true), view.getUint32(8, true));
    }
    return;
  }
  if (frame.type === FrameType.Kill) {
    const id = view.getUint32(0, true);
    const sig = view.getUint32(4, true);
    const session = sessions.get(id);
    if (session !== undefined) {
      ptyKillGroup(session.pid, sig);
      ptyKill(session.pid, sig);
    }
    return;
  }
  if (frame.type === FrameType.ClosePty) {
    const id = view.getUint32(0, true);
    const session = sessions.get(id);
    if (session !== undefined) destroySession(session);
  }
}

function flushWrites(session: Session): void {
  while (session.writeQueue.length > 0) {
    const chunk = session.writeQueue[0]!;
    try {
      const written = fs.writeSync(session.master, chunk);
      if (written >= chunk.length) {
        session.writeQueue.shift();
      } else {
        session.writeQueue[0] = chunk.slice(written);
        return;
      }
    } catch {
      return; // EAGAIN: retry next tick
    }
  }
}

function pumpReads(session: Session): void {
  for (;;) {
    let n = 0;
    try {
      n = fs.readSync(session.master, readBuf, 0, READ_CAP, null);
    } catch {
      return; // EAGAIN
    }
    if (n <= 0) return;
    const payload = new Uint8Array(4 + n);
    new DataView(payload.buffer).setUint32(0, session.id, true);
    payload.set(readBuf.slice(0, n), 4);
    writeFrame(encodeFrame(FrameType.Data, payload));
  }
}

function reap(): void {
  for (;;) {
    const pid = ptyReapNohang(reapStatusOut);
    if (pid <= 0) return;
    const status = i32Of(reapStatusOut);
    for (const session of sessions.values()) {
      if (session.pid === pid && !session.exited) {
        session.exited = true;
        pumpReads(session); // drain whatever the child left in the pty
        const exitCode = ptyExitCode(status);
        const signal = ptyExitSignal(status);
        const payload = new Uint8Array(12);
        const view = new DataView(payload.buffer);
        view.setUint32(0, session.id, true);
        view.setInt32(4, exitCode < 0 ? 0 : exitCode, true);
        view.setInt32(8, signal, true);
        writeFrame(encodeFrame(FrameType.Exit, payload));
        destroySession(session);
        break;
      }
    }
  }
}

function tick(): void {
  reap();
  for (const session of sessions.values()) {
    if (!session.exited) {
      flushWrites(session);
      pumpReads(session);
    }
  }
}

process.stdin.on("data", (chunk: Uint8Array) => {
  const frames = decoder.feed(chunk);
  for (let i = 0; i < frames.length; i++) {
    try {
      handleControl(frames[i]!);
    } catch (error) {
      writeFrame(encodeJson(FrameType.PtyError, { message: String(error) }));
    }
  }
});

// Parent death closes our stdin; the process ends and the pty masters close
// with it, which SIGHUPs the shells. Nothing to clean up explicitly.
process.stdin.on("end", () => process.exit(0));

setInterval(tick, 4);
