/**
 * Framed protocol between the host process and the pty sidecar.
 * Transport-agnostic: anything full-duplex and ordered (stdio pair, socketpair).
 *
 * Frame layout: u32le length (of type+payload) | u8 type | payload.
 * Control payloads (spawn, errors) are JSON; data payloads are raw bytes
 * so the hot path never pays serialization.
 */

export const FrameType = {
  // host -> sidecar
  Spawn: 1,
  Write: 2,
  Resize: 3,
  Kill: 4,
  ClosePty: 5,
  // sidecar -> host
  Spawned: 65,
  SpawnError: 66,
  Data: 67,
  Exit: 68,
  PtyError: 69,
} as const;
export type FrameType = (typeof FrameType)[keyof typeof FrameType];

export interface SpawnSpec {
  id: number;
  shell: string;
  args: string[];
  cwd: string;
  cols: number;
  rows: number;
  env: Record<string, string>;
}

const HEADER = 5;

export function encodeFrame(type: FrameType, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(HEADER + payload.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, payload.length + 1, true);
  out[4] = type;
  out.set(payload, HEADER);
  return out;
}

export function encodeJson(type: FrameType, value: unknown): Uint8Array {
  return encodeFrame(type, new TextEncoder().encode(JSON.stringify(value)));
}

/** Incremental decoder: feed bytes as they arrive, get back complete frames. */
export class FrameDecoder {
  private pending = new Uint8Array(0);

  feed(chunk: Uint8Array): Array<{ type: FrameType; payload: Uint8Array }> {
    const merged = new Uint8Array(this.pending.length + chunk.length);
    merged.set(this.pending);
    merged.set(chunk, this.pending.length);
    const frames: Array<{ type: FrameType; payload: Uint8Array }> = [];
    let offset = 0;
    for (;;) {
      if (merged.length - offset < HEADER) break;
      const view = new DataView(merged.buffer, offset);
      const length = view.getUint32(0, true);
      if (merged.length - offset < HEADER + length - 1) break;
      frames.push({
        type: merged[offset + 4] as FrameType,
        payload: merged.slice(offset + HEADER, offset + HEADER + length - 1),
      });
      offset += HEADER + length - 1;
    }
    this.pending = merged.slice(offset);
    return frames;
  }
}
