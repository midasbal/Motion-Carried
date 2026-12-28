#![no_std]
//! TEST ONLY: a plain token whose `decimals` is chosen at `init`, so it can differ from seven.
//!
//! Every Stellar asset and XLM has seven decimals, and a token contract is free to have any
//! number. A payout of "100" means a hundred whole tokens only when the amount is read with the
//! token's own scale. This token (decimals 6 in the live checks) lets the live checks show that
//! the payout code reads the scale from the chain and refuses an amount written with more places
//! than the token has.
//!
//! It transfers exactly what it is asked to and announces one ordinary transfer event. It has no
//! access control on `mint` and no allowances: it exists to be deployed on the test network by the
//! live checks and nowhere else. Do not use it for anything of value.
//!
//! Rebuild: `npm run contracts:build-decimals-token` (it runs `stellar contract build --package
//! motion-carried-test-token-decimals` and copies the result to
//! `contracts/test-artifacts/motion_carried_test_token_decimals.wasm`, the file the live checks
//! deploy). The shipped file is a test input, not a pinned product artifact.
//!
//! The functions below are described with plain `//` comments so that the shipped file, which
//! carries every `///` doc line in its contract spec, keeps the bytes it has.

use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short, Address, Env, MuxedAddress, String,
};

// Storage keys. Balance(address) is PERSISTENT: one balance per holder, written by mint and
// transfer, never extended here (the live checks use it within a few ledgers). Decimals is
// INSTANCE storage, written once by init. Temporary storage is unused.
#[contracttype]
enum Key {
    Balance(Address),
    Decimals,
}

#[contract]
pub struct DecimalsToken;

fn read(env: &Env, who: &Address) -> i128 {
    env.storage()
        .persistent()
        .get(&Key::Balance(who.clone()))
        .unwrap_or(0)
}

fn write(env: &Env, who: &Address, v: i128) {
    env.storage()
        .persistent()
        .set(&Key::Balance(who.clone()), &v);
}

#[contractimpl]
impl DecimalsToken {
    // init(env, decimals): panics "already initialised" when the decimals are already set. Nobody
    // authorizes. Returns nothing. Events: none.
    /// Set the number of decimals, once.
    pub fn init(env: Env, decimals: u32) {
        if env.storage().instance().has(&Key::Decimals) {
            panic!("already initialised");
        }
        env.storage().instance().set(&Key::Decimals, &decimals);
    }

    // mint(env, to, amount): adds `amount` to the balance of `to`. Nobody authorizes. Returns
    // nothing. Errors (panics): "amount must be positive" when amount is zero or less. Events: one
    // with the topics mint, to and the amount as data.
    /// Anyone may mint: this is a test token.
    pub fn mint(env: Env, to: Address, amount: i128) {
        if amount <= 0 {
            panic!("amount must be positive");
        }
        write(&env, &to, read(&env, &to) + amount);
        #[allow(deprecated)]
        env.events()
            .publish((symbol_short!("mint"), to.clone()), amount);
    }

    // balance(env, id) -> i128: the balance of `id` in base units, zero for an address that never
    // held any. Nobody authorizes (a read). No error, no event.
    pub fn balance(env: Env, id: Address) -> i128 {
        read(&env, &id)
    }

    // transfer(env, from, to_muxed, amount): moves exactly `amount` from `from` to the address part
    // of `to_muxed`. Who authorizes: `from` (from.require_auth()). Returns nothing.
    // Errors (panics): "insufficient balance" when amount is zero or less or `from` holds less.
    // Events: one with the topics transfer, from, to and the amount as data.
    pub fn transfer(env: Env, from: Address, to_muxed: MuxedAddress, amount: i128) {
        from.require_auth();
        let to = to_muxed.address();
        let held = read(&env, &from);
        if amount <= 0 || held < amount {
            panic!("insufficient balance");
        }
        write(&env, &from, held - amount);
        write(&env, &to, read(&env, &to) + amount);
        #[allow(deprecated)]
        env.events().publish(
            (symbol_short!("transfer"), from.clone(), to.clone()),
            amount,
        );
    }

    // decimals(env) -> u32: the number chosen at init, 7 when init was never called. Nobody
    // authorizes. No error, no event.
    pub fn decimals(env: Env) -> u32 {
        env.storage().instance().get(&Key::Decimals).unwrap_or(7)
    }

    // name(env) -> String: the fixed name "Six decimals (test only)". Nobody authorizes; no error, no event.
    pub fn name(env: Env) -> String {
        String::from_str(&env, "Six decimals (test only)")
    }

    // symbol(env) -> String: the fixed symbol "SIX". Nobody authorizes; no error, no event.
    pub fn symbol(env: Env) -> String {
        String::from_str(&env, "SIX")
    }
}

#[cfg(test)]
mod test;
