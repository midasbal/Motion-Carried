//! Timing and count attacks.
use soroban_sdk::{auth::Context, MuxedAddress};
use standing_order_attacks::*;

fn setup(payments: u32) -> (World, u32, MuxedAddress) {
    let w = World::new();
    let mut p = w.params();
    p.payments = payments;
    let rule = w.add_order(&p);
    let to: MuxedAddress = w.payee.clone().into();
    (w, rule, to)
}

fn pay_ctx(w: &World, to: &MuxedAddress) -> Context {
    w.transfer_ctx(&w.token, &w.account, to, AMOUNT)
}

#[test]
fn nothing_pays_before_the_first_due_time() {
    let (w, rule, to) = setup(3);
    for ts in [0, T0, FIRST_DUE - 1000, FIRST_DUE - 1] {
        w.set_ledger_and_time(ts);
        assert_eq!(
            w.check(&w.account, &[pay_ctx(&w, &to)], &[rule]),
            Out::Code(NOT_DUE),
            "ts {ts}"
        );
        w.expect_refused(&w.account, &w.token, rule, &to, AMOUNT, NOT_DUE);
    }
    assert_eq!(w.balance(&w.token, &w.payee), 0);
    assert_eq!(w.order(rule).payments_left, 3);
}

#[test]
fn the_exact_due_second_pays_once_and_the_next_is_a_full_period_later() {
    let (w, rule, to) = setup(3);
    w.set_ledger_and_time(FIRST_DUE);
    assert_eq!(w.pay_e2e(rule, &to, AMOUNT), Out::Ok);
    assert_eq!(w.order(rule).next_due, FIRST_DUE + PERIOD);
    // Same second, next ledger, and every second until the period is up: refused.
    for ts in [FIRST_DUE, FIRST_DUE + 1, FIRST_DUE + PERIOD - 1] {
        w.set_ledger_and_time(ts);
        w.expect_refused(&w.account, &w.token, rule, &to, AMOUNT, NOT_DUE);
    }
    w.set_ledger_and_time(FIRST_DUE + PERIOD);
    assert_eq!(w.pay_e2e(rule, &to, AMOUNT), Out::Ok);
    assert_eq!(w.balance(&w.token, &w.payee), 2 * AMOUNT);
}

#[test]
fn a_late_payment_moves_the_schedule_and_nothing_is_caught_up() {
    let (w, rule, to) = setup(5);
    // Three periods pass with nobody triggering.
    let late = FIRST_DUE + 3 * PERIOD + 17;
    w.set_ledger_and_time(late);
    assert_eq!(w.pay_e2e(rule, &to, AMOUNT), Out::Ok);
    assert_eq!(w.order(rule).next_due, late + PERIOD);
    // The missed periods are not owed: a second payment right after is refused.
    w.set_ledger_and_time(late + 1);
    w.expect_refused(&w.account, &w.token, rule, &to, AMOUNT, NOT_DUE);
    w.set_ledger_and_time(late + PERIOD - 1);
    w.expect_refused(&w.account, &w.token, rule, &to, AMOUNT, NOT_DUE);
    assert_eq!(w.balance(&w.token, &w.payee), AMOUNT);
}

#[test]
fn never_more_than_the_fixed_number_of_payments() {
    let (w, rule, to) = setup(3);
    let mut t = FIRST_DUE;
    for i in 0..3 {
        w.set_ledger_and_time(t);
        assert_eq!(w.pay_e2e(rule, &to, AMOUNT), Out::Ok, "payment {i}");
        t += PERIOD;
    }
    assert_eq!(w.order(rule).payments_left, 0);
    for extra in [t, t + 10 * PERIOD, t + 1_000_000_000] {
        w.set_ledger_and_time(extra);
        w.expect_refused(&w.account, &w.token, rule, &to, AMOUNT, FINISHED);
    }
    assert_eq!(w.balance(&w.token, &w.payee), 3 * AMOUNT);
    assert_eq!(w.order(rule).payments_left, 0);
}

