#![cfg(test)]
extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{Address as _, MockAuth, MockAuthInvoke, MuxedAddress as _},
    token::{StellarAssetClient, TokenClient},
    vec, Env, IntoVal,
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

// The tests above run with every authorization granted, so they show what the contract does but
// not what it asks for. The tests below grant exactly one authorization tree and nothing else:
// the treasury account authorizes the batch call, and under it one token transfer per payment.
// A contract that asked for a different tree (no sub-invocation, another amount, another
// contract) would fail here.

struct Strict<'a> {
    env: Env,
    client: BatchClient<'a>,
    batch: Address,
    token: Address,
    from: Address,
    a: Address,
    b: Address,
}

fn strict<'a>() -> Strict<'a> {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let token = env.register_stellar_asset_contract_v2(admin).address();
    let from = Address::generate(&env);
    StellarAssetClient::new(&env, &token).mint(&from, &1_000_000);
    let batch = env.register(Batch, ());
    let client = BatchClient::new(&env, &batch);
    let a = Address::generate(&env);
    let b = Address::generate(&env);
    Strict {
        env,
        client,
        batch,
        token,
        from,
        a,
        b,
    }
}

fn two_payments(s: &Strict) -> Vec<Payment> {
    vec![
        &s.env,
        Payment {
            to: s.a.clone().into(),
            amount: 10,
        },
        Payment {
            to: s.b.clone().into(),
            amount: 20,
        },
    ]
}

fn transfer<'a>(s: &'a Strict, to: &Address, amount: i128) -> MockAuthInvoke<'a> {
    MockAuthInvoke {
        contract: &s.token,
        fn_name: "transfer",
        args: (s.from.clone(), to.clone(), amount).into_val(&s.env),
        sub_invokes: &[],
    }
}

/// Grant exactly this tree, replacing the grant-everything mode used for the set-up.
fn grant(s: &Strict, payments: &Vec<Payment>, under: &[MockAuthInvoke]) {
    s.env.mock_auths(&[MockAuth {
        address: &s.from,
        invoke: &MockAuthInvoke {
            contract: &s.batch,
            fn_name: "batch_transfer",
            args: (s.token.clone(), s.from.clone(), payments.clone()).into_val(&s.env),
            sub_invokes: under,
        },
    }]);
}

#[test]
fn the_exact_tree_of_one_batch_call_and_one_transfer_per_payment_is_enough() {
    let s = strict();
    let payments = two_payments(&s);
    let under = [transfer(&s, &s.a, 10), transfer(&s, &s.b, 20)];
    grant(&s, &payments, &under);
    s.client.batch_transfer(&s.token, &s.from, &payments);
    let t = TokenClient::new(&s.env, &s.token);
    assert_eq!(t.balance(&s.a), 10);
    assert_eq!(t.balance(&s.b), 20);
    assert_eq!(t.balance(&s.from), 1_000_000 - 30);
}

#[test]
fn a_tree_that_leaves_out_a_transfer_is_refused_and_nothing_is_paid() {
    let s = strict();
    let payments = two_payments(&s);
    let under = [transfer(&s, &s.a, 10)];
    grant(&s, &payments, &under);
    let r = s.client.try_batch_transfer(&s.token, &s.from, &payments);
    // A host authorization failure, not one of the contract's own errors.
    assert!(matches!(r, Err(Err(_))), "{r:?}");
    let t = TokenClient::new(&s.env, &s.token);
    assert_eq!(t.balance(&s.a), 0);
    assert_eq!(t.balance(&s.from), 1_000_000);
}

#[test]
fn a_tree_for_other_amounts_or_with_no_transfers_under_the_batch_is_refused() {
    let s = strict();
    let payments = two_payments(&s);
    // Authorizing 11 where the batch pays 10 is not the payment that is made.
    let wrong = [transfer(&s, &s.a, 11), transfer(&s, &s.b, 20)];
    grant(&s, &payments, &wrong);
    assert!(matches!(
        s.client.try_batch_transfer(&s.token, &s.from, &payments),
        Err(Err(_))
    ));
    // Authorizing the batch call alone does not authorize what it moves.
    grant(&s, &payments, &[]);
    assert!(matches!(
        s.client.try_batch_transfer(&s.token, &s.from, &payments),
        Err(Err(_))
    ));
    assert_eq!(
        TokenClient::new(&s.env, &s.token).balance(&s.from),
        1_000_000
    );
}
