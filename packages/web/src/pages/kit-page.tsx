import { fromHex, passkeyFingerprint } from "@motion-carried/core";
import { type CSSProperties, type ReactNode, useEffect, useState } from "react";
import {
  AddressField,
  Amount,
  AmountField,
  ApprovalSlots,
  Arrow,
  Asks,
  amountProblem,
  BackLink,
  Button,
  ButtonLink,
  Callout,
  Card,
  Checkbox,
  CodeBlock,
  Confirmation,
  ConfirmStep,
  Diagram,
  Disclosure,
  DocsFrame,
  DocsHead,
  DocsPager,
  DocsRelated,
  DocsSection,
  DocsTable,
  EmptyState,
  FieldError,
  FieldHelp,
  FileField,
  fromStroops,
  Index,
  IndexRow,
  KeyValue,
  Ledger,
  Lifecycle,
  Notice,
  Page,
  PageHead,
  PageSection,
  Placeholder,
  RadioGroup,
  Select,
  ShortId,
  Stamp,
  Stat,
  StatRow,
  Steps,
  stageOf,
  Tabs,
  TextField,
  TextLink,
  Timeline,
  ToastProvider,
  useToast,
} from "../design/kit/index.js";
import line from "../fixtures/passkey/line-saved.json";
import collecting from "../fixtures/proposal/payout-collecting.json";
import executed from "../fixtures/proposal/payout-executed.json";
import longLabel from "../fixtures/proposal/payout-long-label.json";
import refused from "../fixtures/proposal/payout-refused.json";
import books from "../fixtures/treasury/books-example.json";
import movements from "../fixtures/treasury/movements-example.json";
import "../design/kit-page.css";

/**
 * The kit page: every part of the kit in every state, on real values from the fixtures, for
 * the people who build and review the app's pages. Linked from nowhere and kept out of search
 * engines; it reads nothing, signs nothing and sends nothing. It works on every build, configured or
 * not, because it takes nothing from the app's configuration.
 */

const EXAMPLE = executed.body.proposal.treasury;
const PAYOUT = executed.body.proposal;
const PAYEE = "GD3DWQHHLCLDEDK3MJXAREIR6HZI3P7JNOU4PSV5AHXQFQI6UK5WECK4";
const PAYOUT_TX = PAYOUT.chunks[0]?.txHash ?? "";
const PAID = fromStroops(movements.body.items[1]?.delta.replace("-", "") ?? "0");
const FUNDED = fromStroops(movements.body.items[0]?.delta ?? "0");
const SAVED_LINE = line.value[0];

