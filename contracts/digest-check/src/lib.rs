//! A second implementation of what a smart-account signer approves, written against the official
//! XDR types (`stellar-xdr`) and nothing hand-rolled: every structure is built as a typed value and
//! serialized by the crate, then hashed.
//!
//! Two computations:
//!  * `digest`: sha256 of the XDR of the AuthDigestPreimage, the struct
//!    `{ account, context_rule_ids, signature_payload }` the account's `auth_digest` hashes;
//!  * `payload_of_entry`: the signature payload the network derives from an unsigned authorization
//!    entry, its expiry and the network passphrase (the HashIdPreimage the host hashes).
//!
//! Nothing is taken from a recorded field when the signed entry itself says it: the account and
//! the expiry ledger are read out of the entry's credentials and reported, and the number of rule
//! ids must equal the number of authorization contexts the entry's call tree has. The rule ids
//! themselves are not in an unsigned entry (the signers choose them), so they stay an input.
//!
//!
//! It also reads what is paid, from the same signed bytes: the token, the payee and the amount of
//! every token transfer and batch payout in a smart entry's call tree, and of every payment and
//! account creation in a classic transaction. The TypeScript decode, the sentences a person reads,
//! is compared with this list.
//!
//! It reads what a signature changes about the treasury itself too (`gov.rs`): every call of a smart
//! entry that is not a payment, and every operation of a classic transaction that is not a payment or
//! an account creation. A call, contract or argument shape it does not know is reported as not read,
//! never as agreement.
//!
//! What this does not cover: how an amount reads in a token's decimals, the calls and operations
//! `gov.rs` reports as not read, and that the account contract itself computes the same digest (a
//! read-only simulation of `auth_digest` checks that separately).

pub mod gov;
#[cfg(target_arch = "wasm32")]
mod wasm;

use sha2::{Digest, Sha256};
use stellar_xdr::{
    Asset, Hash, HashIdPreimage, HashIdPreimageSorobanAuthorization,
    HashIdPreimageSorobanAuthorizationWithAddress, Limits, OperationBody, ReadXdr, ScAddress,
    ScMap, ScMapEntry, ScSymbol, ScVal, SorobanAuthorizationEntry, SorobanAuthorizedFunction,
    SorobanAuthorizedInvocation, SorobanCredentials, TransactionEnvelope,
    TransactionSignaturePayload, TransactionSignaturePayloadTaggedTransaction, WriteXdr,
};

pub type Error = String;

/// Bounds for every XDR read here: the entry and the envelope come from a proposal, which anyone
/// who can post to a pool wrote, so nothing is parsed without a depth and a length limit.
pub(crate) fn limits() -> Limits {
    Limits {
        depth: 128,
        len: 1 << 20,
    }
}

/// The longest request line this program answers.
const MAX_LINE: usize = 1 << 21;

/// A stamp of the source this binary was built from: sha256 of `lib.rs`, `gov.rs`, `main.rs` then `wasm.rs`, embedded at
/// build time. The caller computes the same hash over the files it sees and refuses a binary whose
/// stamp differs, so a checker built before the last change is never mistaken for the current one.
pub fn source_stamp() -> String {
    let mut h = Sha256::new();
    h.update(include_str!("lib.rs").as_bytes());
    h.update(include_str!("gov.rs").as_bytes());
    h.update(include_str!("main.rs").as_bytes());
    h.update(include_str!("wasm.rs").as_bytes());
    hex::encode(h.finalize())
}

fn sha256(data: &[u8]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(data);
    h.finalize().into()
}

fn symbol(name: &str) -> Result<ScVal, Error> {
    let s: ScSymbol = name
        .try_into()
        .map_err(|e| format!("symbol {name}: {e:?}"))?;
    Ok(ScVal::Symbol(s))
}

