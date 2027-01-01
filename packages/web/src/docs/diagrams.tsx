import type { CSSProperties, ReactNode } from "react";
import { Diagram } from "../design/kit/index.js";
import {
  BOOKS_DIFFERENCE,
  CHAIN_BALANCE,
  CLOSING_BALANCE,
  lumens,
  MOVEMENTS,
  OPENING_BALANCE,
  PROVED_THROUGH,
} from "../design/sections/facts.js";

/**
 * The docs' figures. Each is a component with no props; the topics place them where they belong.
 * They are drawn from the kit's drawing vocabulary (design/kit/diagram.css): boxes on plates, the ink
 * slip, ink lines, stamps and the handwriting note. Figures state only facts that hold until the
 * code changes.
 */

const turn = (i: number): CSSProperties => ({ "--i": i }) as CSSProperties;

/** A box on its plate: `tone` colours the plate, the text goes inside at (x + w / 2). */
function Plated({
  x,
  y,
  w,
  h,
  tone,
  turn: i,
  children,
}: {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly tone: "blue" | "green" | "amber" | "red";
  readonly turn: number;
  readonly children?: ReactNode;
}) {
  return (
    <g className="dg-step" style={turn(i)} data-tone={tone}>
      <rect className="dg-plate" x={x + 6} y={y + 6} width={w} height={h} rx="3" />
      <rect className="dg-box" x={x} y={y} width={w} height={h} rx="3" />
      {children}
    </g>
  );
}

/** A small arrow head at (x, y) pointing right. */
const Head = ({ x, y }: { readonly x: number; readonly y: number }) => (
  <path className="dg-head" d={`M${x} ${y}l-8 -5v10z`} />
);
/** A small arrow head at (x, y) pointing up. */
const HeadUp = ({ x, y }: { readonly x: number; readonly y: number }) => (
  <path className="dg-head" d={`M${x} ${y}l-5 8h10z`} />
);
/** A small arrow head at (x, y) pointing down. */
const HeadDown = ({ x, y }: { readonly x: number; readonly y: number }) => (
  <path className="dg-head" d={`M${x} ${y}l-5 -8h10z`} />
);

