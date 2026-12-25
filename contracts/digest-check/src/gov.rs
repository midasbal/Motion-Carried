//! What a signature changes about the treasury itself, read from the signed bytes: every call of a
//! smart account's authorization entry that is not a payment, and every operation of a classic
//! transaction that is not a payment or an account creation. Written from the XDR types and from the
//! OpenZeppelin smart account and policy contracts (`SmartAccount` in `smart_account/mod.rs`, the
//! `Signer`, `ContextRuleType` and `ContextRule` types of `smart_account/storage.rs`, and the install
//! parameters and setters of `policies/simple_threshold.rs`, `weighted_threshold.rs` and
//! `spending_limit.rs`), and from the standing order policy's `StandingOrderParams`. Nothing here
//! knows how the product composes a change.
//!
//! One item for each call (smart) or operation (classic), joined with `;` in tree order, depth
//! first, or `-` when there are none. Fields of an item are joined with `|`, lists with `,`.
//!
//! An item that starts with `notread` is a call this program does not read: a function or a contract
//! it does not know, or arguments that are not the shape the contract declares. It is never an
//! agreement: whoever compares must treat it as "not read", not as "the same".
//!
//! Smart account entry, calls on the entry's own account:
//!   add_signer(rule u32, signer)                     add-signer|<rule>|<signer>
//!   batch_add_signer(rule u32, signers)              add-signers|<rule>|<signer>,<signer>
//!   remove_signer(rule u32, signer id u32)           remove-signer|<rule>|<signer id>
//!   update_context_rule_valid_until(rule, Option)    set-expiry|<rule>|<ledger or ->
//!   update_context_rule_name(rule, name)             rename-rule|<rule>|<name hex>
//!   remove_context_rule(rule)                        remove-rule|<rule>
//!   add_context_rule(scope, name, until, signers,    add-rule|<scope>|<name hex>|<until or ->|<signers or ->|<policies or ->
//!                    policies)
//!   add_policy(rule, policy, params)                 add-policy|<rule>|<policy>|<params>
//!   remove_policy(rule, policy id)                   remove-policy|<rule>|<policy id>
//!   execute(target, set_threshold, [threshold,       set-threshold|<policy>|<threshold>|<account>|<rule struct>
//!           rule, account]) on a threshold policy
//!   execute(target, set_spending_limit, [limit,      set-limit|<policy>|<limit>|<account>|<rule struct>
//!           rule, account]) on a spending limit policy
//!   execute(target, set_signer_weight, [signer,      set-weight|<policy>|<signer>|<weight>|<account>|<rule struct>
//!           weight, rule, account]) on a weighted policy
//! Everything else, on the account or on another contract: `notread|<contract>|<function>`; a call
//! that creates a contract: `notread|host|create`. The call that an `execute` declares is also made
//! under it as a sub-invocation; that one sub-invocation is not reported twice. A `transfer` or
//! `batch_transfer` of three arguments on a contract that is not the account is a payment, read by
//! `paid-entry`, and is not an item here.
//!
//! Values: a signer is `del:<address>` or `ext:<verifier>:<key hex>`; a scope is `default`,
//! `call:<contract>`, `create:<wasm hash hex>` or `ref:<owner>:<tag hex>`; a name is its UTF-8 bytes
//! as hex; a policy list is `<policy>=<params>` joined with `,`; the parameters of the four policies
//! this product pins are `threshold:<n>`, `weighted:<threshold>:<signer>=<weight>+...`,
//! `limit:<amount>:<period ledgers>` and `order:<payee>:<amount>:<period seconds>:<payments>:<first
//! due>`; a rule struct is `rule:<id>:<scope>:<name hex>:<until or ->:<signers or ->:<signer ids or
//! ->:<policies or ->:<policy ids or ->`. A policy that is not one of those four, parameters that are
//! not exactly the declared fields, or any argument of another type make the item `notread`.
//!
//! Classic transaction, operations in order, other than payments and account creations:
//!   set options   set-options|<source or ->|inflation:<id or ->|clear:<n or ->|set:<n or ->|master:<n or ->|low:<n or ->|med:<n or ->|high:<n or ->|home:<hex or ->|signer:<key>:<weight> or ->
//!   bump sequence bump-sequence|<source or ->|<sequence number>
//!   any other     notread|op|<operation name in lower case>