/// The preimage value every signer approves, as a typed `ScVal` map. Keys are in the order Soroban
/// requires for maps (sorted by symbol), which is the alphabetical order of the three field names.
pub fn auth_digest_preimage(
    account: &ScAddress,
    rule_ids: &[u32],
    signature_payload: &[u8; 32],
) -> Result<ScVal, Error> {
    let ids: Vec<ScVal> = rule_ids.iter().map(|i| ScVal::U32(*i)).collect();
    let ids = ScVal::Vec(Some(
        ids.try_into().map_err(|e| format!("rule ids: {e:?}"))?,
    ));
    let payload = ScVal::Bytes(
        signature_payload
            .to_vec()
            .try_into()
            .map_err(|e| format!("payload: {e:?}"))?,
    );
    let entries = vec![
        ScMapEntry {
            key: symbol("account")?,
            val: ScVal::Address(account.clone()),
        },
        ScMapEntry {
            key: symbol("context_rule_ids")?,
            val: ids,
        },
        ScMapEntry {
            key: symbol("signature_payload")?,
            val: payload,
        },
    ];
    Ok(ScVal::Map(Some(ScMap(
        entries.try_into().map_err(|e| format!("map: {e:?}"))?,
    ))))
}

/// sha256 of the XDR of the preimage: the digest the account compares every signature against.
pub fn digest(
    account: &ScAddress,
    rule_ids: &[u32],
    signature_payload: &[u8; 32],
) -> Result<[u8; 32], Error> {
    let v = auth_digest_preimage(account, rule_ids, signature_payload)?;
    let xdr = v.to_xdr(limits()).map_err(|e| format!("xdr: {e}"))?;
    Ok(sha256(&xdr))
}

/// What an unsigned account authorization entry says about itself.
pub struct EntryFacts {
    pub payload: [u8; 32],
    /// The account the entry authorizes for, from its credentials.
    pub account: ScAddress,
    /// The ledger the entry's signatures expire at, from its credentials.
    pub expiry_ledger: u32,
    /// How many authorization contexts the call tree has: the root and every sub-invocation.
    pub contexts: usize,
}

fn count_contexts(inv: &SorobanAuthorizedInvocation) -> usize {
    1 + inv
        .sub_invocations
        .iter()
        .map(count_contexts)
        .sum::<usize>()
}

/// Read an unsigned authorization entry and compute the signature payload the network derives from
/// it and the network passphrase. Address credentials hash the plain preimage; address-bound (v2)
/// credentials also bind the address. The expiry is the one in the entry.
pub fn facts_of_entry(
    entry_xdr_base64: &str,
    network_passphrase: &str,
) -> Result<EntryFacts, Error> {
    let entry = SorobanAuthorizationEntry::from_xdr_base64(entry_xdr_base64, limits())
        .map_err(|e| format!("entry: {e}"))?;
    let network_id = Hash(sha256(network_passphrase.as_bytes()));
    let (preimage, account, expiry_ledger) = match &entry.credentials {
        SorobanCredentials::Address(c) => (
            HashIdPreimage::SorobanAuthorization(HashIdPreimageSorobanAuthorization {
                network_id,
                nonce: c.nonce,
                signature_expiration_ledger: c.signature_expiration_ledger,
                invocation: entry.root_invocation.clone(),
            }),
            c.address.clone(),
            c.signature_expiration_ledger,
        ),
        SorobanCredentials::AddressV2(c) => (
            HashIdPreimage::SorobanAuthorizationWithAddress(
                HashIdPreimageSorobanAuthorizationWithAddress {
                    network_id,
                    nonce: c.nonce,
                    signature_expiration_ledger: c.signature_expiration_ledger,
                    address: c.address.clone(),
                    invocation: entry.root_invocation.clone(),
                },
            ),
            c.address.clone(),
            c.signature_expiration_ledger,
        ),
        SorobanCredentials::SourceAccount => {
            return Err("source-account credentials carry no payload".into())
        }
        SorobanCredentials::AddressWithDelegates(_) => {
            return Err("an account entry never carries delegated credentials".into())
        }
    };
    let xdr = preimage.to_xdr(limits()).map_err(|e| format!("xdr: {e}"))?;
    Ok(EntryFacts {
        payload: sha256(&xdr),
        account,
        expiry_ledger,
        contexts: count_contexts(&entry.root_invocation),
    })
}

