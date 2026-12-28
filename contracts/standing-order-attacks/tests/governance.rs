//! Install and removal through the account's own rule changes, and what later rule edits do.
use soroban_sdk::{
    testutils::Address as _, vec as svec, Address, BytesN, IntoVal, Map, MuxedAddress,
    String as SString, Val, Vec,
};
use standing_order_attacks::*;

fn add_raw(
    w: &World,
    ty: ContextRuleType,
    signers: Vec<Signer>,
    pol: Map<Address, Val>,
) -> Result<u32, Out> {
    w.env.mock_all_auths();
    let r = w.acct(&w.account).try_add_context_rule(
        &ty,
        &SString::from_str(&w.env, "x"),
        &None,
        &signers,
        &pol,
    );
    w.no_mock();
    match r {
        Ok(Ok(rule)) => Ok(rule.id),
        other => Err(flat(other)),
    }
}

fn pol(w: &World, p: &StandingOrderParams) -> Map<Address, Val> {
    let mut m = Map::new(&w.env);
    m.set(w.policy.clone(), p.into_val(&w.env));
    m
}

#[test]
fn bad_parameters_are_refused_by_the_real_account_rule_change() {
    let w = World::new();
    let base = w.params();
    let cases: std::vec::Vec<(&str, StandingOrderParams, u32)> = std::vec![
        (
            "amount zero",
            StandingOrderParams {
                amount: 0,
                ..base.clone()
            },
            INVALID_ORDER
        ),
        (
            "amount negative",
            StandingOrderParams {
                amount: -1,
                ..base.clone()
            },
            INVALID_ORDER
        ),
        (
            "no payments",
            StandingOrderParams {
                payments: 0,
                ..base.clone()
            },
            INVALID_ORDER
        ),
        (
            "too many payments",
            StandingOrderParams {
                payments: 1001,
                ..base.clone()
            },
            INVALID_ORDER
        ),
        (
            "period one second short",
            StandingOrderParams {
                period_seconds: 59,
                ..base.clone()
            },
            INVALID_ORDER
        ),
        (
            "period zero",
            StandingOrderParams {
                period_seconds: 0,
                ..base.clone()
            },
            INVALID_ORDER
        ),
        (
            "period too long",
            StandingOrderParams {
                period_seconds: LIMIT_SECONDS + 1,
                ..base.clone()
            },
            BEYOND_LIFETIME
        ),
        (
            "start too far",
            StandingOrderParams {
                first_due: T0 + LIMIT_SECONDS + 1,
                ..base.clone()
            },
            BEYOND_LIFETIME
        ),
        (
            "total overflows",
            StandingOrderParams {
                amount: i128::MAX,
                payments: 2,
                ..base.clone()
            },
            MATH_OVERFLOW
        ),
    ];
    for (name, p, code) in cases {
        assert_eq!(
            w.try_add_order(&w.account, &w.token, &p),
            Err(Out::Code(code)),
            "{name}"
        );
    }
    // Limits themselves are accepted.
    for p in [
        StandingOrderParams {
            payments: 1000,
            ..base.clone()
        },
        StandingOrderParams {
            period_seconds: 60,
            ..base.clone()
        },
        StandingOrderParams {
            period_seconds: LIMIT_SECONDS,
            ..base.clone()
        },
        StandingOrderParams {
            first_due: T0 + LIMIT_SECONDS,
            ..base.clone()
        },
        StandingOrderParams {
            first_due: 0,
            ..base.clone()
        },
        StandingOrderParams {
            amount: i128::MAX / 1000,
            payments: 1000,
            ..base.clone()
        },
    ] {
        assert!(w.try_add_order(&w.account, &w.token, &p).is_ok());
    }
    // Nothing refused left an order or a rule behind.
    assert_eq!(w.acct(&w.account).get_context_rules_count(), 1 + 6);
}

#[test]
fn rules_of_the_wrong_shape_are_refused() {
    let w = World::new();
    let p = w.params();
    // Default scope, create-contract scope.
    assert_eq!(
        add_raw(&w, ContextRuleType::Default, Vec::new(&w.env), pol(&w, &p)),
        Err(Out::Code(ONLY_CALL_CONTRACT))
    );
    assert_eq!(
        add_raw(
            &w,
            ContextRuleType::CreateContract(BytesN::from_array(&w.env, &[1; 32])),
            Vec::new(&w.env),
            pol(&w, &p)
        ),
        Err(Out::Code(ONLY_CALL_CONTRACT))
    );
    // With a signer.
    let signers = svec![&w.env, Signer::Delegated(Address::generate(&w.env))];
    assert_eq!(
        add_raw(
            &w,
            ContextRuleType::CallContract(w.token.clone()),
            signers,
            pol(&w, &p)
        ),
        Err(Out::Code(RULE_HAS_SIGNERS))
    );
    // With a second policy next to it.
    let other = w.env.register(OpenPolicy, ());
    let mut two = pol(&w, &p);
    two.set(other.clone(), 0u32.into_val(&w.env));
    assert_eq!(
        add_raw(
            &w,
            ContextRuleType::CallContract(w.token.clone()),
            Vec::new(&w.env),
            two
        ),
        Err(Out::Code(RULE_HAS_OTHER_POLICIES))
    );
    // Token is the account or the policy.
    assert_eq!(
        w.try_add_order(&w.account, &w.account, &p),
        Err(Out::Code(INVALID_ORDER))
    );
    assert_eq!(
        w.try_add_order(&w.account, &w.policy, &p),
        Err(Out::Code(INVALID_ORDER))
    );
    // Added to an existing rule that has a signer (the admin rule).
    w.env.mock_all_auths();
    let r = w
        .acct(&w.account)
        .try_add_policy(&0, &w.policy, &p.into_val(&w.env));
    w.no_mock();
    assert_eq!(flat(r), Out::Code(ONLY_CALL_CONTRACT));
    assert_eq!(w.acct(&w.account).get_context_rules_count(), 1);
}

