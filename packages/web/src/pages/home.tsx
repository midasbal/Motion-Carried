import { LAB_ENABLED } from "../lab/enabled.js";
import { Link } from "../router.js";

export function Home() {
  return (
    <main>
      <h1>Motion Carried</h1>
      <p>Treasury operations for Stellar teams.</p>
      {LAB_ENABLED && (
        <p className="note">
          Developer lab (verification only): <Link href="/lab/passkeys">passkeys</Link>,{" "}
          <Link href="/lab/wallet">wallet signing</Link>.
        </p>
      )}
    </main>
  );
}