/// The signature payload the network computes for an unsigned authorization entry.
pub fn payload_of_entry(
    entry_xdr_base64: &str,
    network_passphrase: &str,
) -> Result<[u8; 32], Error> {
    Ok(facts_of_entry(entry_xdr_base64, network_passphrase)?.payload)
}

/// The hash every signer of a classic transaction signs: sha256 of the network id, the envelope
/// type tag and the transaction body, as the official signature-payload type serializes them.
pub fn classic_hash(
    envelope_xdr_base64: &str,
    network_passphrase: &str,
) -> Result<[u8; 32], Error> {
    let env = TransactionEnvelope::from_xdr_base64(envelope_xdr_base64, limits())
        .map_err(|e| format!("envelope: {e}"))?;
    let tagged = match env {
        TransactionEnvelope::Tx(v1) => TransactionSignaturePayloadTaggedTransaction::Tx(v1.tx),
        TransactionEnvelope::TxFeeBump(f) => {
            TransactionSignaturePayloadTaggedTransaction::TxFeeBump(f.tx)
        }
        TransactionEnvelope::TxV0(_) => return Err("version 0 envelopes are not used".into()),
    };
    let payload = TransactionSignaturePayload {
        network_id: Hash(sha256(network_passphrase.as_bytes())),
        tagged_transaction: tagged,
    };
    let xdr = payload.to_xdr(limits()).map_err(|e| format!("xdr: {e}"))?;
    Ok(sha256(&xdr))
}

/// One thing paid: the token (a contract address, `native`, or `CODE:ISSUER`), who receives it and
/// the amount in base units. A part that is not the kind of value it should be is `?`.
#[derive(Debug, PartialEq, Eq)]
pub struct Paid {
    pub token: String,
    pub payee: String,
    pub amount: String,
}

const UNREADABLE: &str = "?";

fn address_text(v: Option<&ScVal>) -> String {
    match v {
        Some(ScVal::Address(a)) => a.to_string(),
        _ => UNREADABLE.into(),
    }
}

fn amount_text(v: Option<&ScVal>) -> String {
    match v {
        Some(ScVal::I128(p)) => ((i128::from(p.hi) << 64) | i128::from(p.lo)).to_string(),
        Some(ScVal::U128(p)) => ((u128::from(p.hi) << 64) | u128::from(p.lo)).to_string(),
        Some(ScVal::I64(n)) => n.to_string(),
        Some(ScVal::U64(n)) => n.to_string(),
        _ => UNREADABLE.into(),
    }
}

/// A contract call of the tree: the contract, the function and its arguments.
pub(crate) fn call(inv: &SorobanAuthorizedInvocation) -> Option<(String, String, &[ScVal])> {
    match &inv.function {
        SorobanAuthorizedFunction::ContractFn(c) => Some((
            c.contract_address.to_string(),
            String::from_utf8_lossy(c.function_name.0.as_slice()).into_owned(),
            c.args.as_slice(),
        )),
        _ => None,
    }
}

fn field<'a>(entry: &'a ScVal, name: &str) -> Option<&'a ScVal> {
    let ScVal::Map(Some(map)) = entry else {
        return None;
    };
    map.0
        .iter()
        .find(|e| matches!(&e.key, ScVal::Symbol(s) if s.0.as_slice() == name.as_bytes()))
        .map(|e| &e.val)
}

/// The payment list a batch call declares.
fn declared(v: &ScVal, token: &str) -> Vec<Paid> {
    match v {
        ScVal::Vec(Some(list)) => list
            .0
            .iter()
            .map(|p| Paid {
                token: token.to_string(),
                payee: address_text(field(p, "to")),
                amount: amount_text(field(p, "amount")),
            })
            .collect(),
        _ => vec![Paid {
            token: token.to_string(),
            payee: UNREADABLE.into(),
            amount: UNREADABLE.into(),
        }],
    }
}