export function PayoutJourney() {
  return (
    <Diagram
      title="A payout's journey from proposed to paid"
      caption="A payout moves forward through three stages, and can stop instead in one of three ways."
      text="Three boxes in a row joined by arrows. First, Proposed: a signer drafts the payout and every signer's own device checks its bytes. An arrow labelled approve with a passkey leads to Approved: enough passkeys have approved to meet the treasury's rule. An arrow labelled carry out leads to Paid: the payout is carried out on Stellar and recorded in the books. Below, a note says it can stop instead, with three endings: Cancelled, when a signer cancels it; Expired, when it was not finished in time; and Refused, when it can no longer run as approved."
      width={720}
      height={330}
      testId="diagram-payout-journey"
    >
      <Plated x={8} y={12} w={176} h={96} tone="blue" turn={0}>
        <text className="dg-m" x={24} y={38}>
          Stage 1
        </text>
        <text className="dg-t" x={24} y={62} style={{ fontSize: "var(--t-title)" }}>
          Proposed
        </text>
        <text className="dg-t" data-size="s" data-muted="" x={24} y={84}>
          A signer drafts it
        </text>
        <text className="dg-t" data-size="s" data-muted="" x={24} y={100}>
          Every device checks it
        </text>
      </Plated>
      <path className="dg-line dg-draw" pathLength={1} style={turn(2)} d="M192 60H292" />
      <g className="dg-step" style={turn(2)}>
        <Head x={298} y={60} />
        <text className="dg-hand" x={244} y={44} textAnchor="middle">
          approve
        </text>
        <text className="dg-t" data-size="s" data-muted="" x={244} y={84} textAnchor="middle">
          with a passkey
        </text>
      </g>
      <Plated x={304} y={12} w={176} h={96} tone="amber" turn={3}>
        <text className="dg-m" x={320} y={38}>
          Stage 2
        </text>
        <text className="dg-t" x={320} y={62} style={{ fontSize: "var(--t-title)" }}>
          Approved
        </text>
        <text className="dg-t" data-size="s" data-muted="" x={320} y={84}>
          Enough passkeys agreed
        </text>
        <text className="dg-t" data-size="s" data-muted="" x={320} y={100}>
          The rule is met
        </text>
      </Plated>
      <path className="dg-line dg-draw" pathLength={1} style={turn(5)} d="M486 60H578" />
      <g className="dg-step" style={turn(5)}>
        <Head x={584} y={60} />
        <text className="dg-hand" x={532} y={44} textAnchor="middle">
          carry out
        </text>
        <text className="dg-t" data-size="s" data-muted="" x={532} y={84} textAnchor="middle">
          on Stellar
        </text>
      </g>
      <Plated x={592} y={12} w={120} h={96} tone="green" turn={6}>
        <text className="dg-m" x={606} y={38}>
          Stage 3
        </text>
        <text className="dg-t" x={606} y={62} style={{ fontSize: "var(--t-title)" }}>
          Paid
        </text>
        <text className="dg-t" data-size="s" data-muted="" x={606} y={84}>
          Recorded in
        </text>
        <text className="dg-t" data-size="s" data-muted="" x={606} y={100}>
          the books
        </text>
      </Plated>

      <path className="dg-dash dg-draw" pathLength={1} style={turn(8)} d="M103 128V168" />
      <path className="dg-dash dg-draw" pathLength={1} style={turn(8)} d="M353 128V168" />
      <g className="dg-step" style={turn(8)}>
        <HeadDown x={103} y={176} />
        <HeadDown x={353} y={176} />
      </g>
      <text className="dg-hand dg-step" style={turn(8)} x={8} y={158}>
        or it stops instead
      </text>

      <g className="dg-step" style={turn(9)} data-tone="red">
        <rect className="dg-stamp-edge" x={8} y={184} width={190} height={38} rx="3" />
        <text className="dg-stamp" x={103} y={208} textAnchor="middle">
          Cancelled
        </text>
        <text className="dg-t" data-size="s" data-muted="" x={8} y={246}>
          A signer cancels it
        </text>
      </g>
      <g className="dg-step" style={turn(10)} data-tone="amber">
        <rect className="dg-stamp-edge" x={258} y={184} width={190} height={38} rx="3" />
        <text className="dg-stamp" x={353} y={208} textAnchor="middle">
          Expired
        </text>
        <text className="dg-t" data-size="s" data-muted="" x={258} y={246}>
          It was not finished in time
        </text>
      </g>
      <g className="dg-step" style={turn(11)} data-tone="red">
        <rect className="dg-stamp-edge" x={508} y={184} width={204} height={38} rx="3" />
        <text className="dg-stamp" x={610} y={208} textAnchor="middle">
          Refused
        </text>
        <text className="dg-t" data-size="s" data-muted="" x={508} y={246}>
          It can no longer run as approved
        </text>
      </g>

      <g className="dg-step" style={turn(12)}>
        <rect className="dg-slip" x={8} y={272} width={704} height={46} rx="3" />
        <text className="dg-slip-t" x={24} y={300}>
          Before approving, each device rebuilds the payout from its raw data.
        </text>
      </g>
    </Diagram>
  );
}

/** One of the three parts of the trust map: a titled box on a plate with what it may do and, on the ink, what it never does. */
function Part({
  x,
  tone,
  turn: i,
  title,
  may,
  never,
}: {
  readonly x: number;
  readonly tone: "blue" | "green" | "amber";
  readonly turn: number;
  readonly title: string;
  readonly may: readonly string[];
  readonly never: readonly [string, string];
}) {
  const w = 170;
  return (
    <Plated x={x} y={20} w={w} h={176} tone={tone} turn={i}>
      <text className="dg-t" x={x + 16} y={50} style={{ fontSize: "var(--t-title)" }}>
        {title}
      </text>
      <text className="dg-m" x={x + 16} y={72}>
        It may
      </text>
      {may.map((line, n) => (
        <text key={line} className="dg-t" data-size="s" x={x + 16} y={92 + n * 18}>
          {line}
        </text>
      ))}
      <rect className="dg-slip" x={x + 8} y={148} width={w - 16} height={40} rx="2" />
      <text className="dg-slip-t" x={x + 16} y={165} style={{ fontSize: "var(--t-micro)" }}>
        {never[0]}
      </text>
      <text className="dg-slip-t" x={x + 16} y={180} style={{ fontSize: "var(--t-micro)" }}>
        {never[1]}
      </text>
    </Plated>
  );
}