const nameOf = (keyData: string): string => passkeyFingerprint(fromHex(keyData));
const utc = (seconds: number): string =>
  `${new Date(seconds * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** The pool's history steps in plain words, as a proposal page says them. */
const STEP_WORDS: Record<string, string> = {
  open: "Proposed and opened for approvals",
  revalidate: "Checked again against the chain",
  "settle-chunk": "Paid: the transaction landed",
  withdraw: "An approval was withdrawn",
  cancel: "Cancelled by a signer",
};

function historyOf(history: readonly { at: number; event: string; note: string; to: string }[]) {
  return history.map((h) => ({
    id: `${h.at}-${h.event}`,
    at: utc(h.at),
    title:
      h.to === "invalidated"
        ? "Refused: it can no longer run as approved"
        : (STEP_WORDS[h.event] ?? h.note),
    note: h.note,
    tone:
      h.to === "executed"
        ? ("success" as const)
        : h.to === "invalidated"
          ? ("error" as const)
          : h.to === "expired"
            ? ("warning" as const)
            : undefined,
  }));
}

function Specimen({
  name,
  wide = false,
  children,
}: {
  readonly name: string;
  readonly wide?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <figure className="kp-spec" data-wide={wide ? "" : undefined}>
      <figcaption className="kp-name">{name}</figcaption>
      <div className="kp-show">{children}</div>
    </figure>
  );
}

function States({ children }: { readonly children: ReactNode }) {
  return <div className="kp-grid">{children}</div>;
}

function Described({ children }: { readonly children: ReactNode }) {
  return <p className="kp-said">{children}</p>;
}

const SECTIONS = [
  ["frame", "Page frame"],
  ["where", "Where you are"],
  ["buttons", "Buttons and links"],
  ["fields", "Fields"],
  ["choices", "Choices"],
  ["results", "Results and notifications"],
  ["values", "Values"],
  ["lists", "Lists and records"],
  ["confirm", "Before signing"],
  ["docs", "Docs parts"],
  ["older", "Landing parts"],
] as const;

export default function KitPage() {
  useEffect(() => {
    const meta = document.createElement("meta");
    meta.name = "robots";
    meta.content = "noindex, nofollow";
    document.head.append(meta);
    const title = document.title;
    document.title = "Kit: Motion Carried";
    return () => {
      meta.remove();
      document.title = title;
    };
  }, []);
  return (
    <ToastProvider>
      <Page
        bare
        testId="kit"
        state="ready"
        head={
          <PageHead
            label="Kit"
            title="The parts every page is built from"
            lead="Each part in each of its states, on real answers from the pool and the chain. Nothing here reads, signs or sends."
            status="Unlisted page"
            tone="info"
          />
        }
        side={
          <nav className="kp-toc" aria-label="Parts on this page">
            <p className="kp-name">On this page</p>
            <ol>
              {SECTIONS.map(([id, title]) => (
                <li key={id}>
                  <a href={`#${id}`}>{title}</a>
                </li>
              ))}
            </ol>
          </nav>
        }
      >
        <FrameSection />
        <WhereSection />
        <ButtonsSection />
        <FieldsSection />
        <ChoicesSection />
        <ResultsSection />
        <ValuesSection />
        <ListsSection />
        <ConfirmSection />
        <DocsPartsSection />
        <OlderSection />
      </Page>
    </ToastProvider>
  );
}

function FrameSection() {
  return (
    <PageSection
      id="frame"
      title="Page frame"
      lead="This page is the frame: a container on the header's edges, twelve columns, a head that says what the page is for and its status, a main column of eight and a side column of four that follows the main one under 60rem."
    >
      <States>
        <Specimen name="Page head, waiting">
          <div className="kp-mini">
            <PageHead
              label="Payout"
              title={PAYOUT.label}
              lead="Pays 1.2345678 XLM once both approvals are in."
              status="Waiting for 2 approvals"
              tone="warning"
            />
          </div>
        </Specimen>
        <Specimen name="Page head, long title">
          <div className="kp-mini">
            <PageHead
              label="Payout"
              title={longLabel.body.proposal.label}
              lead="It expired before it had its approvals; nothing was paid."
              status="Expired"
              tone="warning"
            />
          </div>
        </Specimen>
      </States>
    </PageSection>
  );
}

function WhereSection() {
  const create = [
    { label: "Make the four passkeys" },
    { label: "Check the plan" },
    { label: "Create the treasury" },
    { label: "Fund it with free test coins" },
    { label: "Propose a payout" },
  ];
  return (
    <PageSection
      id="where"
      title="Where you are"
      lead="The way back to the treasury a page belongs to, the step of work with several steps, and the stage a proposal is at."
    >
      <States>
        <Specimen name="Back to the treasury">
          <BackLink address={EXAMPLE} name="the example treasury" />
          <Described>Hover or focus: the words take the accent and the arrow leans back.</Described>
        </Specimen>
        <Specimen name="Steps, under way">
          <Steps steps={create} current={2} label="Making your treasury" />
        </Specimen>
        <Specimen name="Steps, stopped, with the list">
          <Steps steps={create} current={2} failed list label="Making your treasury" />
        </Specimen>
        <Specimen name="Steps, all done">
          <Steps steps={create} current={create.length} label="Making your treasury" />
        </Specimen>
        <Specimen name="Proposal stage, from each fixture">
          <div className="kp-stack">
            <Lifecycle stage={stageOf(collecting.body.proposal.status)} />
            <Lifecycle stage={stageOf("ready")} />
            <Lifecycle stage={stageOf(PAYOUT.status)} />
            <Lifecycle stage={stageOf(refused.body.proposal.status, "cannot-run")} />
            <Lifecycle stage={stageOf(longLabel.body.proposal.status)} />
            <Lifecycle stage={stageOf("invalidated", "cancelled")} wasApproved />
            <Lifecycle stage={stageOf("executed")} purpose="governance" />
          </div>
        </Specimen>
      </States>
    </PageSection>
  );
}