use crate::{call, limits, Error};
use stellar_xdr::{
    AccountId, MuxedAccount, Operation, OperationBody, ReadXdr, ScVal, SorobanAuthorizationEntry,
    SorobanAuthorizedInvocation, SorobanCredentials, Transaction, TransactionEnvelope, WriteXdr,
};

/// The policy contracts this checker knows by address: the ones the product pins on the test
/// network. A policy at another address is not read, whatever its parameters look like.
const POLICIES: [(&str, Kind); 4] = [
    (
        "CAZ2WFUDXGX265LOEARFEOYYUL6F4BYWXZLGUAWZNJY3MRFPNLSZVS4S",
        Kind::Threshold,
    ),
    (
        "CDBYLFLUNPAYGE3AHZSMB4TFWECFCCHX6CJFMFO6HRPKK2W5PFU2LCKE",
        Kind::Weighted,
    ),
    (
        "CC3CEYQAP6NPNFIYSWL5MVZRCPJZGWX4XO7WDEJOUVGO2FZX5OONYPA5",
        Kind::SpendingLimit,
    ),
    (
        "CD52FNCPNXNVLVORXSEAFEKERU2UPPUPCH5SFGXJAUVR2OQSAOZBZ2VM",
        Kind::Order,
    ),
];

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Threshold,
    Weighted,
    SpendingLimit,
    Order,
}

fn kind_of(address: &str) -> Option<Kind> {
    POLICIES
        .iter()
        .find(|(a, _)| *a == address)
        .map(|(_, k)| *k)
}

/// The addresses of the pinned policies, for a test that compares them with the product's list.
pub fn known_policy_addresses() -> Vec<&'static str> {
    POLICIES.iter().map(|(a, _)| *a).collect()
}

fn symbol_text(v: &ScVal) -> Option<String> {
    match v {
        ScVal::Symbol(s) => core::str::from_utf8(s.0.as_slice()).ok().map(String::from),
        _ => None,
    }
}

fn list(v: &ScVal) -> Option<&[ScVal]> {
    match v {
        ScVal::Vec(Some(l)) => Some(l.0.as_slice()),
        _ => None,
    }
}

/// A contract enum value: a vector whose first item is the variant's name, then its payload.
fn variant(v: &ScVal) -> Option<(String, &[ScVal])> {
    let items = list(v)?;
    let (head, rest) = items.split_first()?;
    Some((symbol_text(head)?, rest))
}

/// A contract struct: a map of exactly these symbol keys, each once; the values in the order asked.
fn fields<'a>(v: &'a ScVal, names: &[&str]) -> Option<Vec<&'a ScVal>> {
    let ScVal::Map(Some(map)) = v else {
        return None;
    };
    if map.0.len() != names.len() {
        return None;
    }
    let mut out: Vec<Option<&ScVal>> = vec![None; names.len()];
    for e in map.0.iter() {
        let key = symbol_text(&e.key)?;
        let at = names.iter().position(|n| *n == key)?;
        if out[at].is_some() {
            return None;
        }
        out[at] = Some(&e.val);
    }
    out.into_iter().collect()
}

fn u32_text(v: &ScVal) -> Option<String> {
    match v {
        ScVal::U32(n) => Some(n.to_string()),
        _ => None,
    }
}

fn i128_text(v: &ScVal) -> Option<String> {
    match v {
        ScVal::I128(p) => Some(((i128::from(p.hi) << 64) | i128::from(p.lo)).to_string()),
        _ => None,
    }
}

fn u64_text(v: &ScVal) -> Option<String> {
    match v {
        ScVal::U64(n) => Some(n.to_string()),
        _ => None,
    }
}

fn address_text(v: &ScVal) -> Option<String> {
    match v {
        ScVal::Address(a) => Some(a.to_string()),
        _ => None,
    }
}

fn name_text(v: &ScVal) -> Option<String> {
    match v {
        ScVal::String(s) => Some(hex::encode(s.0.as_slice())),
        _ => None,
    }
}

