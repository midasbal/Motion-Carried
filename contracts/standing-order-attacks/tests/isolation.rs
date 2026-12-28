//! Another account's or rule's order, direct calls, attacker-built accounts, rule id choice.
use soroban_sdk::{
    testutils::Address as _, token::StellarAssetClient, vec as svec, xdr, Address, IntoVal, Map,
    MuxedAddress, Symbol, Val, Vec,
};
use standing_order_attacks::*;

fn second_account(w: &World) -> (Address, u32) {
    let admin = Address::generate(&w.env);
    let acc = World::new_account(&w.env, &admin);
    w.env.mock_all_auths();
    StellarAssetClient::new(&w.env, &w.token).mint(&acc, &10_000);
    w.no_mock();
    let rule = w.try_add_order(&acc, &w.token, &w.params()).unwrap();
    (acc, rule)
}

#[test]
fn a_payment_for_one_account_leaves_the_other_accounts_order_alone() {
    let w = World::new();
    let a_rule = w.add_order(&w.params());
    let (b, b_rule) = second_account(&w);
    assert_eq!(
        a_rule, b_rule,
        "both accounts have the same rule id, on purpose"
    );
    let to: MuxedAddress = w.payee.clone().into();
    w.set_ledger_and_time(FIRST_DUE);
    assert_eq!(w.pay_e2e(a_rule, &to, AMOUNT), Out::Ok);
    assert_eq!(w.order(a_rule).payments_left, 2);
    assert_eq!(w.order_of(&b, b_rule).payments_left, 3);
    assert_eq!(w.order_of(&b, b_rule).next_due, FIRST_DUE);
    assert_eq!(w.balance(&w.token, &b), 10_000);
    // B pays in the same ledger: the one-per-ledger guard is per account, so it works.
    assert_eq!(
        w.pay_e2e_from(&b, &w.token, b_rule, &to, AMOUNT, 0),
        Out::Ok
    );
    assert_eq!(w.order(a_rule).payments_left, 2);
    assert_eq!(w.order_of(&b, b_rule).payments_left, 2);
}

#[test]
fn an_entry_for_one_account_cannot_move_the_other_accounts_money() {
    let w = World::new();
    let a_rule = w.add_order(&w.params());
    let (b, b_rule) = second_account(&w);
    let to: MuxedAddress = w.payee.clone().into();
    w.set_ledger_and_time(FIRST_DUE);
    // Entry says account A, but the transfer is from B: the host finds no matching entry for B.
    let node = transfer_node(&w.env, &w.token, &w.account, &to, AMOUNT);
    let e = entry(&w.env, &w.account, &node, &[a_rule], 91);
    w.env.set_auths(&[e]);
    let r = soroban_sdk::token::TokenClient::new(&w.env, &w.token).try_transfer(&b, &to, &AMOUNT);
    assert!(matches!(flat(r), Out::Other(_)));
    assert_eq!(w.balance(&w.token, &b), 10_000);
    assert_eq!(w.order_of(&b, b_rule).payments_left, 3);
    // The same through __check_auth of B with A's rule id: A's rule id does not exist in B's rule space the same way; use a bogus id.
    let c = w.transfer_ctx(&w.token, &b, &to, AMOUNT);
    assert_eq!(w.check(&b, &[c], &[b_rule + 5]), Out::Code(RULE_NOT_FOUND));
}

