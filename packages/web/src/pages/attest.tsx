import type { AuditPack } from "@motion-carried/core";
import { useState } from "react";
import { ATTESTATION_SENTENCE, attestWithPasskey } from "../data/attest.js";
import type { AppEnv } from "../data/env.js";
import { isReferenceTreasury } from "../data/reference.js";
import { failureText } from "../data/text.js";
import { ExampleOff } from "./parts.js";

type Phase = "idle" | "working" | "done" | "error";

/** Under a verified audit pack: a passkey signer vouches for it and downloads the attested copy. */
export function AttestSection({ app, pack }: { app: AppEnv; pack: AuditPack }) {
  const [phase, setPhase] = useState<Phase>("idle");
  const [note, setNote] = useState("");
  const [attested, setAttested] = useState<AuditPack>();

  async function attest(): Promise<void> {
    setPhase("working");
    setNote("");
    try {
      const { passkeyKit } = await import("../signers/kits.js");
      setAttested(await attestWithPasskey(app, attested ?? pack, passkeyKit(app.network)));
      setNote("Your attestation was added. Download the pack to keep it.");
      setPhase("done");
    } catch (e) {
      setNote(failureText(e));
      setPhase("error");
    }
  }

  const download = (): void => {
    if (!attested) return;
    const url = URL.createObjectURL(
      new Blob([`${JSON.stringify(attested, null, 2)}\n`], { type: "application/json" }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = `audit-attested-${pack.statement.treasury.slice(-8)}.json`;
    link.click();
    URL.revokeObjectURL(url);
  };

  if (isReferenceTreasury(pack.statement.treasury)) {
    return (
      <section data-testid="attest" data-state="unavailable">
        <h2>Vouch for this pack</h2>
        <p>{ATTESTATION_SENTENCE}</p>
        <p>
          <ExampleOff testid="attest-off" label="Attest with a passkey" />
        </p>
      </section>
    );
  }
  return (
    <section data-testid="attest" data-state={phase}>
      <h2>Vouch for this pack</h2>
      <p>{ATTESTATION_SENTENCE}</p>
      <p>
        <button type="button" disabled={phase === "working"} onClick={() => void attest()}>
          Attest with a passkey
        </button>{" "}
        {attested && (
          <button type="button" data-testid="attest-download" onClick={download}>
            Download the attested pack
          </button>
        )}
      </p>
      {note && <p data-testid="attest-note">{note}</p>}
    </section>
  );
}