/// Walk the call tree in order. A call of the account on itself pays nothing by itself. A batch
/// call is read from its list; the transfers under it are added only when they are not that list,
/// so nothing the account would authorize goes unreported.
fn walk(inv: &SorobanAuthorizedInvocation, account: &str, out: &mut Vec<Paid>) {
    if let Some((contract, function, args)) = call(inv) {
        if contract != account {
            if function == "transfer" && args.len() == 3 {
                out.push(Paid {
                    token: contract.clone(),
                    payee: address_text(args.get(1)),
                    amount: amount_text(args.get(2)),
                });
            }
            if function == "batch_transfer" && args.len() == 3 {
                let token = address_text(args.first());
                let list = declared(&args[2], &token);
                let authorized = inv.sub_invocations.iter().map(|child| match call(child) {
                    Some((c, f, a)) if f == "transfer" && a.len() == 3 => Some((
                        address_text(a.first()),
                        Paid {
                            token: c,
                            payee: address_text(a.get(1)),
                            amount: amount_text(a.get(2)),
                        },
                    )),
                    _ => None,
                });
                let matches = inv.sub_invocations.len() == list.len()
                    && authorized
                        .zip(list.iter())
                        .all(|(a, d)| matches!(a, Some((from, p)) if from == account && p == *d));
                out.extend(list);
                if matches {
                    return;
                }
            }
        }
    }
    for child in inv.sub_invocations.iter() {
        walk(child, account, out);
    }
}

/// What a smart account's authorization entry pays.
pub fn paid_by_entry(entry_xdr_base64: &str) -> Result<Vec<Paid>, Error> {
    let entry = SorobanAuthorizationEntry::from_xdr_base64(entry_xdr_base64, limits())
        .map_err(|e| format!("entry: {e}"))?;
    let account = match &entry.credentials {
        SorobanCredentials::Address(c) => c.address.to_string(),
        SorobanCredentials::AddressV2(c) => c.address.to_string(),
        _ => return Err("these credentials name no account".into()),
    };
    let mut out = Vec::new();
    walk(&entry.root_invocation, &account, &mut out);
    Ok(out)
}

/// What an order-shaped rule change in an entry's call tree says, read from the bytes: one item for
/// every `add_context_rule` of the account whose policies carry a standing order's five install
/// fields, one for every `remove_context_rule`. This does not know which code a policy runs; it reads
/// the shape, which is what the TypeScript decode reads first, and the two must agree on it.
///
/// Items are joined with `;`, fields with `|`:
///   add|<name hex>|<policy>|<payee>|<amount>|<period seconds>|<payments>|<first due>|<ends at ledger or ->
///   unreadable|<policy>    a policy whose parameters name a payee but are not exactly the five fields
///   remove|<rule id or ?>
const ORDER_FIELDS: [&str; 5] = ["amount", "first_due", "payee", "payments", "period_seconds"];

fn order_symbol(v: &ScVal) -> Option<String> {
    match v {
        ScVal::Symbol(s) => Some(String::from_utf8_lossy(s.0.as_slice()).into_owned()),
        _ => None,
    }
}

/// The fields of an order's install parameters, if they are exactly the five, each of its type.
fn order_params(v: &ScVal) -> Option<[String; 5]> {
    let ScVal::Map(Some(map)) = v else {
        return None;
    };
    if map.0.len() != ORDER_FIELDS.len() {
        return None;
    }
    let mut out: [Option<String>; 5] = Default::default();
    for e in map.0.iter() {
        let key = order_symbol(&e.key)?;
        let at = ORDER_FIELDS.iter().position(|k| *k == key)?;
        if out[at].is_some() {
            return None;
        }
        out[at] = Some(match (&key[..], &e.val) {
            ("amount", ScVal::I128(p)) => ((i128::from(p.hi) << 64) | i128::from(p.lo)).to_string(),
            ("first_due", ScVal::U64(n)) | ("period_seconds", ScVal::U64(n)) => n.to_string(),
            ("payments", ScVal::U32(n)) => n.to_string(),
            ("payee", ScVal::Address(a)) => a.to_string(),
            _ => return None,
        });
    }
    let [Some(amount), Some(first_due), Some(payee), Some(payments), Some(period)] = out else {
        return None;
    };
    Some([amount, first_due, payee, payments, period])
}

