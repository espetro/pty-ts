/**
 * Userspace tty line discipline (N_TTY subset). Pure TS, zero imports, no
 * node:/DOM APIs, so it runs in a worker, a main thread, or Node.
 *
 * Naming follows Unix, not the spike brief:
 *   master = the terminal side (xterm.js): input() = what the user types,
 *            onMaster = what the terminal displays (echo + process output).
 *   slave  = the process side: onSlave = bytes the process reads,
 *            output() = what the process writes.
 *
 * Everything here is synchronous and byte based, so it can sit behind a
 * SharedArrayBuffer ring (sync read(2) via Atomics.wait) as easily as behind
 * a stream.
 */

export type Signal = "SIGINT" | "SIGQUIT" | "SIGTSTP" | "SIGWINCH" | "SIGHUP";

export interface Termios {
  // c_lflag
  icanon: boolean;
  echo: boolean;
  echoe: boolean; // visual erase "\b \b"
  echok: boolean; // newline after kill (we do visual kill when echoe)
  echoctl: boolean; // echo control chars as ^X
  echonl: boolean; // echo \n even when echo is off (canonical only)
  isig: boolean;
  iexten: boolean; // VLNEXT, VWERASE, VREPRINT honoured only with this
  noflsh: boolean;
  // c_iflag
  icrnl: boolean;
  inlcr: boolean;
  igncr: boolean;
  ixon: boolean;
  // c_oflag
  opost: boolean;
  onlcr: boolean;
  // c_cc
  cc: {
    intr: number;
    quit: number;
    susp: number;
    eof: number;
    eol: number; // 0 = unset
    erase: number;
    kill: number;
    werase: number;
    rprnt: number;
    lnext: number;
    start: number;
    stop: number;
  };
  vmin: number; // only VMIN>=1 semantics (deliver ASAP); see report
  vtime: number;
}

export const defaultTermios = (): Termios => ({
  icanon: true,
  echo: true,
  echoe: true,
  echok: true,
  echoctl: true,
  echonl: false,
  isig: true,
  iexten: true,
  noflsh: false,
  icrnl: true,
  inlcr: false,
  igncr: false,
  ixon: true,
  opost: true,
  onlcr: true,
  cc: {
    intr: 0x03,
    quit: 0x1c,
    susp: 0x1a,
    eof: 0x04,
    eol: 0,
    erase: 0x7f,
    kill: 0x15,
    werase: 0x17,
    rprnt: 0x12,
    lnext: 0x16,
    start: 0x11,
    stop: 0x13,
  },
  vmin: 1,
  vtime: 0,
});

/** What `cfmakeraw()` does: what vim/top/ink/readline-in-raw-mode ask for. */
export const makeRaw = (t: Termios): Termios => ({
  ...t,
  icanon: false,
  echo: false,
  echoe: false,
  echok: false,
  echonl: false,
  isig: false,
  iexten: false,
  icrnl: false,
  inlcr: false,
  igncr: false,
  ixon: false,
  opost: false,
  onlcr: false,
});

export interface LdiscSinks {
  /** Bytes for the terminal (echo and process output, after OPOST). */
  onMaster(bytes: Uint8Array): void;
  /** Bytes the process can read. Canonical mode: one completed line per call. */
  onSlave(bytes: Uint8Array): void;
  /** read() returning 0: ^D on an empty line, or hangup. */
  onEof(): void;
  /** Signal char typed (^C/^\/^Z) with ISIG on. Delivery is the runtime's job. */
  onSignal(sig: Signal): void;
}

/** One logical character of the line being edited (a code point's bytes). */
interface Cell {
  bytes: number[];
  /** Columns the echo occupied, so erase can undo exactly that: 1, or 2 for ^X. */
  width: number;
  isSpace: boolean;
}

const NL = 0x0a;
const CR = 0x0d;
const enc = new TextEncoder();

export class LineDiscipline {
  termios: Termios = defaultTermios();
  private line: Cell[] = [];
  private utf8: number[] = []; // partial multibyte sequence
  private utf8Need = 0;
  private literalNext = false;
  private stopped = false; // IXON output stop
  private held: Uint8Array[] = []; // master output held while stopped

  private sinks: LdiscSinks;
  constructor(sinks: LdiscSinks) {
    this.sinks = sinks;
  }