#[test]
fn a_single_payment_order_pays_once() {
    let (w, rule, to) = setup(1);
    w.set_ledger_and_time(FIRST_DUE);
    assert_eq!(w.pay_e2e(rule, &to, AMOUNT), Out::Ok);
    w.set_ledger_and_time(FIRST_DUE + 100 * PERIOD);
    w.expect_refused(&w.account, &w.token, rule, &to, AMOUNT, FINISHED);
    assert_eq!(w.balance(&w.token, &w.payee), AMOUNT);
}

#[test]
fn many_calls_in_one_ledger_pay_once_at_most() {
    let (w, rule, to) = setup(3);
    w.set_ledger_and_time(FIRST_DUE + 5);
    // Two contexts for the same order in one authorization (declared twice).
    let c = pay_ctx(&w, &to);
    assert_eq!(
        w.check(&w.account, &[c.clone(), c.clone()], &[rule, rule]),
        Out::Code(NOT_DUE)
    );
    assert_eq!(
        w.check(
            &w.account,
            &[c.clone(), c.clone(), c.clone()],
            &[rule, rule, rule]
        ),
        Out::Code(NOT_DUE)
    );
    assert_eq!(w.order(rule).payments_left, 3);
    // Real transaction: a contract calls transfer twice under an entry whose tree declares it twice.
    let att = w.env.register(Attacker, ());
    let node1 = transfer_node(&w.env, &w.token, &w.account, &to, AMOUNT);
    let mut root = node1.clone();
    root.subs.push(node1.clone());
    let e = entry(&w.env, &w.account, &root, &[rule, rule], 11);
    w.env.set_auths(&[e]);
    // The call fails as a whole (the declared tree is refused) or pays at most once; either answer
    // is acceptable, so only what it left behind is asserted.
    let _ = AttackerClient::new(&w.env, &att).try_pay_many(&w.token, &w.account, &to, &AMOUNT, &2);
    assert!(w.balance(&w.token, &w.payee) <= AMOUNT);
    assert!(w.order(rule).payments_left >= 2);
}

#[test]
fn a_contract_cannot_pay_twice_with_one_entry() {
    let (w, rule, to) = setup(3);
    w.set_ledger_and_time(FIRST_DUE);
    let att = w.env.register(Attacker, ());
    let node = transfer_node(&w.env, &w.token, &w.account, &to, AMOUNT);
    let e = entry(&w.env, &w.account, &node, &[rule], 12);
    w.env.set_auths(&[e]);
    // The attacker contract is the invoker; the entry authorizes exactly one transfer.
    // Whether the call fails as a whole or pays once, nothing but one payment may remain.
    let _ = AttackerClient::new(&w.env, &att).try_pay_many(&w.token, &w.account, &to, &AMOUNT, &3);
    assert!(w.balance(&w.token, &w.payee) <= AMOUNT);
    assert!(w.order(rule).payments_left >= 2);
}

#[test]
fn two_transactions_in_one_ledger_pay_once() {
    let (w, rule, to) = setup(3);
    w.set_ledger_and_time(FIRST_DUE);
    assert_eq!(
        w.pay_e2e_from(&w.account, &w.token, rule, &to, AMOUNT, 21),
        Out::Ok
    );
    // Same ledger, second entry with a fresh nonce.
    w.expect_refused(&w.account, &w.token, rule, &to, AMOUNT, NOT_DUE);
    assert_eq!(w.balance(&w.token, &w.payee), AMOUNT);
}