fn names_a_payee(v: &ScVal) -> bool {
    matches!(v, ScVal::Map(Some(m)) if m.0.iter().any(|e| order_symbol(&e.key).as_deref() == Some("payee")))
}

fn order_items(inv: &SorobanAuthorizedInvocation, account: &str, out: &mut Vec<String>) {
    if let Some((contract, function, args)) = call(inv) {
        if contract == account && function == "add_context_rule" && args.len() == 5 {
            let name = match &args[1] {
                ScVal::String(s) => hex::encode(s.0.as_slice()),
                _ => UNREADABLE.into(),
            };
            let ends = match &args[2] {
                ScVal::Void => "-".to_string(),
                ScVal::U32(n) => n.to_string(),
                _ => UNREADABLE.into(),
            };
            if let ScVal::Map(Some(policies)) = &args[4] {
                for e in policies.0.iter() {
                    let policy = address_text(Some(&e.key));
                    if let Some([amount, first_due, payee, payments, period]) = order_params(&e.val)
                    {
                        out.push(format!(
                            "add|{name}|{policy}|{payee}|{amount}|{period}|{payments}|{first_due}|{ends}"
                        ));
                    } else if names_a_payee(&e.val) {
                        out.push(format!("unreadable|{policy}"));
                    }
                }
            }
        } else if contract == account && function == "remove_context_rule" && args.len() == 1 {
            out.push(match &args[0] {
                ScVal::U32(n) => format!("remove|{n}"),
                _ => format!("remove|{UNREADABLE}"),
            });
        }
    }
    for child in inv.sub_invocations.iter() {
        order_items(child, account, out);
    }
}

/// The order-shaped rule changes of an authorization entry, in the form described above; `-` for none.
pub fn orders_by_entry(entry_xdr_base64: &str) -> Result<String, Error> {
    let entry = SorobanAuthorizationEntry::from_xdr_base64(entry_xdr_base64, limits())
        .map_err(|e| format!("entry: {e}"))?;
    let account = match &entry.credentials {
        SorobanCredentials::Address(c) => c.address.to_string(),
        SorobanCredentials::AddressV2(c) => c.address.to_string(),
        _ => return Err("these credentials name no account".into()),
    };
    let mut out = Vec::new();
    order_items(&entry.root_invocation, &account, &mut out);
    Ok(if out.is_empty() {
        "-".into()
    } else {
        out.join(";")
    })
}

fn asset_text(asset: &Asset) -> String {
    let coded = |code: &[u8], issuer: String| {
        let end = code.iter().position(|b| *b == 0).unwrap_or(code.len());
        format!("{}:{issuer}", String::from_utf8_lossy(&code[..end]))
    };
    match asset {
        Asset::Native => "native".into(),
        Asset::CreditAlphanum4(a) => coded(&a.asset_code.0, a.issuer.to_string()),
        Asset::CreditAlphanum12(a) => coded(&a.asset_code.0, a.issuer.to_string()),
    }
}

/// What a classic transaction pays: its payments and the accounts it creates, in order.
pub fn paid_by_transaction(envelope_xdr_base64: &str) -> Result<Vec<Paid>, Error> {
    let env = TransactionEnvelope::from_xdr_base64(envelope_xdr_base64, limits())
        .map_err(|e| format!("envelope: {e}"))?;
    let TransactionEnvelope::Tx(v1) = env else {
        return Err("only a version 1 transaction is read".into());
    };
    Ok(v1
        .tx
        .operations
        .iter()
        .filter_map(|op| match &op.body {
            OperationBody::Payment(p) => Some(Paid {
                token: asset_text(&p.asset),
                payee: p.destination.to_string(),
                amount: p.amount.to_string(),
            }),
            OperationBody::CreateAccount(c) => Some(Paid {
                token: "native".into(),
                payee: c.destination.to_string(),
                amount: c.starting_balance.to_string(),
            }),
            _ => None,
        })
        .collect())
}

