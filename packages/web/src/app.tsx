import { type ComponentType, lazy, Suspense } from "react";
import { LAB_ENABLED } from "./lab/enabled.js";
import { Home } from "./pages/home.js";
import { usePath } from "./router.js";

const routes: Record<string, ComponentType> = { "/": Home };
if (LAB_ENABLED) {
  routes["/lab/passkeys"] = lazy(() => import("./lab/passkeys.js"));
  routes["/lab/wallet"] = lazy(() => import("./lab/wallet.js"));
}

function NotFound() {
  return (
    <main>
      <h1>Page not found</h1>
      <p>
        <a href="/">Back to the start</a>
      </p>
    </main>
  );
}

export function App() {
  const Page = routes[usePath()] ?? NotFound;
  return (
    <Suspense fallback={<main>Loading...</main>}>
      <Page />
    </Suspense>
  );
}
