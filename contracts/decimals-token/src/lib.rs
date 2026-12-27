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

use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short, Address, Env, MuxedAddress, String,
};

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
    /// Set the number of decimals, once.
    pub fn init(env: Env, decimals: u32) {
        if env.storage().instance().has(&Key::Decimals) {
            panic!("already initialised");
        }
        env.storage().instance().set(&Key::Decimals, &decimals);
    }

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

    pub fn balance(env: Env, id: Address) -> i128 {
        read(&env, &id)
    }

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

    pub fn decimals(env: Env) -> u32 {
        env.storage().instance().get(&Key::Decimals).unwrap_or(7)
    }

    pub fn name(env: Env) -> String {
        String::from_str(&env, "Six decimals (test only)")
    }

    pub fn symbol(env: Env) -> String {
        String::from_str(&env, "SIX")
    }
}

#[cfg(test)]
mod test;
