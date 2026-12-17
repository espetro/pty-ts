// Build every sidecar target from one Linux host: zig cross-compiles the
// syscall shim per target, then scriptc compiles the TypeScript server
// against the matching upstream runtime pack. Runtime packs come from npm
// (`@scriptc/runtime-<pack>`); pass SCRIPTC_VERSION to pin them.
//
//   node scripts/build-sidecars.mjs [target ...]      (default: all)
//
// Outputs land in sidecar/bin/<target>/ptylib-sidecar[.exe].
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const TARGETS = {
  "linux-x64-gnu": {
    zig: "x86_64-linux-gnu",
    scriptc: "x86_64-unknown-linux-gnu",
    pack: "runtime-linux-x64-gnu",
    shim: "ptyshim.zig",
    shimOut: "libptyshim-linux-x64-gnu.a",
    ffi: "ffi.linux-x64-gnu.json",
    zigpty: true,
  },
  "linux-arm64-gnu": {
    zig: "aarch64-linux-gnu",
    scriptc: "aarch64-unknown-linux-gnu",
    pack: "runtime-linux-arm64-gnu",
    shim: "ptyshim.zig",
    shimOut: "libptyshim-linux-arm64-gnu.a",
    ffi: "ffi.linux-arm64-gnu.json",
    zigpty: true,
  },
  "linux-x64-musl": {
    zig: "x86_64-linux-musl",
    scriptc: "x86_64-unknown-linux-musl",
    pack: "runtime-linux-x64-musl",
    shim: "ptyshim.zig",
    shimOut: "libptyshim-linux-x64-musl.a",
    ffi: "ffi.linux-x64-musl.json",
    zigpty: true,
  },
  "linux-arm64-musl": {
    zig: "aarch64-linux-musl",
    scriptc: "aarch64-unknown-linux-musl",
    pack: "runtime-linux-arm64-musl",
    shim: "ptyshim.zig",
    shimOut: "libptyshim-linux-arm64-musl.a",
    ffi: "ffi.linux-arm64-musl.json",
    zigpty: true,
  },
  "darwin-x64": {
    zig: "x86_64-macos-none",
    scriptc: "x86_64-apple-macosx14.0.0",
    pack: "runtime-darwin-x64",
    shim: "ptyshim.zig",
    shimOut: "libptyshim-darwin-x64.a",
    ffi: "ffi.darwin-x64.json",
    zigpty: true,
  },
  "darwin-arm64": {
    zig: "aarch64-macos-none",
    scriptc: "arm64-apple-macosx14.0.0",
    pack: "runtime-darwin-arm64",
    shim: "ptyshim.zig",
    shimOut: "libptyshim-darwin-arm64.a",
    ffi: "ffi.darwin-arm64.json",
    zigpty: true,
  },
  "windows-x64-gnu": {
    zig: "x86_64-windows-gnu",
    scriptc: "x86_64-pc-windows-msvc",
    pack: "runtime-win32-x64-msvc",
    shim: "ptyshim_win.zig",
    shimOut: "libptyshim-windows-x64-gnu.lib",
    ffi: "ffi.windows-x64-gnu.json",
    zigpty: false,
    exe: true,
    // Upstream 0.6.0 omission: pure-native programs pull scr_events.o, which
    // references scr_warning_* symbols defined only in the dynamic-tier object
    // the linker then omits. Force-link it until upstream fixes the packaging.
    extraObjects: ["artifacts/release/runtime/default/scr_async_dyn.o"],
  },
};

function run(cmd, args, env) {
  execFileSync(cmd, args, { stdio: "inherit", env: { ...process.env, ...env } });
}

function packDir(pack) {
  const direct = join(root, "node_modules", "@scriptc", pack);
  if (existsSync(direct)) return direct;
  throw new Error(`missing @scriptc/${pack}: run npm i -D @scriptc/${pack}@0.6.0`);
}

function buildTarget(name) {
  const t = TARGETS[name];
  if (!t) throw new Error(`unknown target ${name}`);
  const zigDir = join(root, "sidecar", "zig");
  const shimPath = join(zigDir, t.shimOut);
  if (!existsSync(shimPath)) {
    const args = ["build-lib", "-O", "ReleaseFast", "-static", "-lc", "-target", t.zig];
    if (t.zigpty) {
      args.push("--dep", "zigpty", "-Mroot=" + join(zigDir, t.shim), "-Mzigpty=" + join(zigDir, "zigpty", "lib.zig"));
    } else {
      args.push(join(zigDir, t.shim));
    }
    args.push("-femit-bin=" + shimPath);
    run("zig", args, {});
  }
  const pack = packDir(t.pack);
  const ffi = JSON.parse(readFileSync(join(root, "sidecar", t.ffi), "utf8"));
  ffi.libraries = [shimPath];
  for (const obj of t.extraObjects ?? []) ffi.libraries.push(join(pack, obj));
  const ffiOut = join(root, "sidecar", `.ffi.${name}.json`);
  writeFileSync(ffiOut, JSON.stringify(ffi, null, 2));
  const outDir = join(root, "sidecar", "bin", name);
  mkdirSync(outDir, { recursive: true });
  const out = join(outDir, t.exe ? "ptylib-sidecar.exe" : "ptylib-sidecar");
  run(
    process.execPath,
    [join(root, "node_modules", "scriptc", "launcher.mjs"), "build", join(root, "sidecar", "src", "main.ts"), "--ffi", ffiOut, "-o", out],
    { SCRIPTC_TARGET: t.scriptc, SCRIPTC_RUNTIME_PACK: pack }
  );
  console.log(`${name}: ${out}`);
}

const requested = process.argv.slice(2);
for (const name of requested.length ? requested : Object.keys(TARGETS)) {
  buildTarget(name);
}