#[test]
fn a_used_entry_cannot_be_replayed() {
    let (w, rule, to) = setup(3);
    w.set_ledger_and_time(FIRST_DUE);
    let node = transfer_node(&w.env, &w.token, &w.account, &to, AMOUNT);
    let e = entry(&w.env, &w.account, &node, &[rule], 31);
    w.env.set_auths(core::slice::from_ref(&e));
    let c = soroban_sdk::token::TokenClient::new(&w.env, &w.token);
    assert!(c.try_transfer(&w.account, &to, &AMOUNT).is_ok());
    // Next period, the very same entry again.
    w.set_ledger_and_time(FIRST_DUE + PERIOD);
    w.env.set_auths(&[e]);
    let r = c.try_transfer(&w.account, &to, &AMOUNT);
    // The host refuses the used nonce, so the replay moves nothing.
    assert_ne!(
        flat(r),
        Out::Ok,
        "a used authorization entry must not authorize again"
    );
    assert_eq!(
        w.balance(&w.token, &w.payee),
        AMOUNT,
        "only the first transfer paid"
    );
    assert_eq!(
        w.order(rule).payments_left,
        2,
        "the replay did not spend a slot"
    );
}

#[test]
fn a_swallowed_failure_after_the_check_leaves_no_state() {
    // The account is short of funds: the transfer fails after the policy approved it.
    let (w, rule, to) = setup(3);
    w.set_ledger_and_time(FIRST_DUE);
    let drain = w.attacker.clone();
    // Drain the account first (setup step, governed).
    w.governed(|| {
        soroban_sdk::token::TokenClient::new(&w.env, &w.token)
            .transfer(&w.account, &drain, &10_000);
    });
    assert_eq!(w.balance(&w.token, &w.account), 0);
    let att = w.env.register(Attacker, ());
    let node = transfer_node(&w.env, &w.token, &w.account, &to, AMOUNT);
    let e = entry(&w.env, &w.account, &node, &[rule], 41);
    w.env.set_auths(&[e]);
    let ok = AttackerClient::new(&w.env, &att).pay_swallow(&w.token, &w.account, &to, &AMOUNT);
    assert!(!ok);
    assert_eq!(
        w.order(rule).payments_left,
        3,
        "a failed transfer keeps its slot"
    );
    assert_eq!(w.order(rule).next_due, FIRST_DUE);
    // Fund again and pay in the same ledger: works, nothing was burned.
    w.governed(|| {
        soroban_sdk::token::TokenClient::new(&w.env, &w.token).transfer(
            &w.attacker,
            &w.account,
            &10_000,
        );
    });
    assert_eq!(
        w.pay_e2e_from(&w.account, &w.token, rule, &to, AMOUNT, 42),
        Out::Ok
    );
}

#[test]
fn time_overflow_is_refused_at_install_and_at_payment() {
    let w = World::new();
    let to: MuxedAddress = w.payee.clone().into();
    let _ = to;
    let mut p = w.params();
    // Start beyond what the entry can be kept alive for.
    p.first_due = T0 + LIMIT_SECONDS + 1;
    assert_eq!(
        w.try_add_order(&w.account, &w.token, &p),
        Err(Out::Code(BEYOND_LIFETIME))
    );
    p.first_due = u64::MAX;
    assert_eq!(
        w.try_add_order(&w.account, &w.token, &p),
        Err(Out::Code(BEYOND_LIFETIME))
    );
    p.first_due = FIRST_DUE;
    p.period_seconds = u64::MAX;
    assert_eq!(
        w.try_add_order(&w.account, &w.token, &p),
        Err(Out::Code(BEYOND_LIFETIME))
    );
    p.period_seconds = LIMIT_SECONDS + 1;
    assert_eq!(
        w.try_add_order(&w.account, &w.token, &p),
        Err(Out::Code(BEYOND_LIFETIME))
    );
    p.period_seconds = 59;
    assert_eq!(
        w.try_add_order(&w.account, &w.token, &p),
        Err(Out::Code(INVALID_ORDER))
    );
    // Payment at the end of time.
    let mut p = w.params();
    p.first_due = 0;
    p.period_seconds = 3600;
    let rule = w.try_add_order(&w.account, &w.token, &p).unwrap();
    w.set_ledger_and_time(u64::MAX - 10);
    let c = w.transfer_ctx(&w.token, &w.account, &w.payee.clone().into(), AMOUNT);
    assert_eq!(w.check(&w.account, &[c], &[rule]), Out::Code(MATH_OVERFLOW));
    assert_eq!(w.order(rule).payments_left, 3);
}