  // ---- master -> slave (user typing) -----------------------------------

  input(data: Uint8Array | string): void {
    const bytes = typeof data === "string" ? enc.encode(data) : data;
    const raw: number[] = []; // raw-mode bytes batched into one onSlave call
    for (let i = 0; i < bytes.length; i++) this.inByte(bytes[i]!, raw);
    if (raw.length) this.sinks.onSlave(Uint8Array.from(raw));
  }

  private inByte(b0: number, raw: number[]): void {
    const t = this.termios;
    let b = b0;

    // IXON: start/stop are consumed, never delivered.
    if (t.ixon && this.stopCtl(b)) return;

    // Input translation (ICRNL/INLCR/IGNCR), skipped for a ^V-quoted byte.
    if (!this.literalNext) {
      if (b === CR) {
        if (t.igncr) return;
        if (t.icrnl) b = NL;
      } else if (b === NL && t.inlcr) b = CR;
    }

    // ISIG: signal chars work in both modes and flush queued input.
    if (t.isig && !this.literalNext) {
      const sig =
        b === t.cc.intr ? "SIGINT" : b === t.cc.quit ? "SIGQUIT" : b === t.cc.susp ? "SIGTSTP" : null;
      if (sig) {
        if (!t.noflsh) {
          this.line = [];
          this.utf8 = [];
          this.utf8Need = 0;
        }
        if (t.echo && t.echoctl) this.echoBytes(caret(b));
        this.sinks.onSignal(sig);
        return;
      }
    }

    if (!t.icanon) {
      // Raw / cbreak: deliver now. Echo is still honoured (cbreak -echo is common).
      if (t.echo) this.echoChar(b);
      raw.push(b);
      return;
    }

    // ---- canonical mode ----
    if (this.literalNext) {
      this.literalNext = false;
      this.addByte(b, true);
      return;
    }
    if (t.iexten && b === t.cc.lnext) {
      this.literalNext = true;
      if (t.echo && t.echoctl) this.echoBytes(Uint8Array.from([0x5e, 0x08])); // "^\b" placeholder
      return;
    }
    if (b === t.cc.erase) return this.eraseOne();
    if (b === t.cc.kill) return this.killLine();
    if (t.iexten && b === t.cc.werase) return this.wordErase();
    if (t.iexten && b === t.cc.rprnt) return this.reprint();
    if (b === t.cc.eof) {
      if (this.line.length === 0) this.sinks.onEof();
      else this.commit(false);
      return;
    }
    if (b === NL || (t.cc.eol !== 0 && b === t.cc.eol)) {
      if (t.echo || t.echonl) this.echoBytes(Uint8Array.of(NL)); // OPOST turns it into \r\n
      this.line.push({ bytes: [b === NL ? NL : b], width: 0, isSpace: true });
      this.commit(true);
      return;
    }
    this.addByte(b, false);
  }

  /** XON/XOFF. Returns true if the byte was a flow-control char. */
  private stopCtl(b: number): boolean {
    const { start, stop } = this.termios.cc;
    if (b === stop) {
      this.stopped = true;
      return true;
    }
    if (b === start) {
      this.stopped = false;
      const q = this.held;
      this.held = [];
      for (const c of q) this.sinks.onMaster(c);
      return true;
    }
    return false;
  }

  /** Assemble UTF-8 so erase removes a code point, not a byte. */
  private addByte(b: number, literal: boolean): void {
    if (this.utf8Need > 0 && (b & 0xc0) === 0x80) {
      this.utf8.push(b);
      if (--this.utf8Need === 0) this.pushCell(this.utf8, 1);
      return;
    }
    this.utf8 = [];
    this.utf8Need = 0;
    if (b >= 0xc0) {
      this.utf8 = [b];
      this.utf8Need = b >= 0xf0 ? 3 : b >= 0xe0 ? 2 : 1;
      return;
    }
    const ctl = b < 0x20 || b === 0x7f;
    // \t is echoed raw; other controls as ^X when ECHOCTL.
    const caretEcho = ctl && b !== 0x09 && this.termios.echoctl;
    this.pushCell([b], caretEcho ? 2 : 1, literal);
  }

