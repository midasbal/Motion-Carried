#![no_std]
//! Stateless batch transfer.
//!
//! One call pays many recipients in one token. The treasury account authorizes the
//! batch call once; each token transfer is a sub-invocation, so the account sees
//! one authorization context per payment and applies its rules (signers, spending
//! limit) to every payment, not to the batch as a whole.
//!
//! The contract has no storage, no admin, no events of its own and no upgrade
//! path: it holds nothing and decides nothing beyond the checks below.
//!
//! The public items of this crate are described with plain `//` comments, not `///` doc
//! comments, on purpose: `soroban-sdk` embeds doc attributes in the contract spec inside the
//! wasm, so a changed doc line changes the code hash of the deployed contract (sha256
//! 0117ad899cf91d63cc308fac7907771bbda6f9edc62a37b264331a9153f84a5f). The `///` lines that were
//! already here are part of that hash and stay exactly as they are.

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, token, Address, Env, MuxedAddress, Vec,
};

/// Upper bound on payments in one call. Policies that emit events per payment hit
/// the transaction event limit well before this, so this only guards against
/// absurd inputs; the caller chooses a practical chunk size.
pub const MAX_PAYMENTS: u32 = 50;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Payment {
    /// Recipient: an account (G), a muxed account (M), a contract (C) or a muxed contract (W).
    pub to: MuxedAddress,
    /// Amount in the token's base units. Must be positive.
    pub amount: i128,
}

// The errors `batch_transfer` can return. They are contract errors: a caller sees the number.
// Nothing else in this contract can fail by its own check; a failing token transfer fails with
// the token's error and reverts the whole transaction.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    // 1: `payments` has no entry. Nothing is transferred.
    EmptyBatch = 1,
    // 2: `payments` has more than MAX_PAYMENTS (50) entries. Nothing is transferred.
    BatchTooLarge = 2,
    // 3: an entry has an amount of zero or less. Nothing is transferred, however late in the list the entry is.
    InvalidAmount = 3,
}

#[contract]
pub struct Batch;

// Storage: none. Instance, persistent and temporary storage are all unused, so there is no
// storage key and no lifetime to keep alive.
// Events: none of its own. Each transfer publishes whatever event the token itself publishes
// (for the Stellar asset contract, a transfer event with the topics transfer, from and to).
#[contractimpl]
impl Batch {
    // batch_transfer(env, token, from, payments) -> Result<(), Error>
    //
    // What it does: pays every entry of `payments` from `from` in `token`, in list order, by
    // calling the token's transfer once per entry with `from` as the sender.
    // Who authorizes: `from` (from.require_auth()), once for the call; each token transfer is a
    // sub-invocation that `from` authorizes in the same transaction, so a smart account sees one
    // authorization context per payment. Nobody else's authorization is needed or checked.
    // Arguments:
    //   env       the contract environment, passed by the host; not part of the call's arguments.
    //   token     the address of the token contract that moves the money (any contract with the
    //             standard token transfer function; it is not checked beyond that call).
    //   from      the account or contract the money leaves; it must authorize.
    //   payments  the list of payments, each a recipient `to` (an account, muxed account,
    //             contract or muxed contract) and an `amount` in the token's base units.
    // Returns: Ok(()) when every transfer ran; it returns no value otherwise.
    // Errors, all checked before the first transfer and after from.require_auth():
    //   EmptyBatch (1)     `payments` is empty.
    //   BatchTooLarge (2)  `payments` has more than MAX_PAYMENTS (50) entries.
    //   InvalidAmount (3)  an entry has an amount of zero or less.
    // A transfer that the token refuses (not enough balance, a frozen account, a rule of the
    // smart account refusing one of the payments) is not a contract error of this crate: the
    // token or the account fails, the host reverts the whole transaction and no payment is kept.
    /// Pay every entry of `payments` from `from` in `token`.
    ///
    /// `from` must authorize this call. All entries are validated before the first
    /// transfer, so a bad entry fails the whole batch without partial effects
    /// (a failed transfer reverts the transaction anyway; this gives a clear error).
    pub fn batch_transfer(
        env: Env,
        token: Address,
        from: Address,
        payments: Vec<Payment>,
    ) -> Result<(), Error> {
        from.require_auth();
        let count = payments.len();
        if count == 0 {
            return Err(Error::EmptyBatch);
        }
        if count > MAX_PAYMENTS {
            return Err(Error::BatchTooLarge);
        }
        for p in payments.iter() {
            if p.amount <= 0 {
                return Err(Error::InvalidAmount);
            }
        }
        let client = token::TokenClient::new(&env, &token);
        for p in payments.iter() {
            client.transfer(&from, &p.to, &p.amount);
        }
        Ok(())
    }
}

#[cfg(test)]
mod test;
