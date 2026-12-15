/**
 * createPty(): the shim surface a runtime implements once.
 * A pty pair = LineDiscipline + winsize + foreground-job + signal sink.
 *
 * Pure and dependency-free: no node:/DOM imports, synchronous callbacks,
 * Uint8Array on the wire. Runs in a worker, a main thread, Node, or behind
 * a SharedArrayBuffer ring.
 *
 * Naming follows Unix: master = the terminal side (xterm.js), slave = the
 * process side. See soft/ldisc.ts for the byte-level line discipline.
 */
import { LineDiscipline, defaultTermios, makeRaw, type Signal, type Termios } from "./ldisc.ts";

export { LineDiscipline } from "./ldisc.ts";
export type { Signal, Termios };
export { makeRaw, defaultTermios };

/** Opaque to ptylib: bolo passes its spawn `tag`, vivari a process-table id. */
export type JobId = unknown;

export interface Winsize {
  cols: number;
  rows: number;
  /** Pixel size, optional (kwtty carries them; most consumers only need cols/rows). */
  xpixel?: number;
  ypixel?: number;
}

export interface PtyMaster {
  /** The terminal sends keystrokes/paste here (xterm.onData). */
  write(data: string | Uint8Array): void;
  /** The terminal renders these (term.write). Returns an unsubscribe. */
  onData(cb: (data: Uint8Array) => void): () => void;
  /** Returns true when the size actually changed (runtimes that deliver
   *  SIGWINCH themselves, e.g. vivari, use this to gate their fan-out). */
  resize(cols: number, rows: number, pixel?: { xpixel?: number; ypixel?: number }): boolean;
  close(): void;
}

export interface PtySlave {
  readonly isatty: true;
  /** The process reads here. Canonical: a whole line per chunk. Push mode. */
  onData(cb: (data: Uint8Array) => void): () => void;
  /** Readable-state notification for pull-mode consumers. Fires when input
   *  is queued or EOF arrives. Pair with takeAvailable(). */
  onReadable(cb: () => void): () => void;
  /** Pull mode: oldest queued input chunk (canonical: one line), or null.
   *  Bytes are consumed once, by whichever of onData/takeAvailable gets
   *  there first; pick one mode per slave. */
  takeAvailable(): Uint8Array | null;
  /** True once the master hung up (read() would return 0). */
  isEof(): boolean;
  /** read() == 0. Fires on hangup; if EOF already happened, fires immediately. */
  onEof(cb: () => void): () => void;
  /** The process writes stdout/stderr here (merged, as on a real pty). */
  write(data: string | Uint8Array): void;
  getTermios(): Termios;
  setTermios(t: Termios, how?: "now" | "flush"): void;
  /** node: stream.setRawMode(flag): libuv raw mode, NOT full cfmakeraw —
   *  clears ISIG/ICANON/ECHO but keeps OPOST/ONLCR so "\n" does not
   *  stair-step in node programs. */
  setRawMode(raw: boolean): void;
  getWindowSize(): Winsize;
  onResize(cb: (size: Winsize) => void): () => void;
}

export interface SoftPty {
  readonly master: PtyMaster;
  readonly slave: PtySlave;
  /** tcsetpgrp: who receives ^C/^\/^Z/SIGWINCH/SIGHUP. Accepts one job, a set
   *  of jobs (pipeline stages), or null. onSignal fires once per member. */
  setForeground(job: JobId | readonly JobId[] | null): void;
  getForeground(): JobId | readonly JobId[] | null;
  /**
   * The runtime installs this once. ptylib never kills anything itself;
   * it only says "deliver SIG to this job". With a foreground set, the
   * callback fires once per member. Returns an unsubscribe.
   */
  onSignal(cb: (sig: Signal, job: JobId | null) => void): () => void;
  /** Fires whenever the slave termios changes (setTermios/setRawMode),
   *  including changes made from another thread via a runtime message.
   *  Lets a runtime mirror isRaw/icanon/echo into a guest. */
  onTermiosChange(cb: (termios: Termios) => void): () => void;
}

export interface CreatePtyOptions {
  cols?: number;
  rows?: number;
  termios?: Partial<Termios>;
  /** Migration flag: raw, no echo, ISIG off, OPOST off — bytes pass through
   *  verbatim, reproducing pre-ldisc behavior. For runtimes migrating an
   *  existing guest-side line editor onto the kernel ldisc. */
  passthrough?: boolean;
  /** When false, resize still updates winsize and fires slave.onResize, but
   *  no SIGWINCH goes through onSignal — for runtimes (vivari) that deliver
   *  SIGWINCH themselves as part of their own resize fan-out. Default true. */
  resizeSignals?: boolean;
}

/** libuv UV_TTY_MODE_RAW (what node's setRawMode(true) does): cfmakeraw minus
 *  output processing. DIFFERS from makeRaw, which is full cfmakeraw (OPOST
 *  off) and would stair-step "\n" in node programs. */
