import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type BuiltApp, hostedBuildProblems, problemsOf } from "./web-check.js";
import { webOrigins } from "./web-config.js";

/**
 * Reads the built web app (packages/web/dist) and vercel.json and fails when the policy the site
 * is served with is not exactly what the build calls. `npm run build:web` runs it after the build.
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const dist = join(root, "packages", "web", "dist");

function filesOf(dir: string, extension: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir).sort()) {
    if (name.endsWith(extension)) out[name] = readFileSync(join(dir, name), "utf8");
  }
  return out;
}

/** The sha256 of every file of one kind anywhere in the build, by path. */
function hashesOf(dir: string, extension: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir, { recursive: true, encoding: "utf8" }).sort()) {
    if (name.endsWith(extension))
      out[name] = createHash("sha256")
        .update(readFileSync(join(dir, name)))
        .digest("hex");
  }
  return out;
}

if (!existsSync(join(dist, "index.html"))) {
  console.error("There is no built web app. Run npm run build:web first.");
  process.exit(2);
}
const assets = join(dist, "assets");
const app: BuiltApp = {
  html: readFileSync(join(dist, "index.html"), "utf8"),
  scripts: filesOf(assets, ".js"),
  styles: filesOf(assets, ".css"),
  wasm: hashesOf(dist, ".wasm"),
};
const recorded = JSON.parse(
  readFileSync(join(root, "contracts", "artifacts", "digest_check.toolchain.json"), "utf8"),
) as { sha256: string };
const vercel: unknown = JSON.parse(readFileSync(join(root, "vercel.json"), "utf8"));
const labOff = process.env.VITE_LAB !== "on";
let problems: string[];
try {
  problems = [
    ...hostedBuildProblems(process.env),
    ...problemsOf(app, vercel, webOrigins(process.env), labOff, recorded.sha256),
  ];
} catch (e) {
  problems = [e instanceof Error ? e.message : String(e)];
}
if (problems.length > 0) {
  console.error(
    `The web build does not match its Content-Security-Policy:\n- ${problems.join("\n- ")}`,
  );
  process.exit(1);
}
const files =
  Object.keys(app.scripts).length + Object.keys(app.styles).length + Object.keys(app.wasm).length;
console.log(
  `Web build checked: ${files} files, policy in vercel.json matches the build, the independent checker file is the recorded one${labOff ? "" : " (the developer lab is in this build: it is for live:browser only, never deploy it)"}.`,
);
