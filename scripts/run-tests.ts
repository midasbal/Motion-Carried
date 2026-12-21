/**
 * `npm test`: the unit tests with a home folder of their own. Every place the product keeps files
 * (keys, payee books, the treasury list, sent notes) comes from HOME or an XDG variable, so those
 * point into a scratch folder, and the run fails when anything was written into it: a test that
 * writes there would have written into the home folder of whoever runs it.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { isolatedEnv } from "./test-home.js";

const home = mkdtempSync(join(tmpdir(), "carried-test-home-"));
const run = spawnSync(
  process.execPath,
  [
    "--test",
    ...process.argv.slice(2),
    "packages/*/dist/**/*.test.js",
    "packages/web/test/dist/**/*.test.js",
    "scripts/dist/**/*.test.js",
  ],
  { stdio: "inherit", env: isolatedEnv(process.env, home) },
);

const written = readdirSync(home, { recursive: true, withFileTypes: true })
  .filter((e) => !e.isDirectory())
  .map((e) => relative(home, join(e.parentPath, e.name)));
rmSync(home, { recursive: true, force: true });

if (written.length > 0) {
  console.error(
    `\nTests wrote under the home folder; give each its own folder instead (XDG_CONFIG_HOME, XDG_STATE_HOME):\n  ${written.join("\n  ")}`,
  );
  process.exit(1);
}
process.exit(run.status ?? 1);