export function TrustMap() {
  return (
    <Diagram
      title="Device, pool and Stellar"
      caption="Three parts, and what each may do. The device verifies everything the pool says; the pool never holds a key."
      text="Three boxes in a row: your device, the pool and Stellar. Your device may rebuild the payout, check it with the independent checker and sign with a passkey; its keys stay in the authenticator. The pool may store proposals and approvals, index the books and send notices; it holds no key and cannot approve. Stellar may hold the money, run the treasury's contracts and apply the account's rules; it moves money only as the rules allow. Arrows: the device sends the pool proposals and approvals; the pool sends the device lists, books and events, and the device trusts none of it without checking; the pool only reads from Stellar; the device reads from Stellar and sends it the signed payout."
      width={732}
      height={304}
      testId="diagram-trust-map"
    >
      <Part
        x={4}
        tone="blue"
        turn={0}
        title="Your device"
        may={["Rebuild the payout", "Check it twice", "Sign with a passkey"]}
        never={["Keys stay in the", "authenticator"]}
      />
      <Part
        x={281}
        tone="amber"
        turn={2}
        title="The pool"
        may={["Store proposals", "Index the books", "Send notices"]}
        never={["Holds no key.", "Cannot approve."]}
      />
      <Part
        x={558}
        tone="green"
        turn={4}
        title="Stellar"
        may={["Hold the money", "Run the contracts", "Apply the rules"]}
        never={["Moves money only", "by the rules"]}
      />

      <g className="dg-step" style={turn(6)}>
        <path className="dg-line" d="M180 76H273" />
        <Head x={279} y={76} />
        <text className="dg-t" data-size="s" data-muted="" x={227} y={52} textAnchor="middle">
          proposals and
        </text>
        <text className="dg-t" data-size="s" data-muted="" x={227} y={66} textAnchor="middle">
          approvals
        </text>
        <path className="dg-line" d="M277 130H186" />
        <path className="dg-head" d="M180 130l8 -5v10z" />
        <text className="dg-t" data-size="s" data-muted="" x={227} y={150} textAnchor="middle">
          lists, books
        </text>
        <text className="dg-t" data-size="s" data-muted="" x={227} y={164} textAnchor="middle">
          and events
        </text>
      </g>
      <g className="dg-step" style={turn(7)}>
        <path className="dg-line" d="M457 104H550" />
        <Head x={556} y={104} />
        <text className="dg-t" data-size="s" data-muted="" x={504} y={90} textAnchor="middle">
          reads only
        </text>
      </g>
      <text className="dg-hand dg-step" style={turn(8)} x={366} y={226} textAnchor="middle">
        the device trusts none of it unchecked
      </text>
      <path className="dg-dash dg-draw" pathLength={1} style={turn(9)} d="M89 204V262H643V212" />
      <g className="dg-step" style={turn(9)}>
        <HeadUp x={643} y={204} />
        <text className="dg-t" data-size="s" data-muted="" x={366} y={284} textAnchor="middle">
          reads, and the signed payout
        </text>
      </g>
    </Diagram>
  );
}

/** A plated box with a title and up to three muted lines. */
function Step({
  x,
  y,
  w,
  h = 80,
  tone,
  turn: i,
  title,
  lines,
}: {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h?: number;
  readonly tone: "blue" | "green" | "amber" | "red";
  readonly turn: number;
  readonly title: string;
  readonly lines: readonly string[];
}) {
  return (
    <Plated x={x} y={y} w={w} h={h} tone={tone} turn={i}>
      <text className="dg-t" x={x + 14} y={y + 28}>
        {title}
      </text>
      {lines.map((line, n) => (
        <text
          key={line}
          className="dg-t"
          data-size="s"
          data-muted=""
          x={x + 14}
          y={y + 48 + n * 16}
        >
          {line}
        </text>
      ))}
    </Plated>
  );
}

/**
 * How a smart treasury's proposal gives its two values (packages/core: accounts/digest.ts for the
 * digest, proposals/canonical.ts for the id): the digest is what a signer approves, the id names the
 * proposal and holds the digest.
 */