/// `token|payee|amount` for each, joined with `;`, or `-` for none.
fn paid_line(paid: &[Paid]) -> String {
    if paid.is_empty() {
        return "-".into();
    }
    paid.iter()
        .map(|p| format!("{}|{}|{}", p.token, p.payee, p.amount))
        .collect::<Vec<_>>()
        .join(";")
}

pub fn parse_address(text: &str) -> Result<ScAddress, Error> {
    text.parse::<ScAddress>()
        .map_err(|e| format!("address {text}: {e}"))
}

pub fn parse_ids(text: &str) -> Result<Vec<u32>, Error> {
    if text == "-" {
        return Ok(vec![]);
    }
    text.split(',')
        .map(|t| t.parse::<u32>().map_err(|e| format!("rule id {t}: {e}")))
        .collect()
}

pub fn parse_payload(text: &str) -> Result<[u8; 32], Error> {
    let b = hex::decode(text).map_err(|e| format!("payload hex: {e}"))?;
    b.try_into()
        .map_err(|_| "the payload must be 32 bytes".to_string())
}

fn pass_of(pass_hex: &str) -> Result<String, Error> {
    String::from_utf8(hex::decode(pass_hex).map_err(|e| format!("passphrase hex: {e}"))?)
        .map_err(|e| format!("passphrase: {e}"))
}

