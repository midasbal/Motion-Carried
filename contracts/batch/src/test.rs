#![cfg(test)]
extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{Address as _, MuxedAddress as _},
    token::{StellarAssetClient, TokenClient},
    vec, Env,
};

struct Setup<'a> {
    env: Env,
    client: BatchClient<'a>,
    token: Address,
    from: Address,
}

fn setup<'a>() -> Setup<'a> {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let token = env.register_stellar_asset_contract_v2(admin).address();
    let from = Address::generate(&env);
    StellarAssetClient::new(&env, &token).mint(&from, &1_000_000);
    let id = env.register(Batch, ());
    let client = BatchClient::new(&env, &id);
    Setup {
        env,
        client,
        token,
        from,
    }
}

#[test]
fn pays_every_recipient_including_muxed_and_contract() {
    let s = setup();
    let a = Address::generate(&s.env);
    let b = Address::generate(&s.env);
    let muxed = MuxedAddress::new(Address::generate(&s.env), 4242);
    let contract = s.env.register(Batch, ());
    let payments = vec![
        &s.env,
        Payment {
            to: a.clone().into(),
            amount: 10,
        },
        Payment {
            to: b.clone().into(),
            amount: 20,
        },
        Payment {
            to: muxed.clone(),
            amount: 30,
        },
        Payment {
            to: contract.clone().into(),
            amount: 40,
        },
    ];
    s.client.batch_transfer(&s.token, &s.from, &payments);
    let t = TokenClient::new(&s.env, &s.token);
    assert_eq!(t.balance(&a), 10);
    assert_eq!(t.balance(&b), 20);
    assert_eq!(t.balance(&muxed.address()), 30);
    assert_eq!(t.balance(&contract), 40);
    assert_eq!(t.balance(&s.from), 1_000_000 - 100);
}

#[test]
fn an_empty_batch_is_refused() {
    let s = setup();
    let none: Vec<Payment> = Vec::new(&s.env);
    assert_eq!(
        s.client.try_batch_transfer(&s.token, &s.from, &none),
        Err(Ok(Error::EmptyBatch))
    );
}

#[test]
fn an_oversized_batch_is_refused() {
    let s = setup();
    let to = Address::generate(&s.env);
    let mut payments: Vec<Payment> = Vec::new(&s.env);
    for _ in 0..(MAX_PAYMENTS + 1) {
        payments.push_back(Payment {
            to: to.clone().into(),
            amount: 1,
        });
    }
    assert_eq!(
        s.client.try_batch_transfer(&s.token, &s.from, &payments),
        Err(Ok(Error::BatchTooLarge))
    );
    let mut ok: Vec<Payment> = Vec::new(&s.env);
    for _ in 0..MAX_PAYMENTS {
        ok.push_back(Payment {
            to: to.clone().into(),
            amount: 1,
        });
    }
    s.client.batch_transfer(&s.token, &s.from, &ok);
    assert_eq!(
        TokenClient::new(&s.env, &s.token).balance(&to),
        MAX_PAYMENTS as i128
    );
}

#[test]
fn a_non_positive_amount_fails_the_whole_batch_before_any_transfer() {
    let s = setup();
    let a = Address::generate(&s.env);
    let b = Address::generate(&s.env);
    let payments = vec![
        &s.env,
        Payment {
            to: a.clone().into(),
            amount: 10,
        },
        Payment {
            to: b.clone().into(),
            amount: 0,
        },
    ];
    assert_eq!(
        s.client.try_batch_transfer(&s.token, &s.from, &payments),
        Err(Ok(Error::InvalidAmount))
    );
    assert_eq!(TokenClient::new(&s.env, &s.token).balance(&a), 0);
}

#[test]
fn the_sender_must_authorize() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let token = env.register_stellar_asset_contract_v2(admin).address();
    let from = Address::generate(&env);
    let id = env.register(Batch, ());
    let client = BatchClient::new(&env, &id);
    let payments = vec![
        &env,
        Payment {
            to: Address::generate(&env).into(),
            amount: 1,
        },
    ];
    assert!(client.try_batch_transfer(&token, &from, &payments).is_err());
}
