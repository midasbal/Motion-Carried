import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

declare const process: { readonly env: Readonly<Record<string, string | undefined>> };

/**
 * The design switcher is for review only. A build is a preview build when Vercel says it is one
 * (its builds set VERCEL_ENV to "preview", "production" or "development") or when
 * VITE_DESIGN_PREVIEW=on is set by hand. The value reaches the page as `import.meta.env`, so a
 * production build holds the flag as "off" and never asks for the switcher.
 */
const previewBuild =
  process.env.VITE_DESIGN_PREVIEW === "on" || process.env.VERCEL_ENV === "preview" ? "on" : "off";

export default defineConfig({
  plugins: [react()],
  define: {
    "import.meta.env.VITE_DESIGN_PREVIEW": JSON.stringify(previewBuild),
  },
  build: {
    target: "es2023",
    sourcemap: false,
  },
  server: { port: 5173, strictPort: true },
});