#[test]
fn a_rule_that_gets_a_second_policy_or_policy_added_later_is_only_narrowed() {
    let w = World::new();
    let rule = w.add_order(&w.params());
    // A second policy that always refuses would stop everything; the open one changes nothing.
    let open = w.env.register(OpenPolicy, ());
    w.env.mock_all_auths();
    w.acct(&w.account)
        .add_policy(&rule, &open, &0u32.into_val(&w.env));
    w.no_mock();
    let to: MuxedAddress = w.payee.clone().into();
    w.set_ledger_and_time(FIRST_DUE);
    // Other terms are still refused.
    w.expect_refused(
        &w.account,
        &w.token,
        rule,
        &w.attacker.clone().into(),
        AMOUNT,
        WRONG_PAYEE,
    );
    assert_eq!(w.pay_e2e(rule, &to, AMOUNT), Out::Ok);
    assert_eq!(w.balance(&w.token, &w.payee), AMOUNT);
}

#[test]
fn adding_a_signer_later_widens_nothing() {
    let w = World::new();
    let rule = w.add_order(&w.params());
    let extra = Address::generate(&w.env);
    w.env.mock_all_auths();
    w.acct(&w.account)
        .add_signer(&rule, &Signer::Delegated(extra.clone()));
    w.no_mock();
    w.set_ledger_and_time(FIRST_DUE);
    let evil: MuxedAddress = w.attacker.clone().into();
    // Even with the signer's name in the payload (no proof), other terms are refused.
    w.expect_refused(&w.account, &w.token, rule, &evil, AMOUNT, WRONG_PAYEE);
    w.expect_refused(
        &w.account,
        &w.token,
        rule,
        &w.payee.clone().into(),
        AMOUNT + 1,
        WRONG_AMOUNT,
    );
    assert_eq!(w.pay_e2e(rule, &w.payee.clone().into(), AMOUNT), Out::Ok);
    assert_eq!(w.balance(&w.token, &w.attacker), 0);
}

#[test]
fn removing_the_rule_deletes_the_order_and_the_rule_id_is_never_reused() {
    let w = World::new();
    let rule = w.add_order(&w.params());
    let to: MuxedAddress = w.payee.clone().into();
    w.set_ledger_and_time(FIRST_DUE);
    assert_eq!(w.pay_e2e(rule, &to, AMOUNT), Out::Ok);
    w.env.mock_all_auths();
    w.acct(&w.account).remove_context_rule(&rule);
    w.no_mock();
    assert_eq!(w.try_order_of(&w.account, rule), Out::Code(NOT_INSTALLED));
    w.set_ledger_and_time(FIRST_DUE + PERIOD);
    let c = w.transfer_ctx(&w.token, &w.account, &to, AMOUNT);
    assert_eq!(
        w.check(&w.account, &[c], &[rule]),
        Out::Code(RULE_NOT_FOUND)
    );
    // A new order gets a new id, with fresh counters of its own; the old id stays dead.
    let again = w.add_order(&w.params());
    assert_ne!(again, rule);
    assert_eq!(w.order(again).payments_left, 3);
    assert_eq!(w.try_order_of(&w.account, rule), Out::Code(NOT_INSTALLED));
    let c = w.transfer_ctx(&w.token, &w.account, &to, AMOUNT);
    assert_eq!(
        w.check(&w.account, &[c], &[rule]),
        Out::Code(RULE_NOT_FOUND)
    );
}

#[test]
fn removing_only_the_policy_deletes_the_order() {
    let w = World::new();
    let rule = w.add_order(&w.params());
    let extra = Address::generate(&w.env);
    w.env.mock_all_auths();
    w.acct(&w.account)
        .add_signer(&rule, &Signer::Delegated(extra));
    let pid = w.acct(&w.account).get_policy_id(&w.policy);
    w.acct(&w.account).remove_policy(&rule, &pid);
    w.no_mock();
    assert_eq!(w.try_order_of(&w.account, rule), Out::Code(NOT_INSTALLED));
    // The rule now needs its signer: anyone without the signer's authorization pays nothing.
    w.set_ledger_and_time(FIRST_DUE);
    let c = w.transfer_ctx(&w.token, &w.account, &w.attacker.clone().into(), 10_000);
    assert_eq!(w.check(&w.account, &[c], &[rule]), Out::Code(UNVALIDATED));
}

