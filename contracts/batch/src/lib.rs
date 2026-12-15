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

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    EmptyBatch = 1,
    BatchTooLarge = 2,
    InvalidAmount = 3,
}

#[contract]
pub struct Batch;

#[contractimpl]
impl Batch {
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