function ButtonsSection() {
  return (
    <PageSection
      id="buttons"
      title="Buttons and links"
      lead="One main button to a place, in the solid stamp; others in the line stamp. A disabled button always has its reason beside it."
    >
      <States>
        <Specimen name="Main, at rest">
          <Button>
            Approve with your passkey <Arrow />
          </Button>
          <Described>
            Hover or focus: the face lifts off its plate and leans toward the pointer; a press
            brings it down.
          </Described>
        </Specimen>
        <Specimen name="Secondary and small">
          <div className="kp-row">
            <Button press="line">Check the plan</Button>
            <Button press="line" size="s">
              Copy
            </Button>
            <Button size="l">Make your own treasury</Button>
          </div>
        </Specimen>
        <Specimen name="Disabled, with its reason">
          <Button disabled aria-describedby="kp-off">
            Approve with your passkey
          </Button>
          <FieldHelp id="kp-off">
            Off on the example treasury: its passkeys were discarded, so nothing that needs a signer
            can be done here.
          </FieldHelp>
        </Specimen>
        <Specimen name="Working">
          <Button disabled aria-busy="true">
            Waiting for your passkey...
          </Button>
        </Specimen>
        <Specimen name="Links">
          <div className="kp-stack">
            <ButtonLink href={`/treasury/${EXAMPLE}`} press="line">
              Open the example treasury <Arrow />
            </ButtonLink>
            <TextLink href="/verify">Check a fingerprint on Verify</TextLink>
            <TextLink href={`https://stellar.expert/explorer/testnet/tx/${PAYOUT_TX}`} hosted small>
              The payment on Stellar's record
            </TextLink>
          </div>
        </Specimen>
      </States>
    </PageSection>
  );
}

function FieldsSection() {
  const [amount, setAmount] = useState(PAID);
  const [payee, setPayee] = useState(PAYEE);
  const [bad, setBad] = useState(PAYEE.slice(0, 40));
  const [period, setPeriod] = useState("day");
  const [pack, setPack] = useState("audit-CC4LXGE6.json");
  return (
    <PageSection
      id="fields"
      title="Fields"
      lead="A label over every field, the help line under it, and an error that says how to put it right."
    >
      <States>
        <Specimen name="Amount with its unit">
          <AmountField
            label="Amount"
            unit="XLM"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            help="Paid once, in one transaction."
            error={amountProblem(amount)}
          />
        </Specimen>
        <Specimen name="Amount, error">
          <AmountField
            label="Amount"
            unit="XLM"
            value="12.345678901"
            readOnly
            error={amountProblem("12.345678901")}
          />
        </Specimen>
        <Specimen name="Address, checked">
          <AddressField
            label="Pay to"
            allow="GCM"
            value={payee}
            onChange={(e) => setPayee(e.target.value)}
          />
        </Specimen>
        <Specimen name="Address, cut short">
          <AddressField
            label="Pay to"
            allow="GCM"
            value={bad}
            onChange={(e) => setBad(e.target.value)}
          />
        </Specimen>
        <Specimen name="Text, disabled">
          <TextField label="Name of the treasury" value="Studio payroll" disabled readOnly />
          <FieldHelp>Kept in this browser only, as your own label.</FieldHelp>
        </Specimen>
        <Specimen name="File">
          <FileField
            label="An audit pack to check"
            name="kp-pack"
            accept=".json,application/json"
            chosen={pack}
            onChange={(e) => setPack(e.target.files?.[0]?.name ?? "")}
          />
        </Specimen>
        <Specimen name="Select">
          <Select
            label="Limit per"
            value={period}
            onChange={(e) => setPeriod(e.target.value)}
            options={[
              { value: "day", label: "day" },
              { value: "week", label: "week" },
            ]}
          />
        </Specimen>
        <Specimen name="Help and error lines">
          <div className="kp-stack">
            <FieldHelp>
              Suggested: 100 XLM a day. The plan shows the rule before anything is sent.
            </FieldHelp>
            <FieldError>
              Give the most a payout rule lets through each period, or tick no limit.
            </FieldError>
          </div>
        </Specimen>
      </States>
    </PageSection>
  );
}

