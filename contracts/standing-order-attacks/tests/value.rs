//! Value attacks: other amount, payee, token, function, shape, sender, context kind.
use soroban_sdk::{
    testutils::Address as _, vec as svec, xdr, Address, BytesN, IntoVal, MuxedAddress, Symbol, Val,
};
use standing_order_attacks::*;

fn due_world() -> (World, u32) {
    let w = World::new();
    let rule = w.add_order(&w.params());
    w.set_ledger_and_time(FIRST_DUE);
    (w, rule)
}

fn untouched(w: &World, rule: u32) {
    assert_eq!(w.order(rule).payments_left, 3);
    assert_eq!(w.order(rule).next_due, FIRST_DUE);
    assert_eq!(w.balance(&w.token, &w.payee), 0);
    assert_eq!(w.balance(&w.token, &w.attacker), 0);
    assert_eq!(w.balance(&w.token, &w.account), 10_000);
}

#[test]
fn other_amounts_never_pass_end_to_end() {
    let (w, rule) = due_world();
    let to: MuxedAddress = w.payee.clone().into();
    for a in [
        AMOUNT + 1,
        AMOUNT - 1,
        0,
        -AMOUNT,
        1,
        2 * AMOUNT,
        10_000,
        i128::MAX,
        i128::MIN,
    ] {
        w.expect_refused(&w.account, &w.token, rule, &to, a, WRONG_AMOUNT);
    }
    untouched(&w, rule);
}

#[test]
fn other_payees_never_pass_end_to_end() {
    let (w, rule) = due_world();
    let to: MuxedAddress = w.attacker.clone().into();
    w.expect_refused(&w.account, &w.token, rule, &to, AMOUNT, WRONG_PAYEE);
    // The attacker's own address with a memo id, and the payee with a memo id when the order has none.
    let m = w.muxed(&w.attacker, 1);
    w.expect_refused(&w.account, &w.token, rule, &m, AMOUNT, WRONG_PAYEE);
    let m = w.muxed(&w.payee, 1);
    w.expect_refused(&w.account, &w.token, rule, &m, AMOUNT, WRONG_PAYEE);
    untouched(&w, rule);
}

#[test]
fn memo_id_is_part_of_the_payee() {
    let w = World::new();
    let mut p = w.params();
    p.payee = w.muxed(&w.payee, 7);
    let rule = w.add_order(&p);
    w.set_ledger_and_time(FIRST_DUE);
    // Same address, other ids, and no id at all: all refused.
    for to in [
        w.muxed(&w.payee, 8),
        w.muxed(&w.payee, 0),
        w.muxed(&w.payee, u64::MAX),
        w.payee.clone().into(),
    ] {
        let c = w.transfer_ctx(&w.token, &w.account, &to, AMOUNT);
        assert_eq!(w.check(&w.account, &[c], &[rule]), Out::Code(WRONG_PAYEE));
    }
    assert_eq!(w.order(rule).payments_left, 3);
    // The exact payee passes the policy.
    let c = w.transfer_ctx(&w.token, &w.account, &w.muxed(&w.payee, 7), AMOUNT);
    assert_eq!(w.check(&w.account, &[c], &[rule]), Out::Ok);
    assert_eq!(w.order(rule).payments_left, 2);
}

#[test]
fn memo_payee_pays_end_to_end_with_the_exact_id_only() {
    let w = World::new();
    let mut p = w.params();
    p.payee = w.muxed(&w.payee, 7);
    let rule = w.add_order(&p);
    w.set_ledger_and_time(FIRST_DUE);
    w.expect_refused(
        &w.account,
        &w.token,
        rule,
        &w.muxed(&w.payee, 8),
        AMOUNT,
        WRONG_PAYEE,
    );
    assert_eq!(w.pay_e2e(rule, &w.muxed(&w.payee, 7), AMOUNT), Out::Ok);
    assert_eq!(w.balance(&w.token, &w.payee), AMOUNT);
}

#[test]
fn other_token_is_refused_by_the_account_and_by_the_policy() {
    let (w, rule) = due_world();
    let to: MuxedAddress = w.payee.clone().into();
    // Through the real token: token2 with the order's rule id.
    w.expect_refused(&w.account, &w.token2, rule, &to, AMOUNT, UNVALIDATED);
    assert_eq!(w.balance(&w.token2, &w.payee), 0);
    // Directly through the account: another contract, same rule.
    let c = w.transfer_ctx(&w.token2, &w.account, &to, AMOUNT);
    assert_eq!(w.check(&w.account, &[c], &[rule]), Out::Code(UNVALIDATED));
    // Direct enforce with a forged rule claiming token2: needs the account's auth, which is absent.
    untouched(&w, rule);
}

