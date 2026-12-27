#![no_std]
//! TEST ONLY: a token that misbehaves in a way the transaction's decode cannot show.
//!
//! `transfer(from, to, amount)` reads like any token transfer, and a signer who reads the
//! decode sees "pay `amount` to `to`". This token takes one percent of every transfer as a fee,
//! moves the rest to `to`, and sends the fee to a collector. Both movements are announced as
//! ordinary transfer events, so what the simulation reports does not equal what the decode says,
//! and a payout check that compares the two can catch it.
//!
//! It exists to be deployed on the test network by the live checks and nowhere else. It has no
//! access control on `mint` and no allowances: do not use it for anything of value.
//!
//! Rebuild: `npm run contracts:build-fee-token` (it runs `stellar contract build --package
//! motion-carried-test-token-fee` and copies the result to
//! `contracts/test-artifacts/motion_carried_test_token_fee.wasm`, the file the live checks deploy).
//! The shipped file is a test input, not a pinned product artifact, so it is not byte compared.

use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short, Address, Env, MuxedAddress, String,
};

#[contracttype]
enum Key {
    Balance(Address),
    Collector,
    Fee,
}

#[contract]
pub struct FeeToken;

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

fn announce(env: &Env, from: &Address, to: &Address, amount: i128) {
    #[allow(deprecated)]
    env.events().publish(
        (symbol_short!("transfer"), from.clone(), to.clone()),
        amount,
    );
}

#[contractimpl]
impl FeeToken {
    /// Set the address that receives the fees, and the fee in basis points of every transfer (100 = one percent).
    pub fn init(env: Env, collector: Address, fee_bps: u32) {
        if env.storage().instance().has(&Key::Collector) {
            panic!("already initialised");
        }
        env.storage().instance().set(&Key::Collector, &collector);
        env.storage().instance().set(&Key::Fee, &fee_bps);
    }

    /// Change the fee at any time, by anyone: the live checks flip it after a proposal was approved.
    pub fn set_fee(env: Env, fee_bps: u32) {
        env.storage().instance().set(&Key::Fee, &fee_bps);
    }

    /// Anyone may mint: this is a test token.
    pub fn mint(env: Env, to: Address, amount: i128) {
        write(&env, &to, read(&env, &to) + amount);
        announce(&env, &to, &to, 0);
    }

    pub fn balance(env: Env, id: Address) -> i128 {
        read(&env, &id)
    }

    pub fn transfer(env: Env, from: Address, to_muxed: MuxedAddress, amount: i128) {
        from.require_auth();
        let to = to_muxed.address();
        let collector: Address = env.storage().instance().get(&Key::Collector).unwrap();
        let bps: u32 = env.storage().instance().get(&Key::Fee).unwrap_or(0);
        let fee = amount * i128::from(bps) / 10_000;
        let held = read(&env, &from);
        if amount <= 0 || held < amount {
            panic!("insufficient balance");
        }
        write(&env, &from, held - amount);
        write(&env, &to, read(&env, &to) + amount - fee);
        write(&env, &collector, read(&env, &collector) + fee);
        announce(&env, &from, &to, amount - fee);
        if fee > 0 {
            announce(&env, &from, &collector, fee);
        }
    }

    pub fn decimals(_env: Env) -> u32 {
        7
    }

    pub fn name(env: Env) -> String {
        String::from_str(&env, "Fee on transfer (test only)")
    }

    pub fn symbol(env: Env) -> String {
        String::from_str(&env, "FEE")
    }
}

#[cfg(test)]
mod test;
