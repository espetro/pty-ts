/**
 * Host-side adapter: implements PtyBackend by speaking the framed protocol
 * to a ptylib sidecar child process over its stdin/stdout. Runs in plain
 * Node or inside a compiled server — only needs child_process and binary
 * frame handling, no native addons.
 */
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { FrameDecoder, FrameType, encodeFrame, encodeJson } from "../protocol/frames.ts";
import type { PtyBackend, PtyProcess, PtyExitEvent, PtySpawnInput } from "./types.ts";
import { defaultSidecarBinaryPath } from "./sidecar-binary-path.ts";

const SIGS: Record<string, number> = {
  SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGTERM: 15, SIGWINCH: 28,
};

function u32frame2(a: number, b: number): Uint8Array {
  const out = new Uint8Array(8);
  const view = new DataView(out.buffer);
  view.setUint32(0, a, true);
  view.setUint32(4, b, true);
  return out;
}

interface PendingSpawn {
  resolve: (proc: PtyProcess) => void;
  reject: (error: Error) => void;
  input: PtySpawnInput;
  dataCallbacks: Array<(data: string) => void>;
  exitCallbacks: Array<(event: PtyExitEvent) => void>;
  exitEvent: PtyExitEvent | null;
}

export interface SidecarBackendOptions {
  /** Defaults to the prebuilt sidecar for the host platform shipped in the npm package. */
  binaryPath?: string;
}

export class SidecarPtyBackend implements PtyBackend {
  readonly name = "sidecar";
  private child: ChildProcess;
  private decoder = new FrameDecoder();
  private nextId = 1;
  private live = new Map<number, PendingSpawn>();
  private textDecoder = new TextDecoder();
  private encoder = new TextEncoder();

  constructor(options: SidecarBackendOptions = {}) {
    this.child = spawn(options.binaryPath ?? defaultSidecarBinaryPath(), [], { stdio: ["pipe", "pipe", "inherit"] });
    this.child.stdout!.on("data", (chunk: Buffer) => this.onChunk(chunk));
    // Parent death is the sidecar's shutdown signal; if it dies first every
    // pending and live session is reported exited so nothing hangs forever.
    this.child.on("exit", (code) => {
      for (const session of this.live.values()) {
        this.finishSession(session, { exitCode: code ?? 1, signal: null });
      }
      this.live.clear();
    });
  }

  spawn(input: PtySpawnInput): Promise<PtyProcess> {
    const id = this.nextId++;
    return new Promise<PtyProcess>((resolve, reject) => {
      const pending: PendingSpawn = {
        resolve, reject, input,
        dataCallbacks: [], exitCallbacks: [], exitEvent: null,
      };
      this.live.set(id, pending);
      const env: Record<string, string> = {};
      for (const key of Object.keys(input.env)) {
        const value = input.env[key];
        if (value !== undefined) env[key] = value;
      }
      const spec = {
        id,
        shell: input.shell,
        args: input.args ?? [],
        cwd: input.cwd,
        cols: input.cols,
        rows: input.rows,
        env,
      };
      this.send(encodeJson(FrameType.Spawn, spec));
    });
  }

  async dispose(): Promise<void> {
    this.child.kill();
  }

  private send(frameBytes: Uint8Array): void {
    this.child.stdin!.write(frameBytes);
  }

  private onChunk(chunk: Uint8Array): void {
    const frames = this.decoder.feed(chunk);
    for (const frame of frames) {
      if (frame.type === FrameType.Spawned) {
        const msg = JSON.parse(this.textDecoder.decode(frame.payload)) as { id: number; pid: number };
        const pending = this.live.get(msg.id);
        if (pending) {
          pending.resolve(this.buildProcess(msg.id, msg.pid, pending));
        }
      } else if (frame.type === FrameType.SpawnError) {
        const msg = JSON.parse(this.textDecoder.decode(frame.payload)) as { id: number; message: string };
        const pending = this.live.get(msg.id);
        if (pending) {
          this.live.delete(msg.id);
          pending.reject(new Error(msg.message));
        }
      } else if (frame.type === FrameType.Data) {
        const view = new DataView(frame.payload.buffer, frame.payload.byteOffset);
        const id = view.getUint32(0, true);
        const pending = this.live.get(id);
        if (pending) {
          const text = this.textDecoder.decode(frame.payload.slice(4));
          for (const cb of pending.dataCallbacks) cb(text);
        }
      } else if (frame.type === FrameType.Exit) {
        const view = new DataView(frame.payload.buffer, frame.payload.byteOffset);
        const id = view.getUint32(0, true);
        const pending = this.live.get(id);
        if (pending) {
          this.live.delete(id);
          this.finishSession(pending, {
            exitCode: view.getInt32(4, true),
            signal: view.getInt32(8, true) || null,
          });
        }
      }
    }
  }

  private finishSession(pending: PendingSpawn, event: PtyExitEvent): void {
    pending.exitEvent = event;
    for (const cb of pending.exitCallbacks) cb(event);
  }

  private buildProcess(id: number, pid: number, pending: PendingSpawn): PtyProcess {
    return {
      pid,
      write: (data: string | Uint8Array) => {
        const bytes = typeof data === "string" ? this.encoder.encode(data) : data;
        const payload = new Uint8Array(4 + bytes.length);
        new DataView(payload.buffer).setUint32(0, id, true);
        payload.set(bytes, 4);
        this.send(encodeFrame(FrameType.Write, payload));
      },
      resize: (cols: number, rows: number) => {
        const payload = new Uint8Array(12);
        const view = new DataView(payload.buffer);
        view.setUint32(0, id, true);
        view.setUint32(4, cols, true);
        view.setUint32(8, rows, true);
        this.send(encodeFrame(FrameType.Resize, payload));
      },
      kill: (signal?: string) => {
        const sig = SIGS[signal ?? "SIGTERM"] ?? 15;
        this.send(encodeFrame(FrameType.Kill, u32frame2(id, sig)));
      },
      onData: (callback: (data: string) => void) => {
        pending.dataCallbacks.push(callback);
        return () => {
          const index = pending.dataCallbacks.indexOf(callback);
          if (index >= 0) pending.dataCallbacks.splice(index, 1);
        };
      },
      onExit: (callback: (event: PtyExitEvent) => void) => {
        if (pending.exitEvent) {
          callback(pending.exitEvent);
          return () => {};
        }
        pending.exitCallbacks.push(callback);
        return () => {
          const index = pending.exitCallbacks.indexOf(callback);
          if (index >= 0) pending.exitCallbacks.splice(index, 1);
        };
      },
    };
  }
}
