import { EXIT, helpText, listText, nodeProblem, parseArgs } from "./demo-args.js";

/**
 * `npm run demo`: the entry. It checks Node and the options before anything else is loaded (an old
 * Node would fail on the first import with a message nobody can read), then hands over to the run
 * in demo-run.ts.
 */
const tooOld = nodeProblem(process.versions.node);
if (tooOld) {
  console.error(`${tooOld} Install a newer Node (https://nodejs.org) and run again.`);
  process.exit(EXIT.usage);
}
const parsed = parseArgs(process.argv);
if (parsed.kind === "help") {
  console.log(helpText());
  process.exit(EXIT.ok);
}
if (parsed.kind === "list") {
  console.log(listText());
  process.exit(EXIT.ok);
}
if (parsed.kind === "error") {
  console.error(parsed.message);
  process.exit(EXIT.usage);
}
await import("./demo-run.js");