/// `-` for void, the number for an unsigned 32 bit integer.
fn until_text(v: &ScVal) -> Option<String> {
    match v {
        ScVal::Void => Some("-".into()),
        ScVal::U32(n) => Some(n.to_string()),
        _ => None,
    }
}

fn signer_text(v: &ScVal) -> Option<String> {
    let (name, rest) = variant(v)?;
    match (name.as_str(), rest) {
        ("Delegated", [a]) => Some(format!("del:{}", address_text(a)?)),
        ("External", [a, ScVal::Bytes(k)]) => Some(format!(
            "ext:{}:{}",
            address_text(a)?,
            hex::encode(k.0.as_slice())
        )),
        _ => None,
    }
}

/// Items of a list read one by one, joined with `,`; `-` for an empty list; None if any is unreadable.
fn joined(v: &ScVal, one: impl Fn(&ScVal) -> Option<String>) -> Option<String> {
    let items = list(v)?;
    if items.is_empty() {
        return Some("-".into());
    }
    let parts: Option<Vec<String>> = items.iter().map(one).collect();
    Some(parts?.join(","))
}

fn scope_text(v: &ScVal) -> Option<String> {
    let (name, rest) = variant(v)?;
    match (name.as_str(), rest) {
        ("Default", []) => Some("default".into()),
        ("CallContract", [a]) => Some(format!("call:{}", address_text(a)?)),
        ("CreateContract", [ScVal::Bytes(h)]) if h.0.len() == 32 => {
            Some(format!("create:{}", hex::encode(h.0.as_slice())))
        }
        ("CreateContractExternalRef", [a, t]) => {
            Some(format!("ref:{}:{}", address_text(a)?, name_text(t)?))
        }
        _ => None,
    }
}

/// The install parameters of one of the four policies, read by that policy's own declared fields.
fn params_text(kind: Kind, v: &ScVal) -> Option<String> {
    match kind {
        Kind::Threshold => {
            let f = fields(v, &["threshold"])?;
            Some(format!("threshold:{}", u32_text(f[0])?))
        }
        Kind::Weighted => {
            let f = fields(v, &["signer_weights", "threshold"])?;
            let ScVal::Map(Some(weights)) = f[0] else {
                return None;
            };
            let parts: Option<Vec<String>> = weights
                .0
                .iter()
                .map(|e| Some(format!("{}={}", signer_text(&e.key)?, u32_text(&e.val)?)))
                .collect();
            let parts = parts?;
            let listed = if parts.is_empty() {
                "-".to_string()
            } else {
                parts.join("+")
            };
            Some(format!("weighted:{}:{listed}", u32_text(f[1])?))
        }
        Kind::SpendingLimit => {
            let f = fields(v, &["period_ledgers", "spending_limit"])?;
            Some(format!("limit:{}:{}", i128_text(f[1])?, u32_text(f[0])?))
        }
        Kind::Order => {
            let f = fields(
                v,
                &["amount", "first_due", "payee", "payments", "period_seconds"],
            )?;
            Some(format!(
                "order:{}:{}:{}:{}:{}",
                address_text(f[2])?,
                i128_text(f[0])?,
                u64_text(f[4])?,
                u32_text(f[3])?,
                u64_text(f[1])?
            ))
        }
    }
}

/// `<policy>=<params>` for each entry of the map `add_context_rule` takes; `-` when empty.
fn policies_text(v: &ScVal) -> Option<String> {
    let ScVal::Map(Some(map)) = v else {
        return None;
    };
    if map.0.is_empty() {
        return Some("-".into());
    }
    let parts: Option<Vec<String>> = map
        .0
        .iter()
        .map(|e| {
            let policy = address_text(&e.key)?;
            let kind = kind_of(&policy)?;
            Some(format!("{policy}={}", params_text(kind, &e.val)?))
        })
        .collect();
    Some(parts?.join(","))
}

