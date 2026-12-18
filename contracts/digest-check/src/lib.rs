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
//! What this does not cover: how the transfer in the invocation reads to a person (the decode stays
//! in TypeScript), and that the account contract itself computes the same value (a read-only
//! simulation of `auth_digest` checks that separately).

use sha2::{Digest, Sha256};
use stellar_xdr::{
    Hash, HashIdPreimage, HashIdPreimageSorobanAuthorization,
    HashIdPreimageSorobanAuthorizationWithAddress, Limits, ReadXdr, ScAddress, ScMap, ScMapEntry,
    ScSymbol, ScVal, SorobanAuthorizationEntry, SorobanCredentials, TransactionEnvelope,
    TransactionSignaturePayload, TransactionSignaturePayloadTaggedTransaction, WriteXdr,
};

pub type Error = String;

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
    let xdr = v.to_xdr(Limits::none()).map_err(|e| format!("xdr: {e}"))?;
    Ok(sha256(&xdr))
}

/// The signature payload the network computes for an unsigned authorization entry. Address
/// credentials hash the plain preimage; address-bound (v2) credentials also bind the address.
pub fn payload_of_entry(
    entry_xdr_base64: &str,
    expiry_ledger: u32,
    network_passphrase: &str,
) -> Result<[u8; 32], Error> {
    let entry = SorobanAuthorizationEntry::from_xdr_base64(entry_xdr_base64, Limits::none())
        .map_err(|e| format!("entry: {e}"))?;
    let network_id = Hash(sha256(network_passphrase.as_bytes()));
    let preimage = match &entry.credentials {
        SorobanCredentials::Address(c) => {
            HashIdPreimage::SorobanAuthorization(HashIdPreimageSorobanAuthorization {
                network_id,
                nonce: c.nonce,
                signature_expiration_ledger: expiry_ledger,
                invocation: entry.root_invocation.clone(),
            })
        }
        SorobanCredentials::AddressV2(c) => HashIdPreimage::SorobanAuthorizationWithAddress(
            HashIdPreimageSorobanAuthorizationWithAddress {
                network_id,
                nonce: c.nonce,
                signature_expiration_ledger: expiry_ledger,
                address: c.address.clone(),
                invocation: entry.root_invocation.clone(),
            },
        ),
        SorobanCredentials::SourceAccount => {
            return Err("source-account credentials carry no payload".into())
        }
        SorobanCredentials::AddressWithDelegates(_) => {
            return Err("an account entry never carries delegated credentials".into())
        }
    };
    let xdr = preimage
        .to_xdr(Limits::none())
        .map_err(|e| format!("xdr: {e}"))?;
    Ok(sha256(&xdr))
}

/// The hash every signer of a classic transaction signs: sha256 of the network id, the envelope
/// type tag and the transaction body, as the official signature-payload type serializes them.
pub fn classic_hash(
    envelope_xdr_base64: &str,
    network_passphrase: &str,
) -> Result<[u8; 32], Error> {
    let env = TransactionEnvelope::from_xdr_base64(envelope_xdr_base64, Limits::none())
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
    let xdr = payload
        .to_xdr(Limits::none())
        .map_err(|e| format!("xdr: {e}"))?;
    Ok(sha256(&xdr))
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

/// One request line in, one answer line out. Fields are separated by single spaces.
///
///   digest <account> <ids|-> <payloadHex>                      -> <digestHex>
///   entry <passphraseHex> <account> <ids|-> <expiry> <entryB64> -> <payloadHex> <digestHex>
///   classic <passphraseHex> <envelopeB64>                       -> <txHashHex>
pub fn answer(line: &str) -> Result<String, Error> {
    let f: Vec<&str> = line.split(' ').collect();
    match f.as_slice() {
        ["digest", account, ids, payload] => {
            let d = digest(
                &parse_address(account)?,
                &parse_ids(ids)?,
                &parse_payload(payload)?,
            )?;
            Ok(hex::encode(d))
        }
        ["entry", pass_hex, account, ids, expiry, entry] => {
            let pass = String::from_utf8(
                hex::decode(pass_hex).map_err(|e| format!("passphrase hex: {e}"))?,
            )
            .map_err(|e| format!("passphrase: {e}"))?;
            let expiry: u32 = expiry.parse().map_err(|e| format!("expiry: {e}"))?;
            let payload = payload_of_entry(entry, expiry, &pass)?;
            let d = digest(&parse_address(account)?, &parse_ids(ids)?, &payload)?;
            Ok(format!("{} {}", hex::encode(payload), hex::encode(d)))
        }
        ["classic", pass_hex, envelope] => {
            let pass = String::from_utf8(
                hex::decode(pass_hex).map_err(|e| format!("passphrase hex: {e}"))?,
            )
            .map_err(|e| format!("passphrase: {e}"))?;
            Ok(hex::encode(classic_hash(envelope, &pass)?))
        }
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
        let payload = payload_of_entry(RECORDED_ENTRY, RECORDED_EXPIRY, PASSPHRASE).unwrap();
        assert_eq!(hex::encode(payload), RECORDED_PAYLOAD);
        let d = digest(&parse_address(RECORDED_ACCOUNT).unwrap(), &[0], &payload).unwrap();
        assert_eq!(hex::encode(d), RECORDED_DIGEST);
    }

    #[test]
    fn recorded_request_lines_are_answered_as_recorded() {
        let pass_hex = hex::encode(PASSPHRASE);
        let line =
            format!("entry {pass_hex} {RECORDED_ACCOUNT} 0 {RECORDED_EXPIRY} {RECORDED_ENTRY}");
        assert_eq!(
            answer(&line).unwrap(),
            format!("{RECORDED_PAYLOAD} {RECORDED_DIGEST}")
        );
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

    #[test]
    fn bad_input_is_an_error_not_a_panic() {
        assert!(answer("digest nope - 00").is_err());
        assert!(answer("digest").is_err());
        assert!(parse_payload("abcd").is_err());
        assert!(parse_ids("1,x").is_err());
        assert!(payload_of_entry("AAAA", 1, "x").is_err());
    }
}