#[test]
fn a_rule_cannot_end_up_with_no_signers_and_no_policy() {
    // If it could, the rule would let anyone move any amount of the token.
    let w = World::new();
    let rule = w.add_order(&w.params());
    let pid = w.acct(&w.account).get_policy_id(&w.policy);
    w.env.mock_all_auths();
    let r = w.acct(&w.account).try_remove_policy(&rule, &pid);
    w.no_mock();
    assert_eq!(flat(r), Out::Code(3004));
    assert_eq!(w.order(rule).payments_left, 3);
}

#[test]
fn a_reinstall_over_a_live_order_is_refused_and_counters_never_reset() {
    let w = World::new();
    let rule = w.add_order(&w.params());
    let to: MuxedAddress = w.payee.clone().into();
    w.set_ledger_and_time(FIRST_DUE);
    assert_eq!(w.pay_e2e(rule, &to, AMOUNT), Out::Ok);
    // Governance cannot add the policy twice (account), and a direct install call needs the account.
    w.env.mock_all_auths();
    let r = w
        .acct(&w.account)
        .try_add_policy(&rule, &w.policy, &w.params().into_val(&w.env));
    assert_eq!(flat(r), Out::Code(3009));
    // Direct install by the account itself over the live key: refused by the policy.
    let rule_val = w.acct(&w.account).get_context_rule(&rule);
    let e = &w.env;
    let r = e.try_invoke_contract::<Val, soroban_sdk::Error>(
        &w.policy,
        &soroban_sdk::Symbol::new(e, "install"),
        svec![
            e,
            w.params().into_val(e),
            rule_val.into_val(e),
            w.account.to_val()
        ],
    );
    assert!(r.is_err());
    assert_eq!(w.order(rule).payments_left, 2);
}

#[test]
fn rule_expiry_stops_payments_and_extending_it_restores_them_without_touching_counters() {
    let w = World::new();
    w.env.mock_all_auths();
    let seq = w.env.ledger().sequence();
    let mut m = Map::new(&w.env);
    m.set(w.policy.clone(), w.params().into_val(&w.env));
    let rule = w
        .acct(&w.account)
        .add_context_rule(
            &ContextRuleType::CallContract(w.token.clone()),
            &SString::from_str(&w.env, "o"),
            &Some(seq + 5),
            &Vec::new(&w.env),
            &m,
        )
        .id;
    w.no_mock();
    let to: MuxedAddress = w.payee.clone().into();
    w.set_time(FIRST_DUE);
    assert_eq!(w.pay_e2e(rule, &to, AMOUNT), Out::Ok);
    for _ in 0..10 {
        w.next_ledger();
    }
    w.set_time(FIRST_DUE + PERIOD);
    w.expect_refused(&w.account, &w.token, rule, &to, AMOUNT, UNVALIDATED);
    assert_eq!(w.order(rule).payments_left, 2);
    w.env.mock_all_auths();
    w.acct(&w.account)
        .update_context_rule_valid_until(&rule, &Some(w.env.ledger().sequence() + 50));
    w.no_mock();
    assert_eq!(w.pay_e2e(rule, &to, AMOUNT), Out::Ok);
    assert_eq!(w.order(rule).payments_left, 1);
}

#[test]
fn a_rule_that_ends_before_the_first_payment_is_accepted_but_can_never_pay() {
    // The policy does not read the rule's end; the account refuses its contexts once it has passed.
    let w = World::new();
    w.env.mock_all_auths();
    let seq = w.env.ledger().sequence();
    let mut m = Map::new(&w.env);
    m.set(w.policy.clone(), w.params().into_val(&w.env));
    let rule = w
        .acct(&w.account)
        .try_add_context_rule(
            &ContextRuleType::CallContract(w.token.clone()),
            &SString::from_str(&w.env, "o"),
            &Some(seq + 2),
            &Vec::new(&w.env),
            &m,
        )
        .unwrap()
        .unwrap()
        .id;
    w.no_mock();
    for _ in 0..5 {
        w.next_ledger();
    }
    w.set_time(FIRST_DUE);
    w.expect_refused(
        &w.account,
        &w.token,
        rule,
        &w.payee.clone().into(),
        AMOUNT,
        UNVALIDATED,
    );
}

#[test]
fn a_call_on_the_policy_contract_itself_is_not_authorized_by_an_order_rule() {
    let w = World::new();
    let rule = w.add_order(&w.params());
    w.set_ledger_and_time(FIRST_DUE);
    let e = &w.env;
    let rule_val = w.acct(&w.account).get_context_rule(&rule);
    for f in ["install", "uninstall", "enforce", "get_order"] {
        let c = w.ctx(
            &w.policy,
            f,
            svec![e, rule_val.clone().into_val(e), w.account.to_val()],
        );
        assert_eq!(
            w.check(&w.account, &[c], &[rule]),
            Out::Code(UNVALIDATED),
            "{f}"
        );
    }
}