/// The account's own `ContextRule` struct, which a policy setter is handed and trusts.
fn rule_text(v: &ScVal) -> Option<String> {
    let f = fields(
        v,
        &[
            "context_type",
            "id",
            "name",
            "policies",
            "policy_ids",
            "signer_ids",
            "signers",
            "valid_until",
        ],
    )?;
    Some(format!(
        "rule:{}:{}:{}:{}:{}:{}:{}:{}",
        u32_text(f[1])?,
        scope_text(f[0])?,
        name_text(f[2])?,
        until_text(f[7])?,
        joined(f[6], signer_text)?,
        joined(f[5], u32_text)?,
        joined(f[3], address_text)?,
        joined(f[4], u32_text)?
    ))
}

/// The call an `execute` declares: its target, function and arguments.
fn declared(args: &[ScVal]) -> Option<(String, String, &[ScVal])> {
    let [target, function, inner] = args else {
        return None;
    };
    Some((address_text(target)?, symbol_text(function)?, list(inner)?))
}

/// The item of one call on the entry's own account.
fn account_item(function: &str, args: &[ScVal]) -> Option<String> {
    match (function, args) {
        ("add_signer", [rule, signer]) => Some(format!(
            "add-signer|{}|{}",
            u32_text(rule)?,
            signer_text(signer)?
        )),
        ("batch_add_signer", [rule, signers]) => Some(format!(
            "add-signers|{}|{}",
            u32_text(rule)?,
            joined(signers, signer_text)?
        )),
        ("remove_signer", [rule, id]) => Some(format!(
            "remove-signer|{}|{}",
            u32_text(rule)?,
            u32_text(id)?
        )),
        ("update_context_rule_valid_until", [rule, until]) => Some(format!(
            "set-expiry|{}|{}",
            u32_text(rule)?,
            until_text(until)?
        )),
        ("update_context_rule_name", [rule, name]) => Some(format!(
            "rename-rule|{}|{}",
            u32_text(rule)?,
            name_text(name)?
        )),
        ("remove_context_rule", [rule]) => Some(format!("remove-rule|{}", u32_text(rule)?)),
        ("add_context_rule", [scope, name, until, signers, policies]) => Some(format!(
            "add-rule|{}|{}|{}|{}|{}",
            scope_text(scope)?,
            name_text(name)?,
            until_text(until)?,
            joined(signers, signer_text)?,
            policies_text(policies)?
        )),
        ("add_policy", [rule, policy, params]) => {
            let policy = address_text(policy)?;
            let kind = kind_of(&policy)?;
            Some(format!(
                "add-policy|{}|{policy}|{}",
                u32_text(rule)?,
                params_text(kind, params)?
            ))
        }
        ("remove_policy", [rule, id]) => Some(format!(
            "remove-policy|{}|{}",
            u32_text(rule)?,
            u32_text(id)?
        )),
        ("execute", args) => {
            let (target, function, inner) = declared(args)?;
            match (kind_of(&target)?, function.as_str(), inner) {
                (Kind::Threshold | Kind::Weighted, "set_threshold", [threshold, rule, account]) => {
                    Some(format!(
                        "set-threshold|{target}|{}|{}|{}",
                        u32_text(threshold)?,
                        address_text(account)?,
                        rule_text(rule)?
                    ))
                }
                (Kind::Weighted, "set_signer_weight", [signer, weight, rule, account]) => {
                    Some(format!(
                        "set-weight|{target}|{}|{}|{}|{}",
                        signer_text(signer)?,
                        u32_text(weight)?,
                        address_text(account)?,
                        rule_text(rule)?
                    ))
                }
                (Kind::SpendingLimit, "set_spending_limit", [limit, rule, account]) => {
                    Some(format!(
                        "set-limit|{target}|{}|{}|{}",
                        i128_text(limit)?,
                        address_text(account)?,
                        rule_text(rule)?
                    ))
                }
                _ => None,
            }
        }
        _ => None,
    }
}

/// A transfer or a batch transfer on another contract: a payment, read by `paid-entry`.
fn is_payment(contract: &str, function: &str, args: &[ScVal], account: &str) -> bool {
    contract != account
        && args.len() == 3
        && (function == "transfer" || function == "batch_transfer")
}

/// Two lists of values are the same when their XDR is: comparing the encodings keeps the program small.
fn same_values(a: &[ScVal], b: &[ScVal]) -> bool {
    a.len() == b.len()
        && a.iter()
            .zip(b)
            .all(|(x, y)| match (x.to_xdr(limits()), y.to_xdr(limits())) {
                (Ok(p), Ok(q)) => p == q,
                _ => false,
            })
}

