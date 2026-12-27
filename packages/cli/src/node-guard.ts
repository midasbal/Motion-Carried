import { refuseUnsupportedNode } from "@motion-carried/core/node-range";

// Imported first by the program's entry: a Node outside the supported range stops here, with one
// sentence, before any other module is loaded.
refuseUnsupportedNode(
  process.versions.node,
  (text) => process.stderr.write(text),
  (code) => process.exit(code),
);
