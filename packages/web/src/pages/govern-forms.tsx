import { plain, type SignerRef, whyText } from "@motion-carried/core";
import { useState } from "react";
import { parseSigners } from "../data/create.js";
import type { AppEnv } from "../data/env.js";
import type { GovernChange } from "../data/govern.js";
import {
  allRuleRows,
  type GovernRuleRow,
  governRows,
  limitRows,
  teamRuleRows,
  teamSigners,
} from "../data/govern-rules.js";
import type { ProposeLoad } from "../data/propose.js";
import { GovernPanel } from "./govern-panel.js";
import { keyed } from "./parts.js";

type Ready = Extract<ProposeLoad, { kind: "ready" }>;

interface FormProps {
  readonly app: AppEnv;
  readonly address: string;
  readonly loaded: Ready;
}

/** The kinds of change this page drafts, as the select lists them, each the same change the command line's `govern` commands make. */
export const GOVERN_KINDS = [
  { id: "threshold", text: "How many approvals a rule needs (govern threshold)" },
  { id: "signers-add", text: "Add a signer (govern add-signer)" },
  { id: "signers-remove", text: "Remove a signer (govern remove-signer)" },
  { id: "limit", text: "A payout rule's spending limit (govern limit)" },
  { id: "expiry", text: "When a rule ends, or never (govern expiry)" },
  { id: "rule-remove", text: "Remove a rule (govern remove-rule)" },
] as const;

export type GovernKind = (typeof GOVERN_KINDS)[number]["id"];

function RuleSelect({
  name,
  rows,
  value,
  set,
  label,
}: {
  name: string;
  rows: readonly GovernRuleRow[];
  value: string;
  set: (v: string) => void;
  label: string;
}) {
  return (
    <p>
      <label>
        {label}{" "}
        <select name={name} value={value} onChange={(e) => set(e.target.value)}>
          {rows.map((r) => (
            <option key={r.id} value={String(r.id)}>
              {r.text}
            </option>
          ))}
        </select>
      </label>
    </p>
  );
}

/** Ticks of rules: none ticked means the command line's default for the change. */
function RuleChecks({
  rows,
  ticked,
  set,
  legend,
}: {
  rows: readonly GovernRuleRow[];
  ticked: readonly number[];
  set: (t: number[]) => void;
  legend: string;
}) {
  return (
    <fieldset>
      <legend>{legend}</legend>
      {rows.map((r) => (
        <p key={r.id}>
          <label>
            <input
              type="checkbox"
              name={`rule-${r.id}`}
              checked={ticked.includes(r.id)}
              onChange={(e) =>
                set(e.target.checked ? [...ticked, r.id] : ticked.filter((x) => x !== r.id))
              }
            />{" "}
            {r.text}
          </label>
        </p>
      ))}
    </fieldset>
  );
}

/** The approvals each rule needs after the change, optional, written as the command line's `RULE=N`. */
function ThresholdInputs({
  rows,
  values,
  set,
}: {
  rows: readonly GovernRuleRow[];
  values: Readonly<Record<number, string>>;
  set: (v: Record<number, string>) => void;
}) {
  return (
    <fieldset>
      <legend>Approvals a rule needs after the change (leave empty to keep it)</legend>
      {rows.map((r) => (
        <p key={r.id}>
          <label>
            {r.text}{" "}
            <input
              name={`then-${r.id}`}
              type="text"
              inputMode="numeric"
              autoComplete="off"
              value={values[r.id] ?? ""}
              onChange={(e) => set({ ...values, [r.id]: e.target.value })}
            />
          </label>
        </p>
      ))}
    </fieldset>
  );
}

const wholeNumber = (t: string): boolean => /^\d+$/.test(t.trim()) && Number(t) > 0;

/** `RULE=N` for every filled input, or the sentence that says which is not a number. */
function thresholdsOf(values: Readonly<Record<number, string>>): {
  items: string[];
  problem?: string;
} {
  const items: string[] = [];
  for (const [id, text] of Object.entries(values)) {
    if (text.trim() === "") continue;
    if (!wholeNumber(text)) {
      return { items, problem: `The approvals of rule ${id} are a whole number above zero.` };
    }
    items.push(`${id}=${text.trim()}`);
  }
  return { items };
}

function Panel(props: {
  app: AppEnv;
  address: string;
  loaded: Ready;
  change: GovernChange | undefined;
  problem?: string | undefined;
}) {
  return (
    <GovernPanel
      app={props.app}
      address={props.address}
      change={props.change}
      problem={props.problem}
      loaded={props.loaded}
    />
  );
}