fn visit(inv: &SorobanAuthorizedInvocation, account: &str, covered: bool, out: &mut Vec<String>) {
    let mut inner: Option<(String, String, &[ScVal])> = None;
    match call(inv) {
        Some((contract, function, args)) => {
            if !covered && !is_payment(&contract, &function, args, account) {
                let item = if contract == account {
                    account_item(&function, args)
                } else {
                    None
                };
                out.push(item.unwrap_or_else(|| format!("notread|{contract}|{function}")));
            }
            if contract == account && function == "execute" {
                inner = declared(args);
            }
        }
        None => {
            if !covered {
                out.push("notread|host|create".into());
            }
        }
    }
    let mut spent = false;
    for child in inv.sub_invocations.iter() {
        let same = !spent
            && matches!((&inner, call(child)), (Some((t, f, a)), Some((c, g, b)))
                if *t == c && *f == g && same_values(a, b));
        spent |= same;
        visit(child, account, same, out);
    }
}

/// The governance items of an authorization entry, in the form described above.
pub fn governance_by_entry(entry_xdr_base64: &str) -> Result<String, Error> {
    let entry = SorobanAuthorizationEntry::from_xdr_base64(entry_xdr_base64, limits())
        .map_err(|e| format!("entry: {e}"))?;
    let account = match &entry.credentials {
        SorobanCredentials::Address(c) => c.address.to_string(),
        SorobanCredentials::AddressV2(c) => c.address.to_string(),
        _ => return Err("these credentials name no account".into()),
    };
    let mut out = Vec::new();
    visit(&entry.root_invocation, &account, false, &mut out);
    Ok(if out.is_empty() {
        "-".into()
    } else {
        out.join(";")
    })
}

fn optional(v: Option<u32>) -> String {
    v.map_or("-".to_string(), |n| n.to_string())
}

fn source_text(op: &Operation) -> String {
    op.source_account
        .as_ref()
        .map_or("-".to_string(), |m: &MuxedAccount| m.to_string())
}

fn operation_item(op: &Operation) -> Option<String> {
    match &op.body {
        OperationBody::Payment(_) | OperationBody::CreateAccount(_) => None,
        OperationBody::SetOptions(s) => Some(format!(
            "set-options|{}|inflation:{}|clear:{}|set:{}|master:{}|low:{}|med:{}|high:{}|home:{}|{}",
            source_text(op),
            s.inflation_dest
                .as_ref()
                .map_or("-".to_string(), |a: &AccountId| a.to_string()),
            optional(s.clear_flags),
            optional(s.set_flags),
            optional(s.master_weight),
            optional(s.low_threshold),
            optional(s.med_threshold),
            optional(s.high_threshold),
            s.home_domain
                .as_ref()
                .map_or("-".to_string(), |d| hex::encode(d.0.as_slice())),
            s.signer
                .as_ref()
                .map_or("signer:-".to_string(), |g| format!("signer:{}:{}", g.key, g.weight)),
        )),
        OperationBody::BumpSequence(b) => Some(format!(
            "bump-sequence|{}|{}",
            source_text(op),
            b.bump_to.0
        )),
        other => Some(format!("notread|op|{}", other.name().to_ascii_lowercase())),
    }
}

/// The governance items of a classic transaction, in the form described above.
pub fn governance_by_transaction(envelope_xdr_base64: &str) -> Result<String, Error> {
    let env = TransactionEnvelope::from_xdr_base64(envelope_xdr_base64, limits())
        .map_err(|e| format!("envelope: {e}"))?;
    let TransactionEnvelope::Tx(v1) = env else {
        return Err("only a version 1 transaction is read".into());
    };
    let tx: &Transaction = &v1.tx;
    let items: Vec<String> = tx.operations.iter().filter_map(operation_item).collect();
    Ok(if items.is_empty() {
        "-".into()
    } else {
        items.join(";")
    })
}

/// True when a line of items holds one this program did not read.
pub fn has_unread(line: &str) -> bool {
    line.split(';').any(|i| i.starts_with("notread"))
}