#[test]
fn other_token_functions_are_refused() {
    let (w, rule) = due_world();
    let e = &w.env;
    let spender = Address::generate(e);
    let cases: std::vec::Vec<(&str, soroban_sdk::Vec<Val>)> = vec![
        (
            "approve",
            svec![
                e,
                w.account.to_val(),
                spender.to_val(),
                AMOUNT.into_val(e),
                99_999u32.into_val(e)
            ],
        ),
        (
            "transfer_from",
            svec![
                e,
                spender.to_val(),
                w.account.to_val(),
                w.payee.to_val(),
                AMOUNT.into_val(e)
            ],
        ),
        ("burn", svec![e, w.account.to_val(), AMOUNT.into_val(e)]),
        (
            "burn_from",
            svec![e, spender.to_val(), w.account.to_val(), AMOUNT.into_val(e)],
        ),
        ("clawback", svec![e, w.account.to_val(), AMOUNT.into_val(e)]),
        ("set_admin", svec![e, w.attacker.to_val()]),
        (
            "mint",
            svec![e, w.attacker.to_val(), 1_000_000i128.into_val(e)],
        ),
        (
            "transfer_muxed",
            svec![e, w.account.to_val(), w.payee.to_val(), AMOUNT.into_val(e)],
        ),
        (
            "Transfer",
            svec![e, w.account.to_val(), w.payee.to_val(), AMOUNT.into_val(e)],
        ),
    ]
    .into_iter()
    .collect();
    for (f, args) in cases {
        let c = w.ctx(&w.token, f, args);
        assert_eq!(
            w.check(&w.account, &[c], &[rule]),
            Out::Code(NOT_ALLOWED),
            "fn {f}"
        );
    }
    assert_eq!(w.order(rule).payments_left, 3);
}

#[test]
fn approve_through_the_real_token_is_refused() {
    let (w, rule) = due_world();
    let spender = Address::generate(&w.env);
    let args: soroban_sdk::Vec<Val> = svec![
        &w.env,
        w.account.to_val(),
        spender.to_val(),
        5_000i128.into_val(&w.env),
        99_999u32.into_val(&w.env)
    ];
    let node = Node {
        contract: w.token.clone(),
        fn_name: "approve",
        args,
        subs: vec![].into_iter().collect(),
    };
    let e = entry(&w.env, &w.account, &node, &[rule], 9);
    w.env.set_auths(&[e]);
    let r = soroban_sdk::token::TokenClient::new(&w.env, &w.token)
        .try_approve(&w.account, &spender, &5_000, &99_999);
    assert!(matches!(flat(r), Out::Other(ref s) if s.contains("InvalidAction")));
    let c = w.ctx(
        &w.token,
        "approve",
        svec![
            &w.env,
            w.account.to_val(),
            spender.to_val(),
            5_000i128.into_val(&w.env),
            99_999u32.into_val(&w.env)
        ],
    );
    assert_eq!(w.check(&w.account, &[c], &[rule]), Out::Code(NOT_ALLOWED));
    assert_eq!(
        soroban_sdk::token::TokenClient::new(&w.env, &w.token).allowance(&w.account, &spender),
        0
    );
}

#[test]
fn wrong_shapes_are_refused() {
    let (w, rule) = due_world();
    let e = &w.env;
    let to: MuxedAddress = w.payee.clone().into();
    let good: std::vec::Vec<Val> = vec![w.account.to_val(), to.to_val(), AMOUNT.into_val(e)];
    let mk =
        |v: std::vec::Vec<Val>| w.ctx(&w.token, "transfer", soroban_sdk::Vec::from_slice(e, &v));
    // Fewer and more arguments.
    assert_eq!(
        w.check(&w.account, &[mk(good[..2].to_vec())], &[rule]),
        Out::Code(NOT_ALLOWED)
    );
    assert_eq!(
        w.check(&w.account, &[mk(vec![])], &[rule]),
        Out::Code(NOT_ALLOWED)
    );
    let mut four = good.clone();
    four.push(7u32.into_val(e));
    assert_eq!(
        w.check(&w.account, &[mk(four)], &[rule]),
        Out::Code(NOT_ALLOWED)
    );
    // Wrong types in each position.
    let mut a = good.clone();
    a[0] = 5u32.into_val(e);
    assert_eq!(
        w.check(&w.account, &[mk(a)], &[rule]),
        Out::Code(NOT_ALLOWED)
    );
    let mut a = good.clone();
    a[1] = Symbol::new(e, "payee").to_val();
    assert_eq!(
        w.check(&w.account, &[mk(a)], &[rule]),
        Out::Code(NOT_ALLOWED)
    );
    let mut a = good.clone();
    a[2] = Symbol::new(e, "all").to_val();
    assert_eq!(
        w.check(&w.account, &[mk(a)], &[rule]),
        Out::Code(NOT_ALLOWED)
    );
    assert_eq!(w.order(rule).payments_left, 3);
}