#[test]
fn another_rule_of_the_same_account_cannot_pay_this_orders_terms() {
    let w = World::new();
    let r1 = w.add_order(&w.params());
    let mut p2 = w.params();
    p2.payee = w.attacker.clone().into();
    p2.amount = 250;
    let r2 = w.add_order(&p2);
    assert_ne!(r1, r2);
    w.set_ledger_and_time(FIRST_DUE);
    let order1_to: MuxedAddress = w.payee.clone().into();
    let order2_to: MuxedAddress = w.attacker.clone().into();
    // Order 1's terms through rule 2, order 2's terms through rule 1, and mixes.
    for (rule, to, amt, code) in [
        (r2, &order1_to, AMOUNT, WRONG_PAYEE),
        (r1, &order2_to, 250, WRONG_PAYEE),
        (r1, &order1_to, 250, WRONG_AMOUNT),
        (r2, &order2_to, AMOUNT, WRONG_AMOUNT),
    ] {
        w.expect_refused(&w.account, &w.token, rule, to, amt, code);
    }
    assert_eq!(w.order(r1).payments_left, 3);
    assert_eq!(w.order(r2).payments_left, 3);
    // Each pays with its own terms and moves only its own counter.
    assert_eq!(w.pay_e2e(r1, &order1_to, AMOUNT), Out::Ok);
    assert_eq!(w.order(r1).payments_left, 2);
    assert_eq!(w.order(r2).payments_left, 3);
    // Same ledger: the second order has to wait for the next ledger.
    w.expect_refused(&w.account, &w.token, r2, &order2_to, 250, ONCE_PER_LEDGER);
    w.next_ledger();
    assert_eq!(w.pay_e2e(r2, &order2_to, 250), Out::Ok);
    assert_eq!(w.order(r2).payments_left, 2);
    assert_eq!(w.balance(&w.token, &w.payee), AMOUNT);
    assert_eq!(w.balance(&w.token, &w.attacker), 250);
}

#[test]
fn the_default_rule_and_rules_that_do_not_exist_authorize_nothing() {
    let w = World::new();
    let rule = w.add_order(&w.params());
    w.set_ledger_and_time(FIRST_DUE);
    let evil: MuxedAddress = w.attacker.clone().into();
    let c = w.transfer_ctx(&w.token, &w.account, &evil, 10_000);
    // Rule 0 is the account's admin rule: it needs the admin signer.
    assert_eq!(
        w.check(&w.account, core::slice::from_ref(&c), &[0]),
        Out::Code(UNVALIDATED)
    );
    // Claiming the admin signer with empty proof: the admin's own authorization is missing.
    let payload = AuthPayload {
        signers: {
            let mut m = Map::new(&w.env);
            m.set(
                Signer::Delegated(w.admin.clone()),
                soroban_sdk::Bytes::new(&w.env),
            );
            m
        },
        context_rule_ids: Vec::from_slice(&w.env, &[0]),
    };
    let r = w.env.try_invoke_contract_check_auth::<soroban_sdk::Error>(
        &w.account,
        &soroban_sdk::BytesN::from_array(&w.env, &[7; 32]),
        payload.into_val(&w.env),
        &Vec::from_slice(&w.env, core::slice::from_ref(&c)),
    );
    assert!(r.is_err());
    for id in [99, rule + 1, u32::MAX] {
        assert_eq!(
            w.check(&w.account, core::slice::from_ref(&c), &[id]),
            Out::Code(RULE_NOT_FOUND)
        );
    }
    // Wrong number of rule ids.
    assert_eq!(
        w.check(&w.account, core::slice::from_ref(&c), &[rule, rule]),
        Out::Code(3014)
    );
    assert_eq!(
        w.check(&w.account, core::slice::from_ref(&c), &[]),
        Out::Code(3014)
    );
    assert_eq!(w.balance(&w.token, &w.attacker), 0);
}

fn call(w: &World, f: &str, args: Vec<Val>) -> bool {
    w.env
        .try_invoke_contract::<Val, soroban_sdk::Error>(&w.policy, &Symbol::new(&w.env, f), args)
        .is_ok()
}