export function FingerprintBuild() {
  return (
    <Diagram
      title="How the fingerprint is built from a proposal's bytes"
      caption="One proposal gives two values: the digest a signer approves, and the id that names the proposal. The id holds the digest; the digest does not depend on the id."
      text="On the left, the proposal: payee, amount, network, treasury and expiry. Two lanes lead from it. In the top lane, the authorization entry gives the signature payload, which is the SHA-256 hash of the network, the nonce, the expiry and the call. Then the digest is the SHA-256 hash of the account, the rule ids and the payload. The digest is what a signer approves: it is the challenge the passkey signs. In the bottom lane, the fixed part of the proposal is written as canonical JSON with keys sorted and no spaces, and the proposal id is the SHA-256 hash of that, as hex. The fixed part holds the digest, shown by a dashed arrow from the digest down to the canonical JSON. Approvals, status and history are left out of the id."
      width={732}
      height={344}
      testId="diagram-fingerprint"
    >
      <Step
        x={4}
        y={118}
        w={140}
        h={110}
        tone="blue"
        turn={0}
        title="The proposal"
        lines={["payee, amount,", "network, treasury,", "expiry"]}
      />

      <path className="dg-line dg-draw" pathLength={1} style={turn(1)} d="M150 150H164V58H172" />
      <path className="dg-line dg-draw" pathLength={1} style={turn(1)} d="M150 196H164V292H172" />
      <g className="dg-step" style={turn(1)}>
        <Head x={178} y={58} />
        <Head x={178} y={292} />
      </g>

      <text className="dg-hand dg-step" style={turn(4)} x={404} y={14}>
        what a signer approves
      </text>
      <Step
        x={184}
        y={20}
        w={170}
        tone="amber"
        turn={2}
        title="Signature payload"
        lines={["SHA-256 of the network,", "nonce, expiry and call"]}
      />
      <path className="dg-line dg-draw" pathLength={1} style={turn(3)} d="M360 58H392" />
      <Head x={398} y={58} />
      <Step
        x={404}
        y={20}
        w={170}
        tone="amber"
        turn={4}
        title="The digest"
        lines={["SHA-256 of the account,", "rule ids and payload"]}
      />
      <path className="dg-line dg-draw" pathLength={1} style={turn(5)} d="M580 58H598" />
      <g className="dg-step" style={turn(5)} data-tone="green">
        <Head x={606} y={58} />
        <rect className="dg-stamp-edge" x={612} y={30} width={116} height={56} rx="3" />
        <text
          className="dg-stamp"
          x={670}
          y={54}
          textAnchor="middle"
          style={{ fontSize: "var(--t-micro)" }}
        >
          Passkey
        </text>
        <text
          className="dg-stamp"
          x={670}
          y={72}
          textAnchor="middle"
          style={{ fontSize: "var(--t-micro)" }}
        >
          challenge
        </text>
      </g>

      <path className="dg-dash dg-draw" pathLength={1} style={turn(6)} d="M489 108V172H269V232" />
      <g className="dg-step" style={turn(6)}>
        <HeadDown x={269} y={240} />
        <text className="dg-hand" x={500} y={166}>
          the id holds the digest
        </text>
      </g>

      <Step
        x={184}
        y={246}
        w={170}
        tone="blue"
        turn={7}
        title="Canonical JSON"
        lines={["the fixed part, keys", "sorted, no spaces"]}
      />
      <path className="dg-line dg-draw" pathLength={1} style={turn(8)} d="M360 286H392" />
      <Head x={398} y={286} />
      <Step
        x={404}
        y={246}
        w={170}
        tone="blue"
        turn={9}
        title="The proposal id"
        lines={["SHA-256 of that,", "written as hex"]}
      />
      <g className="dg-step" style={turn(10)}>
        <rect className="dg-dash" x={596} y={250} width={132} height={76} rx="3" />
        <text className="dg-t" data-size="s" data-muted="" x={610} y={272}>
          Left out of it:
        </text>
        <text className="dg-t" data-size="s" data-muted="" x={610} y={290}>
          approvals,
        </text>
        <text className="dg-t" data-size="s" data-muted="" x={610} y={306}>
          status, history
        </text>
      </g>
    </Diagram>
  );
}

/**
 * The books of the example treasury against Stellar's own record: every figure is the page's own
 * (design/sections/facts.ts, a test holds them to the recorded audit pack), so the drawing can never
 * show a number the record does not hold.
 */