export const uvRaw = (t: Termios): Termios => ({ ...makeRaw(t), opost: t.opost, onlcr: t.onlcr });

export function createPty(opts: CreatePtyOptions = {}): SoftPty {
  let size: Winsize = { cols: opts.cols ?? 80, rows: opts.rows ?? 24 };
  let fg: JobId[] = [];
  let closed = false;
  const masterData = new Set<(d: Uint8Array) => void>();
  const slaveData = new Set<(d: Uint8Array) => void>();
  const slaveEof = new Set<() => void>();
  const readableCbs = new Set<() => void>();
  const resizeCbs = new Set<(s: Winsize) => void>();
  const signalCbs = new Set<(s: Signal, j: JobId | null) => void>();
  const termiosCbs = new Set<(t: Termios) => void>();
  const enc = new TextEncoder();

  // Pull-mode input queue. Every slave-bound chunk lands here first; onData
  // subscribers drain it synchronously, takeAvailable() pops one chunk.
  const inbox: Uint8Array[] = [];
  let eofFlag = false;

  const raise = (sig: Signal) => {
    // No foreground job: still report once with null (a session leader
    // receives its own tty signals), matching kernel behavior.
    const jobs: (JobId | null)[] = fg.length ? fg : [null];
    for (const job of jobs) for (const cb of [...signalCbs]) cb(sig, job);
  };

  const notifyReadable = () => {
    for (const cb of [...readableCbs]) cb();
  };

  const drainInbox = () => {
    while (inbox.length && slaveData.size) {
      const chunk = inbox.shift()!;
      for (const cb of [...slaveData]) cb(chunk);
    }
  };

  const ld = new LineDiscipline({
    onMaster: (b) => masterData.forEach((cb) => cb(b)),
    onSlave: (b) => {
      inbox.push(b);
      drainInbox();
      notifyReadable();
    },
    onEof: () => {
      eofFlag = true;
      for (const cb of [...slaveEof]) cb();
      notifyReadable();
    },
    onSignal: raise,
  });
  if (opts.termios) ld.termios = { ...ld.termios, ...opts.termios };
  if (opts.passthrough) ld.termios = makeRaw(ld.termios);

  const sub = <T>(set: Set<T>, cb: T) => {
    set.add(cb);
    return () => void set.delete(cb);
  };

  const applyTermios = (t: Termios, how?: "now" | "flush") => {
    ld.setTermios(t, how);
    const snap = structuredClone(ld.termios);
    for (const cb of [...termiosCbs]) cb(snap);
  };

  const doResize = (cols: number, rows: number, pixel?: { xpixel?: number; ypixel?: number }): boolean => {
    if (closed || (cols === size.cols && rows === size.rows)) return false;
    size = { cols, rows, ...(pixel ?? {}) };
    const snap = { ...size };
    resizeCbs.forEach((cb) => cb(snap));
    if (opts.resizeSignals !== false) raise("SIGWINCH");
    return true;
  };

  const master: PtyMaster = {
    write: (d) => !closed && ld.input(d),
    onData: (cb) => sub(masterData, cb),
    resize: doResize,
    close() {
      if (closed) return;
      closed = true;
      raise("SIGHUP");
      ld.hangup();
    },
  };

  const slave: PtySlave = {
    isatty: true,
    onData: (cb) => {
      const unsub = sub(slaveData, cb);
      drainInbox(); // deliver anything queued before the subscriber arrived
      return unsub;
    },
    onReadable: (cb) => sub(readableCbs, cb),
    takeAvailable: () => (inbox.length ? inbox.shift()! : null),
    isEof: () => eofFlag,
    onEof: (cb) => {
      const unsub = sub(slaveEof, cb);
      if (eofFlag) cb();
      return unsub;
    },
    write: (d) => !closed && ld.output(typeof d === "string" ? enc.encode(d) : d),
    getTermios: () => structuredClone(ld.termios),
    setTermios: (t, how) => applyTermios(structuredClone(t), how),
    setRawMode: (raw) =>
      applyTermios(raw ? uvRaw(ld.termios) : { ...defaultTermios(), cc: ld.termios.cc }),
    getWindowSize: () => ({ ...size }),
    onResize: (cb) => sub(resizeCbs, cb),
  };

  const toSet = (j: JobId | readonly JobId[] | null): JobId[] =>
    j == null ? [] : Array.isArray(j) ? [...j] : [j];

  return {
    master,
    slave,
    setForeground: (j) => void (fg = toSet(j)),
    getForeground: () => (fg.length === 0 ? null : fg.length === 1 ? fg[0]! : [...fg]),
    onSignal: (cb) => sub(signalCbs, cb),
    onTermiosChange: (cb) => sub(termiosCbs, cb),
  };
}
