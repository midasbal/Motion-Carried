import { canonicalJson, type Proposal, type ProposerProof } from "@motion-carried/core";

/**
 * The database a hosted pool had before schema versions: every table at its earlier shape,
 * `proposals` still carrying the `txs` and `approvals` columns an older build filled in. Written out
 * here, not produced by the migration, so a test of the migration starts from what is really there.
 */
export function deployedStatements(dialect: "sqlite" | "postgres"): string[] {
  const serial =
    dialect === "postgres" ? "bigserial primary key" : "integer primary key autoincrement";
  const big = dialect === "postgres" ? "bigint" : "integer";
  return [
    `create table proposals (
      id text primary key, network text not null, treasury text not null, creator text not null,
      status text not null, open integer not null, created_at ${big} not null, updated_at ${big} not null,
      version integer not null, proposal text not null, proof text not null, number integer,
      txs text not null default '', approvals integer not null default 0)`,
    `create table events (seq ${serial}, id text not null unique, network text not null, treasury text not null,
      proposal text not null, type text not null, at ${big} not null, data text not null)`,
    `create table webhooks (id text primary key, network text not null, treasury text not null, url text not null,
      digest text not null, fingerprint text not null, format text not null, events text not null,
      labels integer not null, secret text, status text not null, reason text,
      fail_streak integer not null default 0, created_at ${big} not null, last_at ${big}, last_ok integer,
      last_result text, host_key text not null default '', unique (network, treasury, digest))`,
    "create table webhook_proofs (key text primary key, expires_at bigint not null)",
    `create table deliveries (id ${serial}, webhook text not null, event text not null, status text not null,
      attempts integer not null default 0, next_at ${big} not null, last_at ${big}, last_result text)`,
    `create table books (network text not null, treasury text not null, kind text not null,
      from_ledger ${big} not null, at_creation integer not null, creation_tx text, registrant text,
      registered_at ${big} not null, through_ledger ${big} not null default 0, cursors text not null default '{}',
      gaps text not null default '[]', authority text not null default '[]',
      unknown_effects text not null default '[]', starts_at_creation integer,
      movements ${big} not null default 0, last_sync_at ${big} not null default 0, last_error text,
      cross_checks text not null default '[]', version integer not null default 1,
      primary key (network, treasury))`,
    `create table book_movements (network text not null, treasury text not null, id text not null,
      source text not null, ledger ${big} not null, closed_at ${big} not null, tx_hash text not null,
      asset text not null, delta text not null, kind text not null, counterparty text, muxed_id text,
      token text, folded integer, primary key (network, treasury, id))`,
  ];
}

export interface DeployedProposal {
  readonly proposal: Proposal;
  readonly proof: ProposerProof;
  readonly number: number;
  readonly txs: string;
}

/** The insert of one deployed proposal row: SQL with `?` placeholders and its values. */
export function deployedInsert(p: DeployedProposal): { sql: string; values: (string | number)[] } {
  const x = p.proposal;
  return {
    sql: "insert into proposals (id, network, treasury, creator, status, open, created_at, updated_at, version, proposal, proof, number, txs, approvals) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    values: [
      x.id,
      x.network,
      x.treasury,
      x.creator,
      x.status,
      x.status === "collecting" || x.status === "ready" ? 1 : 0,
      x.createdAt,
      x.createdAt,
      1,
      canonicalJson(x),
      canonicalJson(p.proof),
      p.number,
      p.txs,
      x.approvals.length,
    ],
  };
}