/// One request line in, one answer line out. Fields are separated by single spaces.
///
///   version                                              -> <source stamp hex>
///   digest <account> <ids|-> <payloadHex>                -> <digestHex>
///   entry <passphraseHex> <ids|-> <entryB64>             -> <payloadHex> <digestHex> <account> <expiry> <contexts>
///   classic <passphraseHex> <envelopeB64>                -> <txHashHex>
///   paid-entry <entryB64>                                -> <token|payee|amount;...> or -
///   paid-classic <envelopeB64>                           -> <token|payee|amount;...> or -
///   orders-entry <entryB64>                              -> the standing order rule changes (see `orders_by_entry`) or -
///   governance-entry <entryB64>                          -> every call that is not a payment, one item each (see `gov.rs`) or -
///   governance-classic <envelopeB64>                     -> every operation that is not a payment or an account creation or -
///
/// For `entry` the account and the expiry are read from the entry, not given; the answer reports
/// them so the caller compares them with what it recorded. The rule ids must be as many as the
/// entry's authorization contexts.
pub fn answer(line: &str) -> Result<String, Error> {
    if line.len() > MAX_LINE {
        return Err("the request is too long".into());
    }
    let f: Vec<&str> = line.split(' ').collect();
    match f.as_slice() {
        ["version"] => Ok(source_stamp()),
        ["digest", account, ids, payload] => {
            let d = digest(
                &parse_address(account)?,
                &parse_ids(ids)?,
                &parse_payload(payload)?,
            )?;
            Ok(hex::encode(d))
        }
        ["entry", pass_hex, ids, entry] => {
            let facts = facts_of_entry(entry, &pass_of(pass_hex)?)?;
            let ids = parse_ids(ids)?;
            if ids.len() != facts.contexts {
                return Err(format!(
                    "the entry has {} authorization contexts but {} rule ids were given",
                    facts.contexts,
                    ids.len()
                ));
            }
            let d = digest(&facts.account, &ids, &facts.payload)?;
            Ok(format!(
                "{} {} {} {} {}",
                hex::encode(facts.payload),
                hex::encode(d),
                facts.account,
                facts.expiry_ledger,
                facts.contexts
            ))
        }
        ["classic", pass_hex, envelope] => {
            Ok(hex::encode(classic_hash(envelope, &pass_of(pass_hex)?)?))
        }
        ["paid-entry", entry] => Ok(paid_line(&paid_by_entry(entry)?)),
        ["paid-classic", envelope] => Ok(paid_line(&paid_by_transaction(envelope)?)),
        ["orders-entry", entry] => orders_by_entry(entry),
        ["governance-entry", entry] => gov::governance_by_entry(entry),
        ["governance-classic", envelope] => gov::governance_by_transaction(envelope),
        _ => Err("unknown request".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ACCOUNT: &str = "CAAVTMCBXEIBPR64EAASKFXERVPYFZA2JYP5A3BG6PESWEFUJX5IHKN4";

    #[test]
    fn digest_depends_on_every_input() {
        let a = parse_address(ACCOUNT).unwrap();
        let p = [7u8; 32];
        let base = digest(&a, &[0], &p).unwrap();
        assert_ne!(base, digest(&a, &[1], &p).unwrap());
        assert_ne!(base, digest(&a, &[0, 0], &p).unwrap());
        assert_ne!(base, digest(&a, &[0], &[8u8; 32]).unwrap());
        assert_eq!(base, digest(&a, &[0], &p).unwrap());
    }

    // Recorded vectors: the same literals appear in packages/cli/src/independent.test.ts, which
    // asserts that TypeScript computes them too, so `cargo test` alone proves agreement across
    // the two languages on data that was recorded on the test network.
    const PASSPHRASE: &str = "Test SDF Network ; September 2015";

    /// packages/core/test-data/smart-ed25519.json: a recorded testnet transfer of 10 XLM from an
    /// account with three Ed25519 signers (transaction dc76c6d2...508f, 2026-12-11).
    const RECORDED_ACCOUNT: &str = "CANE2KKRBAG3B7GDOXKTZ7NQLQWFQWXRTKS7FRXGZ63Z6GNXI2XKEP63";
    const RECORDED_EXPIRY: u32 = 6200224;
    const RECORDED_ENTRY: &str = "AAAAAgAAAAEaTSlRCA2w/MN11Tz9sFwsWFrxmqXyxubPt58Zt0auoi2tgvVruBXdAF6boAAAAAEAAAAAAAAAAdeSi3LCcDzP6vfrn/TvTVBKVai5efybRQ6iyEK00c5hAAAACHRyYW5zZmVyAAAAAwAAABIAAAABGk0pUQgNsPzDddU8/bBcLFha8Zql8sbmz7efGbdGrqIAAAASAAAAAAAAAADTbKdQX8VXY2RqysKT7O1YRDPkkNEAOSPpf2IZX2aBKQAAAAoAAAAAAAAAAAAAAAAF9eEAAAAAAA==";
    const RECORDED_PAYLOAD: &str =
        "f710d1b8de705fe5942903125dcb93a9068861f5ef7c2dba17bf1e8c93d6ed8b";
    const RECORDED_DIGEST: &str =
        "55cb7cf71898a3f997c36dcaf8558c4c15ab82f2245de21ec3fee4657c174a30";

    /// packages/core/test-data/classic.json, first proposal (recorded 2026-12-12): the hash the
    /// recorded signatures verify against.
    const RECORDED_CLASSIC_ENVELOPE: &str = "AAAAAgAAAACb3tKrmbBdMshX6okuSWYsS/m3CEb88SoUhkHbDQnTCgAAA+gAXp1SAAAAAwAAAAEAAAAAAAAAAAAAAABrHIKlAAAAAAAAAAEAAAAAAAAAAQAAAADTbKdQX8VXY2RqysKT7O1YRDPkkNEAOSPpf2IZX2aBKQAAAAAAAAAABfXhAAAAAAAAAAAA";
    const RECORDED_CLASSIC_HASH: &str =
        "74910a2106461ecd3acf588fdc0e16bc03addf9b863d5c99bd37c54a02dac5f8";

    #[test]
    fn recorded_smart_entry_gives_the_recorded_payload_and_digest() {
        let facts = facts_of_entry(RECORDED_ENTRY, PASSPHRASE).unwrap();
        let payload = facts.payload;
        assert_eq!(hex::encode(payload), RECORDED_PAYLOAD);
        // The account and the expiry are read from the entry itself and equal what was recorded.
        assert_eq!(facts.account.to_string(), RECORDED_ACCOUNT);
        assert_eq!(facts.expiry_ledger, RECORDED_EXPIRY);
        assert_eq!(facts.contexts, 1);
        let d = digest(&parse_address(RECORDED_ACCOUNT).unwrap(), &[0], &payload).unwrap();
        assert_eq!(hex::encode(d), RECORDED_DIGEST);
    }

    #[test]
    fn recorded_request_lines_are_answered_as_recorded() {
        let pass_hex = hex::encode(PASSPHRASE);
        let line = format!("entry {pass_hex} 0 {RECORDED_ENTRY}");
        assert_eq!(
            answer(&line).unwrap(),
            format!("{RECORDED_PAYLOAD} {RECORDED_DIGEST} {RECORDED_ACCOUNT} {RECORDED_EXPIRY} 1")
        );
        // Rule ids must be as many as the contexts: nothing is guessed.
        let wrong = format!("entry {pass_hex} 0,0 {RECORDED_ENTRY}");
        assert!(answer(&wrong)
            .unwrap_err()
            .contains("authorization contexts"));
        let digest_line = format!("digest {RECORDED_ACCOUNT} 0 {RECORDED_PAYLOAD}");
        assert_eq!(answer(&digest_line).unwrap(), RECORDED_DIGEST);
    }

    #[test]
    fn recorded_classic_transaction_gives_the_recorded_hash() {
        let h = classic_hash(RECORDED_CLASSIC_ENVELOPE, PASSPHRASE).unwrap();
        assert_eq!(hex::encode(h), RECORDED_CLASSIC_HASH);
        // The same transaction on another network has another hash.
        let other = classic_hash(
            RECORDED_CLASSIC_ENVELOPE,
            "Public Global Stellar Network ; September 2015",
        )
        .unwrap();
        assert_ne!(hex::encode(other), RECORDED_CLASSIC_HASH);
    }

    // The same two recorded proposals, read for what they pay. The TypeScript test asserts the same
    // lines from its own decode.
    const RECORDED_ENTRY_PAYS: &str = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC|GDJWZJ2QL7CVOY3ENLFMFE7M5VMEIM7ESDIQAOJD5F7WEGK7M2ASTCPO|100000000";

    #[test]
    fn recorded_transactions_are_read_for_what_they_pay() {
        assert_eq!(
            answer(&format!("paid-entry {RECORDED_ENTRY}")).unwrap(),
            RECORDED_ENTRY_PAYS
        );
        let classic = answer(&format!("paid-classic {RECORDED_CLASSIC_ENVELOPE}")).unwrap();
        assert!(
            classic.starts_with("native|G") && classic.ends_with("|100000000"),
            "{classic}"
        );
        assert!(answer("paid-entry AAAA").is_err());
        assert!(answer("paid-classic AAAA").is_err());
    }

    #[test]
    fn bad_input_is_an_error_not_a_panic() {
        assert!(answer("digest nope - 00").is_err());
        assert!(answer("digest").is_err());
        assert!(parse_payload("abcd").is_err());
        assert!(parse_ids("1,x").is_err());
        assert!(payload_of_entry("AAAA", "x").is_err());
    }

    #[test]
    fn the_stamp_is_the_hash_of_the_four_source_files() {
        let mut h = Sha256::new();
        h.update(include_str!("lib.rs").as_bytes());
        h.update(include_str!("gov.rs").as_bytes());
        h.update(include_str!("main.rs").as_bytes());
        h.update(include_str!("wasm.rs").as_bytes());
        assert_eq!(answer("version").unwrap(), hex::encode(h.finalize()));
    }

    #[test]
    fn untrusted_xdr_is_read_with_bounds() {
        // Garbage and oversized requests are refused with an error, never a panic or an unbounded read.
        let deep = "AAAA".repeat(10);
        assert!(classic_hash(&deep, "x").is_err());
        let long = "A".repeat((1 << 21) + 1);
        assert!(answer(&format!("classic 00 {long}")).is_err());
    }
}