  private pushCell(bytes: number[], width: number, _literal = false): void {
    const cell: Cell = { bytes: [...bytes], width, isSpace: bytes.length === 1 && (bytes[0] === 0x20 || bytes[0] === 0x09) };
    this.line.push(cell);
    if (this.termios.echo) {
      if (width === 2) this.echoBytes(caret(bytes[0]!));
      else this.echoBytes(Uint8Array.from(bytes));
    }
    this.utf8 = [];
    this.utf8Need = 0;
  }

  private commit(withNewline: boolean): void {
    const out: number[] = [];
    for (const c of this.line) out.push(...c.bytes);
    this.line = [];
    if (!withNewline && out.length === 0) return;
    this.sinks.onSlave(Uint8Array.from(out));
  }

  private eraseCells(n: number): void {
    const t = this.termios;
    for (let i = 0; i < n && this.line.length; i++) {
      const c = this.line.pop()!;
      if (t.echo && t.echoe) this.echoBytes(erasure(c.width));
    }
  }

  private eraseOne(): void {
    this.eraseCells(1);
  }

  private killLine(): void {
    const t = this.termios;
    const n = this.line.length;
    if (t.echo && !t.echoe && t.echok) {
      this.line = [];
      this.echoBytes(Uint8Array.of(NL));
      return;
    }
    this.eraseCells(n);
  }

  /** VWERASE: skip trailing whitespace, then erase back to previous whitespace. */
  private wordErase(): void {
    while (this.line.length && this.line[this.line.length - 1]!.isSpace) this.eraseCells(1);
    while (this.line.length && !this.line[this.line.length - 1]!.isSpace) this.eraseCells(1);
  }

  private reprint(): void {
    if (!this.termios.echo) return;
    if (this.termios.echoctl) this.echoBytes(caret(this.termios.cc.rprnt));
    this.echoBytes(Uint8Array.of(NL));
    for (const c of this.line) {
      if (c.width === 2) this.echoBytes(caret(c.bytes[0]!));
      else this.echoBytes(Uint8Array.from(c.bytes));
    }
  }

  private echoChar(b: number): void {
    const ctl = (b < 0x20 || b === 0x7f) && b !== 0x09 && b !== NL && b !== CR;
    this.echoBytes(ctl && this.termios.echoctl ? caret(b) : Uint8Array.of(b));
  }

  private echoBytes(b: Uint8Array): void {
    this.toMaster(b);
  }

  // ---- slave -> master (process output) --------------------------------

  /** The process wrote to its stdout/stderr (a pty merges them). */
  output(data: Uint8Array | string): void {
    this.toMaster(typeof data === "string" ? enc.encode(data) : data);
  }

  /** OPOST/ONLCR, then IXON gating, then out to the terminal. */
  private toMaster(b: Uint8Array): void {
    const t = this.termios;
    let out = b;
    if (t.opost && t.onlcr && b.includes(NL)) {
      const o: number[] = [];
      for (const x of b) {
        if (x === NL) o.push(CR);
        o.push(x);
      }
      out = Uint8Array.from(o);
    }
    if (this.stopped) this.held.push(out);
    else this.sinks.onMaster(out);
  }

  // ---- control ---------------------------------------------------------

  /** tcsetattr. Leaving canonical mode makes the partial line readable (Linux does the same). */
  setTermios(next: Termios, how: "now" | "flush" = "now"): void {
    const was = this.termios.icanon;
    this.termios = next;
    if (how === "flush") {
      this.line = [];
      this.utf8 = [];
      this.utf8Need = 0;
    }
    if (was && !next.icanon && this.line.length) this.commit(false);
    if (!next.ixon && this.stopped) this.stopCtl(next.cc.start);
  }

  /** Slave end closed or master hung up. */
  hangup(): void {
    this.sinks.onEof();
  }

  /** Bytes currently being edited, for tests and the "foreground process name" use case. */
  pendingLine(): Uint8Array {
    const o: number[] = [];
    for (const c of this.line) o.push(...c.bytes);
    return Uint8Array.from(o);
  }
}

const caret = (b: number): Uint8Array => Uint8Array.of(0x5e, b === 0x7f ? 0x3f : b + 0x40);

/** Visual erase of one cell: "\b \b" per column it occupied. */
const erasure = (width: number): Uint8Array => {
  const unit = [0x08, 0x20, 0x08];
  const o: number[] = [];
  for (let i = 0; i < Math.max(1, width); i++) o.push(...unit);
  return Uint8Array.from(o);
};
