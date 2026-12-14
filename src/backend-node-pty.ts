/** node-pty backend: today's behavior, one backend among equals. */
import type { PtyBackend, PtyProcess, PtySpawnInput } from "./types.ts";

export class NodePtyBackend implements PtyBackend {
  readonly name = "node-pty";
  private pty: typeof import("node-pty");

  constructor(ptyModule: typeof import("node-pty")) {
    this.pty = ptyModule;
  }

  spawn(input: PtySpawnInput): Promise<PtyProcess> {
    const proc = this.pty.spawn(input.shell, input.args ?? [], {
      name: "xterm-256color",
      cols: input.cols,
      rows: input.rows,
      cwd: input.cwd,
      env: input.env as Record<string, string>,
    });
    return Promise.resolve({
      pid: proc.pid,
      write: (data) => proc.write(typeof data === "string" ? data : Buffer.from(data).toString("utf8")),
      resize: (cols, rows) => proc.resize(cols, rows),
      kill: (signal) => proc.kill(signal),
      onData: (callback) => {
        const disp = proc.onData(callback);
        return () => disp.dispose();
      },
      onExit: (callback) => {
        const disp = proc.onExit((event) => callback({ exitCode: event.exitCode, signal: event.signal ?? null }));
        return () => disp.dispose();
      },
    });
  }
}