function ChoicesSection() {
  const [ok, setOk] = useState(false);
  const [by, setBy] = useState("passkey");
  return (
    <PageSection
      id="choices"
      title="Choices"
      lead="The whole row is the target, at least 44 px tall."
    >
      <States>
        <Specimen name="Checkbox">
          <Checkbox
            label="I have read the plan and create the treasury"
            checked={ok}
            onChange={(e) => setOk(e.target.checked)}
          />
          <Checkbox label="No limit" checked readOnly />
        </Specimen>
        <Specimen name="Checkbox, disabled with its reason">
          <Checkbox
            label="Keep the token for this tab only"
            disabled
            hint="Off: this browser does not let the page keep data."
          />
        </Specimen>
        <Specimen name="Radio group">
          <RadioGroup
            legend="Sign with"
            name="kp-by"
            value={by}
            onChange={setBy}
            options={[
              { value: "passkey", label: "A passkey on this device" },
              {
                value: "wallet",
                label: "A wallet",
                hint: "A Stellar wallet in this browser that is a signer of this treasury.",
              },
              {
                value: "paste",
                label: "A signature made elsewhere",
                disabled: true,
                hint: "Off on the example treasury.",
              },
            ]}
          />
        </Specimen>
      </States>
    </PageSection>
  );
}

function ResultsSection() {
  const toast = useToast();
  return (
    <PageSection
      id="results"
      title="Results and notifications"
      lead="Every result is said in place, under the control that started it. One that lands after you have moved on is also said in the corner, where it covers nothing you are working on."
    >
      <States>
        <Specimen name="Notice, each tone">
          <div className="kp-stack">
            <Notice tone="info" title="Read only">
              This is the example treasury; its passkeys were discarded.
            </Notice>
            <Notice tone="success" title="Proved">
              Every asset adds up to the balance the chain reports.
            </Notice>
            <Notice tone="warning" title="Not safe to fund yet">
              Setup rule 0 is still in place.
            </Notice>
            <Notice tone="error" title="The pool did not answer">
              Nothing was sent. Try again in a moment.
            </Notice>
          </div>
        </Specimen>
        <Specimen name="Notice, still working">
          <Notice tone="info" busy title="Reading the treasury">
            The pool and the chain are being read; the rest of the page is ready to use.
          </Notice>
        </Specimen>
        <Specimen name="Confirmation, success">
          <Confirmation
            tone="success"
            title="Your approval was added: 2 of 2"
            next={<>anyone may now carry it out with Send the payment.</>}
          />
        </Specimen>
        <Specimen name="Confirmation, failure">
          <Confirmation
            tone="error"
            title="Your passkey did not answer"
            next="press Approve again; nothing was signed or sent."
          />
        </Specimen>
        <Specimen name="Toast, each tone">
          <div className="kp-row">
            <Button
              press="line"
              size="s"
              onClick={() =>
                toast({
                  tone: "info",
                  title: "Reading again",
                  text: "The books are synced from the chain; this takes up to a minute.",
                })
              }
            >
              Info
            </Button>
            <Button
              press="line"
              size="s"
              onClick={() =>
                toast({
                  tone: "success",
                  title: `Paid ${PAID} XLM`,
                  text: "The payout landed on Stellar. See it in the treasury's books.",
                  action: <TextLink href={`/treasury/${EXAMPLE}`}>Open the books</TextLink>,
                })
              }
            >
              Success
            </Button>
            <Button
              press="line"
              size="s"
              onClick={() =>
                toast({
                  tone: "warning",
                  title: "The payout expires in 2 hours",
                  text: "It still needs 1 approval. Ask a signer to approve it.",
                })
              }
            >
              Warning
            </Button>
            <Button
              press="line"
              size="s"
              onClick={() =>
                toast({
                  tone: "error",
                  title: "The payment was not sent",
                  text: "Stellar refused it: the payout rule's limit is used up for today. Nothing was paid.",
                })
              }
            >
              Error
            </Button>
          </div>
          <Described>
            Info and success leave by themselves after 7 seconds, held while pointed at or focused;
            warning and error stay until dismissed.
          </Described>
        </Specimen>
        <Specimen name="Loading placeholder">
          <Placeholder label="Reading the treasury's proposals from the pool" />
        </Specimen>
        <Specimen name="Empty">
          <EmptyState
            title="No payouts yet"
            action={
              <ButtonLink href={`/propose/${EXAMPLE}`} press="line" size="s">
                Propose the first payout
              </ButtonLink>
            }
          >
            A payout is proposed here, approved by the signers, then paid once.
          </EmptyState>
        </Specimen>
      </States>
    </PageSection>
  );
}