export function ThresholdForm({ app, address, loaded }: FormProps) {
  const rows = governRows(loaded.target.state);
  const [rule, setRule] = useState("");
  const [to, setTo] = useState("");
  const chosen = rule !== "" ? rule : String(rows[0]?.id ?? "");
  const approvals = Number(to);
  const complete =
    chosen !== "" && to.trim() !== "" && Number.isInteger(approvals) && approvals > 0;
  const change: GovernChange | undefined = complete
    ? { kind: "threshold", rule: Number(chosen), to: approvals }
    : undefined;
  const problem =
    to.trim() !== "" && !complete
      ? "Write the number of approvals as a whole number above zero."
      : undefined;
  return (
    <section data-testid="govern-threshold">
      <h2>Change how many approvals a rule needs</h2>
      {rows.length === 0 ? (
        <p>This treasury has no rule whose approvals can be changed here.</p>
      ) : (
        <>
          <RuleSelect name="rule" rows={rows} value={chosen} set={setRule} label="Rule" />
          <p>
            <label>
              Approvals the rule needs after the change{" "}
              <input
                name="threshold"
                type="text"
                inputMode="numeric"
                autoComplete="off"
                value={to}
                onChange={(e) => setTo(e.target.value)}
              />
            </label>
          </p>
          <Panel app={app} address={address} loaded={loaded} change={change} problem={problem} />
        </>
      )}
    </section>
  );
}

export function AddSignerForm({ app, address, loaded }: FormProps) {
  const state = loaded.target.state;
  const team = teamRuleRows(state, address);
  const [text, setText] = useState("");
  const [ticked, setTicked] = useState<number[]>([]);
  const [then, setThen] = useState<Record<number, string>>({});
  let refs: SignerRef[] = [];
  let problem: string | undefined;
  if (text.trim() !== "") {
    try {
      refs = parseSigners(text, []).map((s) => s.ref);
    } catch (e) {
      problem = plain(whyText(e));
    }
  }
  const th = thresholdsOf(then);
  problem = problem ?? th.problem;
  const change: GovernChange | undefined =
    refs.length > 0 && problem === undefined
      ? { kind: "signers-add", signers: refs, rules: ticked, thresholds: th.items }
      : undefined;
  return (
    <section data-testid="govern-add-signer">
      <h2>Add a signer</h2>
      <p>
        One signer per line, as the passkey page writes a passkey (<code>passkey:...</code>) or a G
        account that authorizes for itself (<code>delegated:G...</code>). With no rule ticked the
        signer joins every rule that carries the whole team:{" "}
        {team.length > 0 ? team.map((r) => r.text).join("; ") : "none, so tick the rules"}. A rule's
        approvals are not raised by the account when a signer joins, so name the new count below to
        have it raised in the same change.
      </p>
      <p>
        <label>
          Signers to add
          <br />
          <textarea
            name="signers"
            rows={3}
            cols={100}
            spellCheck={false}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </label>
      </p>
      <RuleChecks
        rows={allRuleRows(state)}
        ticked={ticked}
        set={setTicked}
        legend="Rules the signer joins (none ticked: the whole team's rules)"
      />
      <ThresholdInputs rows={governRows(state)} values={then} set={setThen} />
      <Panel app={app} address={address} loaded={loaded} change={change} problem={problem} />
    </section>
  );
}

export function RemoveSignerForm({ app, address, loaded }: FormProps) {
  const state = loaded.target.state;
  const names = app.signerNames();
  const team = teamSigners(state, names);
  const [chosen, setChosen] = useState<number[]>([]);
  const [ticked, setTicked] = useState<number[]>([]);
  const [then, setThen] = useState<Record<number, string>>({});
  const th = thresholdsOf(then);
  const change: GovernChange | undefined =
    chosen.length > 0 && th.problem === undefined
      ? {
          kind: "signers-remove",
          signers: chosen.flatMap((i) => (team[i] ? [team[i].ref] : [])),
          rules: ticked,
          thresholds: th.items,
        }
      : undefined;
  return (
    <section data-testid="govern-remove-signer">
      <h2>Remove a signer</h2>
      <p>
        The signer goes from every rule that has it, or only from the rules ticked. A rule that
        would need more approvals than it has signers is refused: lower what it needs in the same
        change below, and it is lowered before the signer goes. The approvals the signer already
        gave to open proposals stop counting; the preview lists them.
      </p>
      <fieldset>
        <legend>Signers to remove</legend>
        {keyed(team.map((t) => t.label)).map(({ key }, i) => {
          const t = team[i] as (typeof team)[number];
          return (
            <p key={key}>
              <label>
                <input
                  type="checkbox"
                  name={`signer-${i}`}
                  checked={chosen.includes(i)}
                  onChange={(e) =>
                    setChosen(e.target.checked ? [...chosen, i] : chosen.filter((x) => x !== i))
                  }
                />{" "}
                {t.label} (rules {t.rules.join(", ")})
              </label>
            </p>
          );
        })}
      </fieldset>
      <RuleChecks
        rows={allRuleRows(state)}
        ticked={ticked}
        set={setTicked}
        legend="Only from these rules (none ticked: every rule that has the signer)"
      />
      <ThresholdInputs rows={governRows(state)} values={then} set={setThen} />
      <Panel app={app} address={address} loaded={loaded} change={change} problem={th.problem} />
    </section>
  );
}