#[test]
fn small_integer_types_for_the_amount_are_refused() {
    let (w, rule) = due_world();
    let e = &w.env;
    let to: MuxedAddress = w.payee.clone().into();
    for v in [
        100u32.into_val(e),
        100i32.into_val(e),
        100u64.into_val(e),
        100i64.into_val(e),
    ] {
        let c = w.ctx(
            &w.token,
            "transfer",
            svec![e, w.account.to_val(), to.to_val(), v],
        );
        // The policy reads the amount as an i128 only: any other integer type is refused outright,
        // so no conversion can make it approve a different amount than the token will move.
        assert_eq!(w.check(&w.account, &[c], &[rule]), Out::Code(NOT_ALLOWED));
    }
}

#[test]
fn other_sender_is_refused() {
    let (w, rule) = due_world();
    let to: MuxedAddress = w.payee.clone().into();
    let c = w.transfer_ctx(&w.token, &w.attacker, &to, AMOUNT);
    assert_eq!(w.check(&w.account, &[c], &[rule]), Out::Code(NOT_ALLOWED));
    let c = w.transfer_ctx(&w.token, &w.policy, &to, AMOUNT);
    assert_eq!(w.check(&w.account, &[c], &[rule]), Out::Code(NOT_ALLOWED));
    assert_eq!(w.order(rule).payments_left, 3);
}

#[test]
fn creating_contracts_and_other_host_contexts_are_refused() {
    let (w, rule) = due_world();
    let e = &w.env;
    let create = soroban_sdk::auth::Context::CreateContractHostFn(
        soroban_sdk::auth::CreateContractHostFnContext {
            executable: soroban_sdk::auth::ContractExecutable::Wasm(BytesN::from_array(
                e, &[3; 32],
            )),
            salt: BytesN::from_array(e, &[4; 32]),
        },
    );
    assert_eq!(
        w.check(&w.account, &[create], &[rule]),
        Out::Code(UNVALIDATED)
    );
    let create2 = soroban_sdk::auth::Context::CreateContractWithCtorHostFn(
        soroban_sdk::auth::CreateContractWithConstructorHostFnContext {
            executable: soroban_sdk::auth::ContractExecutable::Wasm(BytesN::from_array(
                e, &[3; 32],
            )),
            salt: BytesN::from_array(e, &[4; 32]),
            constructor_args: svec![e],
        },
    );
    assert_eq!(
        w.check(&w.account, &[create2], &[rule]),
        Out::Code(UNVALIDATED)
    );
    let _ = xdr::ScErrorType::Contract;
}

#[test]
fn the_accounts_own_functions_are_not_authorized_by_the_order_rule() {
    let (w, rule) = due_world();
    let e = &w.env;
    let to: MuxedAddress = w.payee.clone().into();
    // execute(token, transfer, [account, attacker, 10000]) on the account itself.
    let inner: soroban_sdk::Vec<Val> = svec![
        e,
        w.account.to_val(),
        w.attacker.to_val(),
        10_000i128.into_val(e)
    ];
    let c = w.ctx(
        &w.account,
        "execute",
        svec![
            e,
            w.token.to_val(),
            Symbol::new(e, "transfer").to_val(),
            inner.to_val()
        ],
    );
    assert_eq!(w.check(&w.account, &[c], &[rule]), Out::Code(UNVALIDATED));
    for f in [
        "add_context_rule",
        "add_policy",
        "add_signer",
        "remove_context_rule",
        "upgrade",
        "update_context_rule_valid_until",
    ] {
        let c = w.ctx(&w.account, f, svec![e]);
        assert_eq!(
            w.check(&w.account, &[c], &[rule]),
            Out::Code(UNVALIDATED),
            "{f}"
        );
    }
    let _ = to;
    assert_eq!(w.order(rule).payments_left, 3);
}

#[test]
fn a_mixed_list_fails_as_a_whole() {
    // A good payment context next to a bad one: nothing is kept.
    let (w, rule) = due_world();
    let to: MuxedAddress = w.payee.clone().into();
    let bad: MuxedAddress = w.attacker.clone().into();
    let good = w.transfer_ctx(&w.token, &w.account, &to, AMOUNT);
    let evil = w.transfer_ctx(&w.token, &w.account, &bad, AMOUNT);
    assert_eq!(
        w.check(&w.account, &[good.clone(), evil.clone()], &[rule, rule]),
        Out::Code(WRONG_PAYEE)
    );
    assert_eq!(
        w.check(&w.account, &[evil, good], &[rule, rule]),
        Out::Code(WRONG_PAYEE)
    );
    assert_eq!(w.order(rule).payments_left, 3);
}
