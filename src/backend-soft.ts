/**
 * Soft PTY backend: implements PtyBackend over a runtime-supplied
 * SoftRuntime. A runtime (browser process worker, WASM kernel host, ...)
 * implements SoftRuntime once; the pty pair, line discipline, termios,
 * winsize, signal escalation and PtyProcess surface are all shared code in
 * ../soft/. The runtime owns the slave<->process transport and decides what
 * "deliver SIG" means; pty-ts only says which job should get it.
 *
 * Dependency-free like the rest of soft/: no node:/DOM imports.
 */
import { createPty, type Signal, type SoftPty } from "../soft/pty.ts";
import type { PtyBackend, PtyProcess, PtyExitEvent, PtySpawnInput } from "./types.ts";

/** What a runtime must provide per spawned job. */
export interface RuntimeJob {
  /** Merged stdout+stderr of the job, as the job wrote it (pre-OPOST). */
  output: ReadableStream<string>;
  exit: Promise<number>;
  /** Hard kill (SIGKILL-equivalent). */
  kill(): void;
}

export interface SoftRuntime {
  /** Start a job whose stdio is bound to `pty.slave`. The runtime owns the
   *  slave<->process transport: stdin delivery, raw-mode/winsize reporting,
   *  and signal delivery via pty.onSignal. */
  spawnOnPty(input: PtySpawnInput, pty: SoftPty): Promise<RuntimeJob>;
}

export interface SoftBackendOptions {
  /** Grace period before a caught SIGINT/SIGQUIT/SIGHUP escalates to the
   *  runtime's hard kill(), for jobs that never answer cooperatively
   *  (e.g. a synchronous loop that cannot poll). Default 1500 ms. */
  sigintGraceMs?: number;
}

const SIGNUM: Record<string, number> = {
  SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGTERM: 15, SIGTSTP: 20,
};
let pidCounter = 1000;

export function createSoftBackend(rt: SoftRuntime, opts: SoftBackendOptions = {}): PtyBackend {
  const grace = opts.sigintGraceMs ?? 1500;
  return {
    name: "soft",
    async spawn(input) {
      const pty = createPty({ cols: input.cols, rows: input.rows });
      const pid = ++pidCounter;
      const dec = new TextDecoder();
      const dataCbs = new Set<(d: string) => void>();
      const exitCbs = new Set<(e: PtyExitEvent) => void>();
      let exitEvent: PtyExitEvent | null = null;
      // The master is what pty-ts consumers see: echo + program output.
      pty.master.onData((b) => {
        const s = dec.decode(b, { stream: true });
        dataCbs.forEach((cb) => cb(s));
      });
      const job = await rt.spawnOnPty(input, pty);
      pty.setForeground(job);
      let exited = false;
      let escalated = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      // pty-ts never kills by itself; the backend turns ldisc signals into
      // delivery (cooperative, via the runtime) + SIGKILL escalation for
      // wedged jobs.
      pty.onSignal((sig: Signal, j) => {
        if (j !== job || exited) return;
        if (sig === "SIGINT" || sig === "SIGQUIT" || sig === "SIGHUP") {
          killTimer ??= setTimeout(() => {
            if (!exited) {
              escalated = true;
              job.kill();
            }
          }, grace);
        }
      });
      void job.exit.then((code) => {
        exited = true;
        clearTimeout(killTimer);
        if (escalated) code = 137; // runtimes report kill() as 1; report SIGKILL like a real pty would
        const sig = code > 128 && code < 160 ? code - 128 : null;
        pty.setForeground(null);
        exitEvent = { exitCode: code, signal: sig };
        exitCbs.forEach((cb) => cb(exitEvent!));
      });
      // runtime output -> slave (ONLCR etc. happen in the ldisc)
      void (async () => {
        const r = job.output.getReader();
        for (;;) {
          const { done, value } = await r.read();
          if (done) break;
          pty.slave.write(value);
        }
      })();
      return {
        pid,
        write: (d) => pty.master.write(d),
        resize: (c, r) => pty.master.resize(c, r),
        kill(signal = "SIGTERM") {
          if (signal === "SIGKILL") escalated = true;
          const n = SIGNUM[signal] ?? 15;
          // Interactive signals go through the ldisc as the real control
          // char so echo/flush/ISIG semantics match a kernel tty.
          if (n === 2) return void pty.master.write("\x03");
          if (n === 3) return void pty.master.write("\x1c");
          if (n === 1) return void pty.master.write("\x04");
          job.kill();
        },
        onData(cb) {
          dataCbs.add(cb);
          return () => void dataCbs.delete(cb);
        },
        onExit(cb) {
          if (exitEvent) {
            cb(exitEvent);
            return () => {};
          }
          exitCbs.add(cb);
          return () => void exitCbs.delete(cb);
        },
      };
    },
  };
}