function ValuesSection() {
  return (
    <PageSection
      id="values"
      title="Values"
      lead="Sums with their units, long ids by their ends, facts by name."
    >
      <States>
        <Specimen name="Amounts">
          <div className="kp-stack">
            <Amount value={PAID} unit="XLM" size="l" />
            <Amount value={PAID} unit="XLM" sign="out" />
            <Amount value={FUNDED} unit="XLM" sign="in" />
            <Amount value="1.5" unit="WALK" size="s" />
          </div>
        </Specimen>
        <Specimen name="Short ids with Copy">
          <div className="kp-stack">
            <ShortId
              value={PAYOUT.id}
              label="proposal id"
              head={8}
              tail={4}
              href={`/proposal/${PAYOUT.id}`}
            />
            <ShortId value={PAYEE} label="payee address" />
            <ShortId value={SAVED_LINE?.check ?? ""} label="passkey check" copy={false} head={30} />
          </div>
          <Described>
            Copy says "Copied" in place for a moment; where the browser refuses, it says to select
            the text instead.
          </Described>
        </Specimen>
        <Specimen name="Facts by name">
          <KeyValue
            items={[
              { key: "Pays", value: <ShortId value={PAYEE} label="payee address" copy={false} /> },
              { key: "Amount", value: <Amount value={PAID} unit="XLM" /> },
              { key: "Approvals", value: "2 of 2" },
              { key: "Books read through", value: `ledger ${books.body.throughLedger}` },
            ]}
          />
        </Specimen>
      </States>
    </PageSection>
  );
}

