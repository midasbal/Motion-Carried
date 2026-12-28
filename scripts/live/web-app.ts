import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { repoPath } from "./repo.js";

/**
 * Build the web app into a scratch folder with the environment given (the pool to use and the
 * network). The lab pages are in a build only when that environment says VITE_LAB=on, which no
 * caller of this function does.
 */
export function buildWebApp(outDir: string, env: NodeJS.ProcessEnv): Promise<void> {
  const webDir = repoPath("packages", "web");
  const vite = join(
    dirname(createRequire(join(webDir, "package.json")).resolve("vite/package.json")),
    "bin",
    "vite.js",
  );
  return new Promise((resolve, reject) => {
    const proc = spawn(
      process.execPath,
      [vite, "build", "--outDir", outDir, "--emptyOutDir", "--logLevel", "error"],
      { cwd: webDir, env, stdio: ["ignore", "ignore", "pipe"] },
    );
    let err = "";
    proc.stderr.on("data", (d: Buffer) => (err += d.toString()));
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      reject(new Error("the web build did not finish in 3 minutes and was stopped"));
    }, 180_000);
    proc.once("error", reject);
    proc.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`the web build failed (exit ${code}): ${err.slice(-400)}`));
    });
  });
}