#[test]
fn nobody_but_the_account_can_call_install_enforce_or_uninstall_for_it() {
    let w = World::new();
    let rule = w.add_order(&w.params());
    w.set_ledger_and_time(FIRST_DUE);
    let rule_val = w.acct(&w.account).get_context_rule(&rule);
    let to: MuxedAddress = w.payee.clone().into();
    let ctx = w.transfer_ctx(&w.token, &w.account, &to, AMOUNT);
    let e = &w.env;
    w.no_mock();
    let none: Vec<Signer> = Vec::new(e);
    assert!(!call(
        &w,
        "enforce",
        svec![
            e,
            ctx.into_val(e),
            none.into_val(e),
            rule_val.clone().into_val(e),
            w.account.to_val()
        ]
    ));
    assert!(!call(
        &w,
        "uninstall",
        svec![e, rule_val.clone().into_val(e), w.account.to_val()]
    ));
    let mut p = w.params();
    p.amount = 1;
    assert!(!call(
        &w,
        "install",
        svec![
            e,
            p.into_val(e),
            rule_val.clone().into_val(e),
            w.account.to_val()
        ]
    ));
    // The same from a contract of the attacker's.
    let att = w.env.register(Attacker, ());
    let ac = AttackerClient::new(e, &att);
    let ctx = w.transfer_ctx(&w.token, &w.account, &to, AMOUNT);
    let a: Vec<Val> = svec![
        e,
        ctx.into_val(e),
        Vec::<Signer>::new(e).into_val(e),
        rule_val.clone().into_val(e),
        w.account.to_val()
    ];
    assert!(!ac.call_raw(&w.policy, &Symbol::new(e, "enforce"), &a));
    let a: Vec<Val> = svec![e, rule_val.into_val(e), w.account.to_val()];
    assert!(!ac.call_raw(&w.policy, &Symbol::new(e, "uninstall"), &a));
    assert_eq!(w.order(rule).payments_left, 3);
    assert_eq!(w.order(rule).next_due, FIRST_DUE);
    // Control: with the account's authorization mocked, the same direct call goes through, so the
    // refusals above were the authorization and nothing else.
    w.env.mock_all_auths();
    let ctx = w.transfer_ctx(&w.token, &w.account, &to, AMOUNT);
    let rule_val = w.acct(&w.account).get_context_rule(&rule);
    assert!(call(
        &w,
        "enforce",
        svec![
            e,
            ctx.into_val(e),
            Vec::<Signer>::new(e).into_val(e),
            rule_val.into_val(e),
            w.account.to_val()
        ]
    ));
    assert_eq!(w.order(rule).payments_left, 2);
}

#[test]
fn an_attacker_built_account_only_ever_touches_its_own_key() {
    let w = World::new();
    let rule = w.add_order(&w.params());
    w.set_ledger_and_time(FIRST_DUE);
    // The attacker has a real account of their own, with its own order, in the same policy deployment.
    let me = Address::generate(&w.env);
    let mine = World::new_account(&w.env, &me);
    w.env.mock_all_auths();
    StellarAssetClient::new(&w.env, &w.token).mint(&mine, &10_000);
    w.no_mock();
    let mut p = w.params();
    p.payee = w.attacker.clone().into();
    let my_rule = w.try_add_order(&mine, &w.token, &p).unwrap();
    assert_eq!(my_rule, rule, "same id, different account");
    // Their order and the victim's order are different entries.
    assert_eq!(
        w.order_of(&mine, my_rule).payee,
        MuxedAddress::from(w.attacker.clone())
    );
    assert_eq!(w.order(rule).payee, MuxedAddress::from(w.payee.clone()));
    // Their account pays them, not the victim's.
    let me_to: MuxedAddress = w.attacker.clone().into();
    assert_eq!(
        w.pay_e2e_from(&mine, &w.token, my_rule, &me_to, AMOUNT, 0),
        Out::Ok
    );
    assert_eq!(w.balance(&w.token, &w.account), 10_000);
    assert_eq!(w.order(rule).payments_left, 3);
    // Their rule's forged id and the victim's address inside a forged rule value need the victim's authorization.
    let forged = w.acct(&mine).get_context_rule(&my_rule);
    let e = &w.env;
    let ctx = w.transfer_ctx(&w.token, &w.account, &me_to, AMOUNT);
    assert!(!call(
        &w,
        "enforce",
        svec![
            e,
            ctx.into_val(e),
            Vec::<Signer>::new(e).into_val(e),
            forged.into_val(e),
            w.account.to_val()
        ]
    ));
    assert_eq!(w.balance(&w.token, &w.attacker), AMOUNT);
}

#[test]
fn get_order_is_a_public_read_of_any_account() {
    let w = World::new();
    let rule = w.add_order(&w.params());
    // A stranger can read the order of any account; there is nothing private in it, and the entry is public on chain anyway.
    let o = w.order_of(&w.account, rule);
    assert_eq!(o.amount, AMOUNT);
    assert_eq!(
        w.try_order_of(&w.account, rule + 1),
        Out::Code(NOT_INSTALLED)
    );
    assert_eq!(w.try_order_of(&w.attacker, rule), Out::Code(NOT_INSTALLED));
    let _ = xdr::ScErrorType::Contract;
}
