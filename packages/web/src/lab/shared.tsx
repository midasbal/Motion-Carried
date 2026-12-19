import {
  type DecodedProposal,
  describeProposal,
  digestFingerprint,
  plain,
  type SmartProposal,
} from "@motion-carried/core";
import { useCallback, useRef, useState } from "react";
import { Link } from "../router.js";

/** DEVELOPER LAB: shared pieces of the verification pages. Not part of the product. */

export function LabBanner({ title }: { title: string }) {
  return (
    <>
      <h1>{title}</h1>
      <div className="banner">
        Developer lab for verification only. Testnet only, throwaway keys held in this tab and never
        stored. <Link href="/">Back to the start</Link>
      </div>
    </>
  );
}

export interface LogEntry {
  readonly id: number;
  readonly ok: boolean | null;
  readonly text: string;
}

export function useLog() {
  const [entries, setEntries] = useState<readonly LogEntry[]>([]);
  const counter = useRef(0);
  const [busy, setBusy] = useState(false);
  const add = useCallback((text: string, ok: boolean | null = null) => {
    counter.current += 1;
    const id = counter.current;
    setEntries((e) => [...e, { id, ok, text }]);
  }, []);
  /** Run one step: log PASS with its result or FAIL with the reason. Returns the result or undefined. */
  const run = useCallback(
    async <T,>(label: string, fn: () => Promise<{ value: T; detail: string } | undefined>) => {
      setBusy(true);
      try {
        const r = await fn();
        add(`${label}${r?.detail ? `: ${r.detail}` : ""}`, true);
        return r?.value;
      } catch (e) {
        add(`${label}: ${e instanceof Error ? e.message : String(e)}`, false);
        return undefined;
      } finally {
        setBusy(false);
      }
    },
    [add],
  );
  return { entries, add, run, busy };
}

export function Log({ entries, busy }: { entries: readonly LogEntry[]; busy: boolean }) {
  return (
    <section aria-label="Log">
      <h2>Log</h2>
      <div id="log" data-busy={busy ? "true" : "false"}>
        {entries.map((e) => (
          <div
            key={e.id}
            className={`log ${e.ok === true ? "pass" : e.ok === false ? "fail" : ""}`}
          >
            {e.ok === true ? "PASS " : e.ok === false ? "FAIL " : ""}
            {plain(e.text, { keep: "\n" })}
          </div>
        ))}
      </div>
    </section>
  );
}

export function Decode({
  proposal,
  extra,
  wallet,
}: {
  proposal: SmartProposal;
  extra?: string;
  /** Which signing screen the signer will look at, to show the value that screen displays. */
  wallet?: "varial" | "passkey";
}) {
  let decoded: DecodedProposal;
  try {
    decoded = describeProposal(proposal);
  } catch (e) {
    return <div className="warn">The proposal could not be read: {plain(String(e))}</div>;
  }
  return (
    <div className="card" id="decode">
      <strong>What this approves</strong>
      {decoded.warnings
        .filter((w) => w.severity === "critical")
        .map((w) => (
          <div key={`${w.code}:${w.message}`} className="warn">
            {plain(w.message)}
          </div>
        ))}
      <ul>
        {decoded.lines.map((l, i) => (
          // The list is static for a given proposal, so the position is a stable key.
          // biome-ignore lint/suspicious/noArrayIndexKey: static list
          <li key={i} style={{ marginLeft: `${l.depth}rem` }}>
            {plain(l.text)}
            {/* Confirm screen: every address behind the line in full, never shortened. */}
            {(l.values ?? [])
              .filter((v) => !l.text.includes(v.full))
              .map((v) => (
                <div key={`${v.role}:${v.full}`} className="note">
                  {v.role}: <code>{plain(v.full)}</code>
                </div>
              ))}
          </li>
        ))}
      </ul>
      {decoded.warnings
        .filter((w) => w.severity === "warning")
        .map((w) => (
          <div key={`${w.code}:${w.message}`} className="warn">
            {plain(w.message)}
          </div>
        ))}
      <div className="note">
        Account {proposal.account}. Rule ids {proposal.ruleIds.join(", ")}.{" "}
        {plain(decoded.expiry.text)}
      </div>
      {decoded.walletChecks
        .filter((w) => w.wallet === wallet)
        .map((w) => (
          <div key={w.wallet} className="card" id="wallet-check">
            <strong>Check on {plain(w.title)}</strong>
            <div>{plain(w.shows)}</div>
            {w.fields.map((f) => (
              <div key={f.name} className="note">
                {plain(f.name)}: <code>{plain(f.value)}</code>
              </div>
            ))}
          </div>
        ))}
      <div className="note">
        Our digest fingerprint (the value a key file or passkey signs, a separate check):{" "}
        <code>{digestFingerprint(proposal.digest)}</code>
        {extra ? <div>{plain(extra)}</div> : null}
      </div>
    </div>
  );
}
