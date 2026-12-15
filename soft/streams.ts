/**
 * Web Streams adapters over a SoftPty. Dependency-free (uses the global
 * ReadableStream/WritableStream, available in browsers, workers, Node >= 18,
 * and Deno/Bun). For node:stream adapters see ./node-streams.ts.
 *
 * Directions:
 *   master.input   <- terminal keystrokes/paste  (WritableStream -> master.write)
 *   master.output  -> terminal rendering          (ReadableStream <- master.onData)
 *   slave.input    -> bytes the process reads     (ReadableStream <- slave.onData/onEof)
 *   slave.output   <- process stdout/stderr       (WritableStream -> slave.write)
 */
import type { SoftPty } from "./pty.ts";

export interface TerminalStreams {
  /** Keystrokes/paste toward the pty (Writable -> master.write). */
  input: WritableStream<Uint8Array>;
  /** Rendered output from the pty (Readable <- master.onData). */
  output: ReadableStream<Uint8Array>;
}

export interface ProcessStreams {
  /** Bytes the process reads (Readable <- slave.onData, closes on EOF). */
  input: ReadableStream<Uint8Array>;
  /** Process stdout/stderr (Writable -> slave.write). */
  output: WritableStream<Uint8Array>;
}

export interface SoftStreamPairs {
  master: TerminalStreams;
  slave: ProcessStreams;
}

const writable = (write: (chunk: Uint8Array) => void): WritableStream<Uint8Array> =>
  new WritableStream<Uint8Array>({ write: (chunk) => write(chunk) });

/** ReadableStream fed by a push callback; cancel() unsubscribes. */
const readable = (
  subscribe: (push: (chunk: Uint8Array) => void) => () => void,
): ReadableStream<Uint8Array> => {
  let unsub: (() => void) | undefined;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      unsub = subscribe((chunk) => controller.enqueue(chunk));
    },
    cancel() {
      unsub?.();
    },
  });
};

export function toWebStreams(pty: SoftPty): SoftStreamPairs {
  return {
    master: {
      input: writable((chunk) => pty.master.write(chunk)),
      output: readable((push) => pty.master.onData(push)),
    },
    slave: {
      // Process-side stdin: canonical lines (or raw bytes); EOF closes the stream.
      input: (() => {
        let unsub: (() => void) | undefined;
        return new ReadableStream<Uint8Array>({
          start(controller) {
            const unData = pty.slave.onData((chunk) => controller.enqueue(chunk));
            const unEof = pty.slave.onEof(() => {
              unData();
              unEof();
              controller.close();
            });
            unsub = () => {
              unData();
              unEof();
            };
          },
          cancel() {
            unsub?.();
          },
        });
      })(),
      output: writable((chunk) => pty.slave.write(chunk)),
    },
  };
}