export function LimitForm({ app, address, loaded }: FormProps) {
  const rows = limitRows(loaded.target.state);
  const [rule, setRule] = useState("");
  const [amount, setAmount] = useState("");
  const chosen = rule !== "" ? rule : String(rows[0]?.id ?? "");
  const change: GovernChange | undefined =
    chosen !== "" && amount.trim() !== ""
      ? { kind: "limit", rule: Number(chosen), amount: amount.trim() }
      : undefined;
  return (
    <section data-testid="govern-limit">
      <h2>Change a payout rule's spending limit</h2>
      {rows.length === 0 ? (
        <p>This treasury has no rule tied to one token with a spending limit.</p>
      ) : (
        <>
          <p>
            The limit is per period, in whole units of the rule's token (the period stays as it is)
            and counts from the moment it is set.
          </p>
          <RuleSelect name="rule" rows={rows} value={chosen} set={setRule} label="Rule" />
          <p>
            <label>
              Limit per period, in whole units (12.5){" "}
              <input
                name="amount"
                type="text"
                inputMode="decimal"
                autoComplete="off"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
              />
            </label>
          </p>
          <Panel app={app} address={address} loaded={loaded} change={change} />
        </>
      )}
    </section>
  );
}

export function ExpiryForm({ app, address, loaded }: FormProps) {
  const rows = allRuleRows(loaded.target.state);
  const [rule, setRule] = useState("");
  const [end, setEnd] = useState<"days" | "ledger" | "none">("days");
  const [value, setValue] = useState("");
  const chosen = rule !== "" ? rule : String(rows[0]?.id ?? "");
  const n = Number(value);
  const valid = end === "none" || (wholeNumber(value) && Number.isSafeInteger(n));
  const change: GovernChange | undefined =
    chosen !== "" && valid
      ? { kind: "expiry", rule: Number(chosen), end, ...(end === "none" ? {} : { value: n }) }
      : undefined;
  const problem =
    end !== "none" && value.trim() !== "" && !valid
      ? "Write a whole number above zero."
      : undefined;
  return (
    <section data-testid="govern-expiry">
      <h2>Set, renew or remove the end of a rule</h2>
      <p>
        A day is about 17,280 ledgers. A rule with an end that has passed holds its proposals;
        renewing it releases them. A governance rule with an end is a warning, and a critical
        finding when it ends within 30 days.
      </p>
      <RuleSelect name="rule" rows={rows} value={chosen} set={setRule} label="Rule" />
      <p>
        <label>
          The rule{" "}
          <select
            name="expiry-end"
            value={end}
            onChange={(e) => setEnd(e.target.value as "days" | "ledger" | "none")}
          >
            <option value="days">ends this many days from now</option>
            <option value="ledger">ends at this ledger</option>
            <option value="none">never ends</option>
          </select>
        </label>
      </p>
      {end !== "none" && (
        <p>
          <label>
            {end === "days" ? "Days" : "Ledger"}{" "}
            <input
              name="expiry-value"
              type="text"
              inputMode="numeric"
              autoComplete="off"
              value={value}
              onChange={(e) => setValue(e.target.value)}
            />
          </label>
        </p>
      )}
      <Panel app={app} address={address} loaded={loaded} change={change} problem={problem} />
    </section>
  );
}

export function RemoveRuleForm({ app, address, loaded }: FormProps) {
  const rows = allRuleRows(loaded.target.state);
  const [rule, setRule] = useState("");
  const chosen = rule !== "" ? rule : String(rows[0]?.id ?? "");
  const change: GovernChange | undefined =
    chosen !== "" ? { kind: "rule-remove", rule: Number(chosen) } : undefined;
  return (
    <section data-testid="govern-remove-rule">
      <h2>Remove a rule</h2>
      <p>
        Removing the setup rule 0 of a treasury made in handover mode is the step that makes it safe
        to fund. A removal that would leave no rule able to change the treasury is refused as a
        lockout. Proposals approved under the removed rule can never run; the preview lists them.
      </p>
      <RuleSelect name="rule" rows={rows} value={chosen} set={setRule} label="Rule" />
      <Panel app={app} address={address} loaded={loaded} change={change} />
    </section>
  );
}