function ListsSection() {
  const rows = movements.body.items.map((m) => {
    const out = m.delta.startsWith("-");
    const unit = m.asset === "native" ? "XLM" : (m.asset.split(":")[0] ?? "");
    return {
      id: m.id,
      cells: {
        when: utc(m.closedAt),
        what: m.kind === "mint" ? "Issued to the treasury" : out ? "Paid" : "Received",
        who: m.counterparty ? (
          <ShortId value={m.counterparty} label="address" copy={false} />
        ) : (
          "the token's issuer"
        ),
        amount: (
          <Amount
            value={fromStroops(m.delta.replace("-", ""))}
            unit={unit}
            sign={out ? "out" : "in"}
            size="s"
          />
        ),
      },
    };
  });
  return (
    <PageSection
      id="lists"
      title="Lists and records"
      lead="Rows of one kind as a table that becomes blocks on a phone; what happened in order; who approved."
    >
      <Specimen name="Ledger: the example treasury's movements">
        <Ledger
          caption="Every movement, oldest first"
          columns={[
            { key: "when", label: "When" },
            { key: "what", label: "What" },
            { key: "who", label: "With" },
            { key: "amount", label: "Amount", end: true },
          ]}
          rows={rows}
          foot="Our books and Stellar's record agree: difference 0."
          footTone="good"
        />
      </Specimen>
      <States>
        <Specimen name="Ledger, empty">
          <Ledger
            caption="Proposals"
            columns={[{ key: "what", label: "What" }]}
            rows={[]}
            empty={
              <EmptyState title="No proposals in the pool">
                This account was made with the command line and never registered with the pool. Its
                payments are in its audit pack.
              </EmptyState>
            }
          />
        </Specimen>
        <Specimen name="Approval slots, done">
          <ApprovalSlots
            need={2}
            have={PAYOUT.approvals.map((a) => ({
              who: nameOf(a.data.approval.keyData),
              at: utc(a.createdAt),
            }))}
          />
        </Specimen>
        <Specimen name="Approval slots, waiting">
          <ApprovalSlots need={2} have={[]} />
        </Specimen>
        <Specimen name="Timeline, paid">
          <Timeline label="What happened to this payout" items={historyOf(PAYOUT.history)} />
        </Specimen>
        <Specimen name="Timeline, refused">
          <Timeline
            label="What happened to this payout"
            items={historyOf(refused.body.proposal.history)}
          />
        </Specimen>
        <Specimen name="Tabs">
          <Tabs
            label="The books"
            tabs={[
              {
                id: "statement",
                label: "Statement",
                panel: (
                  <p className="kp-said">
                    Opened at creation, {books.body.movements} movements, no gaps.
                  </p>
                ),
              },
              {
                id: "spending",
                label: "Spending by payee",
                panel: <p className="kp-said">Three payees, in XLM and WALK.</p>,
              },
              {
                id: "pack",
                label: "Audit pack",
                panel: <p className="kp-said">One file that anyone can check on Verify.</p>,
              },
            ]}
          />
        </Specimen>
      </States>
    </PageSection>
  );
}

function ConfirmSection() {
  const [typed, setTyped] = useState("");
  const code = PAYOUT.id.slice(0, 8);
  return (
    <PageSection
      id="confirm"
      title="Before signing"
      lead="What an action asks for, whether it can be undone, and the one button that does it."
    >
      <States>
        <Specimen name="What an action asks for">
          <Asks asks={["read", "passkey", "chain", "faucet"]} />
        </Specimen>
        <Specimen name="Confirm step, with a code">
          <ConfirmStep
            title={`Approve "${PAYOUT.label}"`}
            asks={["passkey"]}
            undo="You can withdraw your approval until the payout is carried out; after that it is paid and cannot be undone."
            facts={[
              { key: "Pays", value: <ShortId value={PAYEE} label="payee address" copy={false} /> },
              { key: "Amount", value: <Amount value={PAID} unit="XLM" /> },
            ]}
            code={{ value: code, typed, onType: setTyped }}
            action={
              <Button
                disabled={typed.trim() !== code}
                reason="Type the fingerprint shown above to continue."
              >
                Approve with your passkey <Arrow />
              </Button>
            }
          />
        </Specimen>
      </States>
    </PageSection>
  );
}

const DOC_GROUPS = [
  {
    id: "user",
    name: "User docs",
    tone: "amber" as const,
    items: [
      { href: "/docs/what-is-motion-carried", label: "What Motion Carried is" },
      { href: "/docs/verify", label: "Verify" },
    ],
  },
  {
    id: "developer",
    name: "Developer docs",
    tone: "blue" as const,
    items: [{ href: "/docs/fingerprint", label: "The fingerprint" }],
  },
];

