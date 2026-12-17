import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** npm package layout: prebuilt sidecars ship under sidecar/bin/<target>/. */
export function defaultSidecarBinaryPath(): string {
  const target = hostTarget();
  const bin = hostTarget() === "windows-x64-gnu" ? "ptylib-sidecar.exe" : "ptylib-sidecar";
  const here = dirname(fileURLToPath(import.meta.url));
  // src layout ships sidecar/bin beside src; dist layout nests one level deeper.
  const candidates = [
    join(here, "..", "sidecar", "bin", target, bin),
    join(here, "..", "..", "sidecar", "bin", target, bin),
  ];
  const candidate = candidates.find((c) => existsSync(c)) ?? candidates[0]!;
  if (!existsSync(candidate)) {
    throw new Error(
      `ptylib has no prebuilt sidecar for ${target} at ${candidate}; ` +
        `pass binaryPath to SidecarPtyBackend or build one with scripts/build-sidecars.mjs`
    );
  }
  return candidate;
}

function hostTarget(): string {
  if (process.platform === "win32") return "windows-x64-gnu";
  if (process.platform === "darwin") return process.arch === "arm64" ? "darwin-arm64" : "darwin-x64";
  if (process.platform === "linux") {
    const musl = isMusl();
    const arch = process.arch === "arm64" ? "arm64" : "x64";
    return `linux-${arch}-${musl ? "musl" : "gnu"}`;
  }
  throw new Error(`ptylib sidecar is unsupported on ${process.platform}`);
}

function isMusl(): boolean {
  // Node reports musl through process.report since v18; fall back to the
  // glibc-only ldd version string when the report is unavailable.
  const report = process.report as { header?: { glibcVersionRuntime?: string } } | undefined;
  if (report?.header) return report.header.glibcVersionRuntime === undefined;
  return false;
}
