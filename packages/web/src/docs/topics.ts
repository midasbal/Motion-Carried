/**
 * The docs' map: every topic, its group, its address (`/docs/<slug>`), the words the sidebar, the page
 * head and the link preview use, and the topics it points on to. The content of a topic is its own
 * module under `content/`; this file holds nothing but the list, so the sidebar, the routes, the page
 * titles and the tests all read the one place.
 */

export type DocGroup = "user" | "developer" | "next";

export interface TopicMeta {
  /** The address is `/docs/<slug>`. */
  readonly slug: string;
  readonly group: DocGroup;
  /** The name in the sidebar and the page's title. */
  readonly title: string;
  /** One plain line under the title. */
  readonly lead: string;
  /** The page's description for a search engine or a link preview. */
  readonly description: string;
  /** Slugs of the topics to offer at the end. */
  readonly related: readonly string[];
}

export const GROUPS: readonly {
  readonly id: DocGroup;
  readonly name: string;
  readonly tone: "blue" | "green" | "amber";
}[] = [
  { id: "user", name: "User docs", tone: "amber" },
  { id: "developer", name: "Developer docs", tone: "blue" },
  { id: "next", name: "What's next", tone: "green" },
];

export const TOPICS: readonly TopicMeta[] = [
  {
    slug: "what-is-motion-carried",
    group: "user",
    title: "What Motion Carried is",
    lead: "A shared treasury where each signer's own device checks a payout before approving it.",
    description:
      "What Motion Carried is, who it is for and what it does: shared treasuries on Stellar where every signer checks a payout on their own device before approving it.",
    related: ["make-a-treasury", "approve-a-payout", "safety"],
  },
  {
    slug: "make-a-treasury",
    group: "user",
    title: "Make your own treasury",
    lead: "Four passkeys, a spending rule and one press: a treasury that is safe to fund.",
    description:
      "How to make your own Motion Carried treasury on the Stellar test network: passkeys, the plan, the creation, funding with free test coins, and finishing one you started.",
    related: ["approve-a-payout", "rent", "safety"],
  },
  {
    slug: "approve-a-payout",
    group: "user",
    title: "Approve a payout",
    lead: "From a draft to a payment on Stellar, and what each signer sees on the way.",
    description:
      "How a payout moves from proposed to paid in Motion Carried: drafting, the checks, approving with a passkey and carrying it out.",
    related: ["standing-orders", "verify", "fingerprint"],
  },
  {
    slug: "standing-orders",
    group: "user",
    title: "Standing orders",
    lead: "A payment that repeats on a schedule, approved once; anyone may send each payment when it is due.",
    description:
      "How standing orders work in Motion Carried: a repeating payment approved once, sent by anyone when it is due, visible in the books, and cancelled by the signers.",
    related: ["approve-a-payout", "books-and-audit-packs", "contracts"],
  },
  {
    slug: "books-and-audit-packs",
    group: "user",
    title: "The books and audit packs",
    lead: "Every movement of money, proved against what Stellar reports, and a file you can check.",
    description:
      "How the Motion Carried books add up against Stellar's record, what an audit pack is, and how to check one yourself.",
    related: ["verify", "private-treasuries", "independent-checker"],
  },
  {
    slug: "verify",
    group: "user",
    title: "Verify",
    lead: "Check a proposal or an audit pack on your own device, with no account.",
    description:
      "How to use the Verify page: check a proposal id, a transaction or an audit pack on your own device and read what it says.",
    related: ["books-and-audit-packs", "fingerprint", "independent-checker"],
  },
  {
    slug: "private-treasuries",
    group: "user",
    title: "Private treasuries",
    lead: "Show a treasury's payouts and books only to people who hold a read token.",
    description:
      "How private treasuries work in Motion Carried: turning private reads on, read tokens, saving one in a browser, and revoking.",
    related: ["books-and-audit-packs", "pool-api", "safety"],
  },
  {
    slug: "rent",
    group: "user",
    title: "Rent",
    lead: "Stellar keeps each part of a contract only while its rent is paid. Anyone can pay it.",
    description:
      "What rent is on Stellar, how Motion Carried shows how long each part of a treasury lives, and how to extend or restore it.",
    related: ["make-a-treasury", "safety", "command-line"],
  },
  {
    slug: "safety",
    group: "user",
    title: "Safety and the test network",
    lead: "What is real, what is test only, what the product can never do and what it does not promise.",
    description:
      "What Motion Carried keeps safe and what it does not: the test network, free test coins, keys that never leave your device, and the limits you should know.",
    related: ["security-model", "private-treasuries", "whats-next"],
  },
  {
    slug: "questions",
    group: "user",
    title: "Questions",
    lead: "The short answers are on the first page; the longer ones are in these docs.",
    description:
      "Where to find answers about Motion Carried: the questions on the first page and the topic of these docs that answers each.",
    related: ["what-is-motion-carried", "safety", "whats-next"],
  },
  {
    slug: "architecture",
    group: "developer",
    title: "Architecture",
    lead: "The device, the pool, Stellar, the indexer and the independent checker, and what each may do.",
    description:
      "The architecture of Motion Carried: the device, the signature pool, Stellar, the books indexer and the independent Rust checker, and what each is trusted with.",
    related: ["fingerprint", "security-model", "pool-api"],
  },
  {
    slug: "fingerprint",
    group: "developer",
    title: "The fingerprint",
    lead: "How a proposal's id and the digest a signer approves are built from its bytes.",
    description:
      "How Motion Carried builds a proposal id and the digest a signer approves, from the proposal's own bytes.",
    related: ["independent-checker", "architecture", "verify"],
  },
  {
    slug: "contracts",
    group: "developer",
    title: "The contracts",
    lead: "Our two deployed contracts, their addresses and hashes, and the smart accounts they run on.",
    description:
      "The contracts Motion Carried deploys and relies on: the standing order policy, the batch contract, and OpenZeppelin's smart accounts, with addresses and code hashes.",
    related: ["standing-orders", "architecture", "run-it-yourself"],
  },
  {
    slug: "pool-api",
    group: "developer",
    title: "The pool's API",
    lead: "The endpoints of the signature pool, read tokens and webhooks, as openapi.json states them.",
    description:
      "The HTTP API of the Motion Carried signature pool: its endpoints, read tokens, and signed webhooks.",
    related: ["private-treasuries", "architecture", "command-line"],
  },
  {
    slug: "command-line",
    group: "developer",
    title: "The command line",
    lead: "Every capability that lives on the command line, with its exact commands.",
    description:
      "The Motion Carried command line: every capability that is command line only, with the exact commands.",
    related: ["run-it-yourself", "pool-api", "rent"],
  },
  {
    slug: "independent-checker",
    group: "developer",
    title: "The independent checker",
    lead: "A second implementation in Rust that recomputes what the first one says.",
    description:
      "The independent Rust checker of Motion Carried: what it recomputes, and how the web app runs it on your device as WebAssembly.",
    related: ["fingerprint", "verify", "security-model"],
  },
  {
    slug: "run-it-yourself",
    group: "developer",
    title: "Running it yourself",
    lead: "Clone it, build it and run the app and the pool on your own machine.",
    description:
      "How to run Motion Carried yourself: the repository's real commands to install, test, run the app and the pool, and build the web app.",
    related: ["command-line", "architecture", "pool-api"],
  },
  {
    slug: "security-model",
    group: "developer",
    title: "Security model",
    lead: "What each part trusts, and what no part ever holds.",
    description:
      "The Motion Carried security model: what the device, the pool, Stellar and the contracts are trusted with, and the keys and secrets that no part of the product ever holds.",
    related: ["architecture", "independent-checker", "safety"],
  },
  {
    slug: "whats-next",
    group: "next",
    title: "What's next",
    lead: "What we plan after the hackathon, what we would improve and the ideas we have.",
    description:
      "What comes after the hackathon for Motion Carried: what to improve, what the main network would need and the ideas ahead.",
    related: ["safety", "command-line", "contracts"],
  },
];

/** The topic for an address, or undefined when there is none. */
export function topicOf(slug: string): TopicMeta | undefined {
  return TOPICS.find((t) => t.slug === slug);
}

/** The first topic: where `/docs` goes. */
export const FIRST_TOPIC: TopicMeta = TOPICS[0] as TopicMeta;

export const docsPath = (slug: string): string => `/docs/${slug}`;

/** The topic before and after this one, in the sidebar's order. */
export function neighbours(slug: string): {
  readonly prev: TopicMeta | undefined;
  readonly next: TopicMeta | undefined;
} {
  const at = TOPICS.findIndex((t) => t.slug === slug);
  return { prev: at > 0 ? TOPICS[at - 1] : undefined, next: TOPICS[at + 1] };
}

/** The page title of a topic. */
export const titleOf = (t: TopicMeta): string => `${t.title}: Motion Carried docs`;