export function BooksAddUp() {
  const sign = (d: bigint): string => (d < 0n ? "-" : "+");
  const rows = [
    { key: "opening", what: "Opening balance", op: "", amount: lumens(OPENING_BALANCE) },
    ...MOVEMENTS.map((m) => ({
      key: `${m.what}:${m.delta}`,
      what: m.what,
      op: sign(m.delta),
      amount: lumens(m.delta < 0n ? -m.delta : m.delta),
    })),
  ];
  const top = 76;
  const step = 30;
  const ruleY = top + step * rows.length - 4;
  const height = ruleY + 24 + 44;
  const closing = lumens(CLOSING_BALANCE);
  const chain = lumens(CHAIN_BALANCE);
  const ledger = PROVED_THROUGH.toLocaleString("en-US");
  const moves = MOVEMENTS.map(
    (m) => `${m.what}, ${sign(m.delta)}${lumens(m.delta < 0n ? -m.delta : m.delta)}`,
  ).join("; ");
  return (
    <Diagram
      title="How the books add up against Stellar's record"
      caption={`The example treasury's books, added up from where they started, against the balance the chain itself reported at ledger ${ledger}.`}
      text={`Two boxes joined by an equals sign. On the left, Our books: opening balance ${lumens(OPENING_BALANCE)}; then the movements, ${moves}; the closing balance is ${closing} XLM. On the right, Stellar's own record: the balance the chain reported at ledger ${ledger} is ${chain} XLM. Between them a stamp says the difference is ${lumens(BOOKS_DIFFERENCE)}.`}
      width={720}
      height={height}
      testId="diagram-books"
    >
      <Plated x={8} y={12} w={392} h={height - 40} tone="green" turn={0}>
        <text className="dg-m" x={26} y={44}>
          Our books
        </text>
        <text className="dg-t" data-size="s" data-muted="" x={26} y={62}>
          Added up from the movements, XLM
        </text>
        {rows.map((r, i) => (
          <g key={r.key} className="dg-step" style={turn(1 + i)}>
            <text className="dg-t" x={26} y={top + step * i + 14}>
              {r.op === "" ? r.what : `${r.op}  ${r.what}`}
            </text>
            <text
              className="dg-m"
              x={384}
              y={top + step * i + 14}
              textAnchor="end"
              style={{ fontSize: "var(--t-fine)", textTransform: "none" }}
            >
              {r.amount}
            </text>
          </g>
        ))}
        <path className="dg-line dg-draw" pathLength={1} style={turn(6)} d={`M26 ${ruleY}H384`} />
        <g className="dg-step" style={turn(7)}>
          <text className="dg-t" x={26} y={ruleY + 24} style={{ fontSize: "var(--t-title)" }}>
            Closing balance
          </text>
          <text
            className="dg-m"
            x={384}
            y={ruleY + 24}
            textAnchor="end"
            style={{ fontSize: "var(--t-ui-s)", textTransform: "none" }}
          >
            {closing}
          </text>
        </g>
      </Plated>

      <g className="dg-step" style={turn(8)} data-tone="green">
        <text className="dg-fig" x={430} y={height / 2 - 6} textAnchor="middle">
          =
        </text>
        <rect className="dg-stamp-edge" x={411} y={height / 2 + 6} width={38} height={26} rx="3" />
        <text
          className="dg-stamp"
          x={430}
          y={height / 2 + 24}
          textAnchor="middle"
          style={{ fontSize: "var(--t-micro)" }}
        >
          {lumens(BOOKS_DIFFERENCE)}
        </text>
      </g>

      <Plated x={460} y={12} w={252} h={height - 40} tone="blue" turn={9}>
        <text className="dg-m" x={478} y={44}>
          Stellar's own record
        </text>
        <text className="dg-t" data-size="s" data-muted="" x={478} y={62}>
          Balance at ledger {ledger}
        </text>
        <text className="dg-fig" x={478} y={top + 40} style={{ fontSize: "var(--t-h3)" }}>
          {chain}
        </text>
        <text className="dg-t" data-size="s" data-muted="" x={478} y={top + 62}>
          XLM
        </text>
        <text className="dg-hand" x={478} y={top + 116}>
          anyone can read it
        </text>
        <text className="dg-hand" x={478} y={top + 142}>
          without trusting us
        </text>
      </Plated>
    </Diagram>
  );
}
