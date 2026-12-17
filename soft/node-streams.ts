/**
 * node:stream adapters over a SoftPty — the Node-side counterpart of
 * ./streams.ts (web streams). Import via "@espetro/pty-ts/soft/node-streams"; this
 * file pulls in node:stream so it is not for browser bundles.
 *
 *   masterInput   <- terminal keystrokes/paste   (Writable -> master.write)
 *   masterOutput  -> terminal rendering           (Readable <- master.onData)
 *   slaveInput    -> bytes the process reads      (Readable <- slave.onData/onEof)
 *   slaveOutput   <- process stdout/stderr        (Writable -> slave.write)
 */
import { Readable, Writable } from "node:stream";
import type { SoftPty } from "./pty.ts";

export interface NodeStreamPairs {
  masterInput: Writable;
  masterOutput: Readable;
  slaveInput: Readable;
  slaveOutput: Writable;
}

export function toNodeStreams(pty: SoftPty): NodeStreamPairs {
  const sink = (write: (chunk: Uint8Array) => void) =>
    new Writable({
      write(chunk: Uint8Array, _enc, cb) {
        write(chunk);
        cb();
      },
    });

  const pushStream = (
    subscribe: (push: (chunk: Uint8Array) => void, end: () => void) => () => void,
  ): Readable => {
    let unsub: (() => void) | undefined;
    const stream = new Readable({
      read() {},
      destroy(_err, cb) {
        unsub?.();
        cb(_err);
      },
    });
    unsub = subscribe(
      (chunk) => stream.push(chunk),
      () => stream.push(null),
    );
    return stream;
  };

  return {
    masterInput: sink((chunk) => pty.master.write(chunk)),
    masterOutput: pushStream((push) => pty.master.onData(push)),
    slaveInput: pushStream((push, end) => {
      const unData = pty.slave.onData(push);
      const unEof = pty.slave.onEof(end);
      return () => {
        unData();
        unEof();
      };
    }),
    slaveOutput: sink((chunk) => pty.slave.write(chunk)),
  };
}
