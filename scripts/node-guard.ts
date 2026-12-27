import { refuseUnsupportedNode } from "@motion-carried/core/node-range";

// Imported first by `npm run app`: a Node outside the supported range stops here, with one
// sentence, before anything is built or started.
refuseUnsupportedNode(
  process.versions.node,
  (text) => process.stderr.write(text),
  (code) => process.exit(code),
);
