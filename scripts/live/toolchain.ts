import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";

/**
 * A contract compiled with a different compiler is a different file, so a rebuild can only be
 * compared byte for byte with the shipped one on the toolchain that made it. The versions that
 * built the shipped file are recorded next to it (contracts/artifacts/*.toolchain.json); a machine
 * with other versions skips that comparison and says why, since the hash checks still hold.
 */
export interface Toolchain {
  readonly rustc: string;
  readonly stellar: string;
}

export interface Recorded {
  readonly sha256: string;
  readonly builtWith: Toolchain & { readonly target: string; readonly command: string };
}

export const readRecorded = (file: string): Recorded => JSON.parse(readFileSync(file, "utf8"));

/** The first x.y.z in a tool's `--version` output. */
export const versionIn = (output: string): string | undefined =>
  /\b(\d+\.\d+\.\d+)\b/.exec(output)?.[1];

/** One sentence for why the rebuild cannot be compared here, nothing when it can. */
export function toolchainSkip(
  recorded: Recorded,
  found: { rustc?: string; stellar?: string; targetInstalled: boolean },
): string | undefined {
  const built = recorded.builtWith;
  if (found.rustc === undefined || found.stellar === undefined)
    return "this machine has no Rust and Stellar CLI, so the build was not reproduced here (run it where they exist)";
  if (found.rustc !== built.rustc || found.stellar !== built.stellar)
    return `the shipped file was built with rustc ${built.rustc} and stellar ${built.stellar}, this machine has rustc ${found.rustc} and stellar ${found.stellar}: another compiler makes another file, so the byte comparison is not made (the pinned hash and the hash on the chain are still checked)`;
  if (!found.targetInstalled)
    return `the ${built.target} target is not installed (rustup target add ${built.target}), so the build was not reproduced here`;
  return undefined;
}

/** What this machine has: the tools' versions and whether the wasm target's libraries are installed. */
export function probeToolchain(): { rustc?: string; stellar?: string; targetInstalled: boolean } {
  const version = (cmd: string): string | undefined => {
    const r = spawnSync(cmd, ["--version"], { encoding: "utf8" });
    return r.status === 0 ? versionIn(r.stdout) : undefined;
  };
  return {
    rustc: version("rustc"),
    stellar: version("stellar"),
    targetInstalled: targetIsInstalled("wasm32v1-none"),
  };
}

function targetIsInstalled(target: string): boolean {
  const r = spawnSync("rustc", ["--print", "target-libdir", "--target", target], {
    encoding: "utf8",
  });
  if (r.status !== 0) return false;
  const dir = r.stdout.trim();
  return existsSync(dir) && readdirSync(dir).some((f) => f.endsWith(".rlib"));
}
