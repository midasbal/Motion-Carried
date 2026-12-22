import { readFileSync, writeFileSync } from "node:fs";
import { repoPath } from "./live/repo.js";
import { VECTOR_FILE, vectorsFileText } from "./vectors-file.js";

/**
 * `npm run vectors` writes contracts/digest-check/vectors.json from its seed. With `--check` it
 * only says whether the file on disk is what the seed gives, and exits 1 when it is not.
 */
const file = repoPath(...VECTOR_FILE);
const text = vectorsFileText();
if (process.argv.includes("--check")) {
  if (readFileSync(file, "utf8") !== text) {
    console.error(
      "contracts/digest-check/vectors.json is not what the seed gives. Run npm run vectors.",
    );
    process.exit(1);
  }
  console.log("contracts/digest-check/vectors.json is what the seed gives.");
} else {
  writeFileSync(file, text);
  console.log(`Wrote ${file} (${text.length} bytes).`);
}
