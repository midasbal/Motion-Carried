import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app.js";
import { startDesign } from "./design/boot.js";
import { ErrorBoundary } from "./error-boundary.js";
import "./design/tokens.css";
import "./styles.css";

// The document wears its palette, pairing and wordmark before anything is drawn.
const design = startDesign();

const root = document.getElementById("root");
if (!root) throw new Error("The page has no root element");
createRoot(root).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);

// The review panel: asked for only on a preview build or with ?design=1, so a production page
// never fetches it. Removing it later is this block and the design/switcher files.
if (design.preview) void import("./design/switcher.js").then((m) => m.mountSwitcher());