function DocsPartsSection() {
  return (
    <PageSection
      id="docs"
      title="Docs parts"
      lead="What the docs are built from: the frame with its index and 'On this page', a topic's head, section, related cards and pager, the code block, the callout, the figure tile and the diagram frame."
    >
      <States>
        <Specimen name="Frame, head and section" wide>
          <div className="kp-docs">
            <DocsFrame
              embedded
              groups={DOC_GROUPS}
              current="/docs/verify"
              topicKey="kit"
              parts={[
                { id: "kit-a", title: "First part" },
                { id: "kit-b", title: "Second part" },
              ]}
            >
              <DocsHead
                label="User docs"
                tone="amber"
                title="A topic's head"
                lead="One plain line on what the topic is for."
              />
              <DocsSection id="kit-a" title="First part">
                <p>A section keeps the reading measure and the landing's rhythm.</p>
              </DocsSection>
              <DocsSection id="kit-b" title="Second part">
                <p>
                  <TextLink href="/docs/verify">A link inside text</TextLink>.
                </p>
              </DocsSection>
            </DocsFrame>
          </div>
        </Specimen>
        <Specimen name="Related topics and pager">
          <DocsRelated
            items={[
              {
                href: "/docs/verify",
                title: "Verify",
                lead: "Check a proposal or an audit pack on your own device.",
                group: "User docs",
              },
            ]}
          />
          <DocsPager
            prev={{ href: "/docs/verify", title: "Verify", lead: "" }}
            next={{ href: "/docs/fingerprint", title: "The fingerprint", lead: "" }}
          />
        </Specimen>
        <Specimen name="Table">
          <DocsTable label="Example table">
            <table>
              <caption>A table that scrolls inside its own box</caption>
              <thead>
                <tr>
                  <th scope="col">Part</th>
                  <th scope="col">May</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>Device</td>
                  <td>Sign with a passkey</td>
                </tr>
              </tbody>
            </table>
          </DocsTable>
        </Specimen>
        <Specimen name="Code block">
          <CodeBlock label="A command" code={"carried --help"} />
        </Specimen>
        <Specimen name="Callouts">
          <div className="kp-stack">
            <Callout tone="note">A note beside the text.</Callout>
            <Callout tone="limit">A limit that holds today.</Callout>
            <Callout tone="never">Something that never happens.</Callout>
          </div>
        </Specimen>
        <Specimen name="Stat">
          <StatRow label="Example figures">
            <Stat
              value="12"
              unit="prompts"
              label="Passkey prompts to make a treasury"
              tone="blue"
            />
            <Stat value="7" label="Steps of the guided walk" tone="green" />
          </StatRow>
        </Specimen>
        <Specimen name="Diagram">
          <Diagram
            title="Example figure"
            caption="The frame gives a drawing its caption, a text equivalent and its arrival."
            text="Two boxes, a device and Stellar, with an arrow from the first to the second."
            width={360}
            height={90}
          >
            <g className="dg-step" style={{ "--i": 0 } as CSSProperties} data-tone="blue">
              <rect className="dg-plate" x="10" y="14" width="120" height="50" />
              <rect className="dg-box" x="4" y="8" width="120" height="50" />
              <text className="dg-t" x="64" y="38" textAnchor="middle">
                Device
              </text>
            </g>
            <path className="dg-line dg-draw" pathLength={1} d="M130 33H224" />
            <g className="dg-step" style={{ "--i": 2 } as CSSProperties} data-tone="green">
              <rect className="dg-plate" x="236" y="14" width="120" height="50" />
              <rect className="dg-box" x="230" y="8" width="120" height="50" />
              <text className="dg-t" x="290" y="38" textAnchor="middle">
                Stellar
              </text>
            </g>
          </Diagram>
        </Specimen>
      </States>
    </PageSection>
  );
}

function OlderSection() {
  return (
    <PageSection
      id="older"
      title="Landing parts"
      lead="The parts the landing already uses, as the app pages will use them."
    >
      <States>
        <Specimen name="Card and stamp">
          <Card>
            <div className="kp-inside">
              <Stamp tone="success">Paid</Stamp>
              <p className="kp-said">
                {PAYOUT.label}, {PAID} XLM.
              </p>
            </div>
          </Card>
        </Specimen>
        <Specimen name="Disclosure">
          <Disclosure summary="How the fingerprint is made">
            <p className="kp-said">
              The fingerprint is the hash of the exact bytes each passkey signs: change one byte and
              it changes.
            </p>
          </Disclosure>
        </Specimen>
        <Specimen name="Index">
          <Index>
            <IndexRow href={`/treasury/${EXAMPLE}`} testId="kit-index-treasury">
              The example treasury
            </IndexRow>
            <IndexRow href="/verify" testId="kit-index-verify">
              Verify
            </IndexRow>
          </Index>
        </Specimen>
      </States>
    </PageSection>
  );
}
