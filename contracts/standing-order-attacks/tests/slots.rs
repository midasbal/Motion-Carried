//! Declared but unrun payments, slot burning, starvation, expiry of stored entries.
use soroban_sdk::testutils::{storage::Persistent as _, Ledger as _};
use soroban_sdk::{
    token::TokenClient, Address, Env, IntoVal, Map, MuxedAddress, String as SString, Symbol, Val,
};
use standing_order_attacks::*;

struct Two {
    w: World,
    r1: u32,
    r2: u32,
    to1: MuxedAddress,
    to2: MuxedAddress,
}

fn two_orders(second_on_token2: bool) -> Two {
    let w = World::new();
    let r1 = w.add_order(&w.params());
    let mut p2 = w.params();
    p2.payee = w.attacker.clone().into();
    p2.amount = 250;
    let tok = if second_on_token2 {
        w.token2.clone()
    } else {
        w.token.clone()
    };
    let r2 = w.try_add_order(&w.account, &tok, &p2).unwrap();
    w.set_ledger_and_time(FIRST_DUE);
    let to1 = w.payee.clone().into();
    let to2 = w.attacker.clone().into();
    Two {
        w,
        r1,
        r2,
        to1,
        to2,
    }
}

#[test]
fn a_declared_but_unrun_payment_of_another_order_cannot_ride_along() {
    for second_on_token2 in [false, true] {
        let t = two_orders(second_on_token2);
        let w = &t.w;
        let tok2 = if second_on_token2 {
            w.token2.clone()
        } else {
            w.token.clone()
        };
        // Root: order one's transfer, which really runs. Child: order two's transfer, which never runs.
        let root1 = transfer_node(&w.env, &w.token, &w.account, &t.to1, AMOUNT);
        let child2 = transfer_node(&w.env, &tok2, &w.account, &t.to2, 250);
        let mut root = root1.clone();
        root.subs.push(child2.clone());
        let e = entry(&w.env, &w.account, &root, &[t.r1, t.r2], 301);
        w.env.set_auths(&[e]);
        let r = TokenClient::new(&w.env, &w.token).try_transfer(&w.account, &t.to1, &AMOUNT);
        assert!(r.is_err(), "the doubled tree must not go through");
        assert_eq!(w.order(t.r1).payments_left, 3);
        assert_eq!(w.order(t.r2).payments_left, 3);
        assert_eq!(w.balance(&w.token, &w.payee), 0);
        // The direct check names the guard.
        let c1 = w.transfer_ctx(&w.token, &w.account, &t.to1, AMOUNT);
        let c2 = w.transfer_ctx(&tok2, &w.account, &t.to2, 250);
        assert_eq!(
            w.check(&w.account, &[c1.clone(), c2.clone()], &[t.r1, t.r2]),
            Out::Code(ONCE_PER_LEDGER)
        );
        assert_eq!(
            w.check(&w.account, &[c2, c1], &[t.r2, t.r1]),
            Out::Code(ONCE_PER_LEDGER)
        );
        assert_eq!(w.order(t.r2).payments_left, 3);
    }
}

#[test]
fn the_declared_payment_alone_cannot_be_slipped_in_under_a_second_entry() {
    // Two entries in one transaction: one for each order. Each runs its own transfer or none.
    let t = two_orders(false);
    let w = &t.w;
    let n1 = transfer_node(&w.env, &w.token, &w.account, &t.to1, AMOUNT);
    let n2 = transfer_node(&w.env, &w.token, &w.account, &t.to2, 250);
    let e1 = entry(&w.env, &w.account, &n1, &[t.r1], 311);
    let e2 = entry(&w.env, &w.account, &n2, &[t.r2], 312);
    w.env.set_auths(&[e1, e2]);
    // Only order one's transfer runs. Entry two is never consulted: its slot is untouched.
    let ok = TokenClient::new(&w.env, &w.token).try_transfer(&w.account, &t.to1, &AMOUNT);
    assert!(ok.is_ok());
    assert_eq!(w.order(t.r1).payments_left, 2);
    assert_eq!(w.order(t.r2).payments_left, 3);
}

#[test]
fn two_orders_due_together_pay_one_per_ledger() {
    let t = two_orders(false);
    let w = &t.w;
    assert_eq!(w.pay_e2e(t.r1, &t.to1, AMOUNT), Out::Ok);
    // A stranger paying order one first delays order two by a ledger. Liveness only.
    w.expect_refused(&w.account, &w.token, t.r2, &t.to2, 250, ONCE_PER_LEDGER);
    w.next_ledger();
    assert_eq!(w.pay_e2e(t.r2, &t.to2, 250), Out::Ok);
}

#[test]
fn a_declared_payment_can_ride_a_root_that_a_signerless_open_rule_authorizes() {
    // Not the order's own doing: the account has another rule that anyone can use (here a policy
    // that accepts everything, on the second token). Then a declared, never-run payment of the
    // order can sit under that root and its slot is spent with no money moved.
    let w = World::new();
    let r1 = w.add_order(&w.params());
    let open = w.env.register(OpenPolicy, ());
    w.env.mock_all_auths();
    let mut m: Map<Address, Val> = Map::new(&w.env);
    m.set(open, 0u32.into_val(&w.env));
    let open_rule = w
        .acct(&w.account)
        .add_context_rule(
            &ContextRuleType::CallContract(w.token2.clone()),
            &SString::from_str(&w.env, "open"),
            &None,
            &soroban_sdk::Vec::new(&w.env),
            &m,
        )
        .id;
    w.no_mock();
    w.set_ledger_and_time(FIRST_DUE);
    let to1: MuxedAddress = w.payee.clone().into();
    let me: MuxedAddress = w.attacker.clone().into();
    // Root: the open rule's own transfer of token2 (which anyone can already trigger by design of that rule).
    let mut root = transfer_node(&w.env, &w.token2, &w.account, &me, 1);
    root.subs
        .push(transfer_node(&w.env, &w.token, &w.account, &to1, AMOUNT));
    let e = entry(&w.env, &w.account, &root, &[open_rule, r1], 321);
    w.env.set_auths(&[e]);
    let r = TokenClient::new(&w.env, &w.token2).try_transfer(&w.account, &me, &1);
    // Known and stated in the README: the declared payment never runs, yet its slot is spent.
    assert_eq!(flat(r), Out::Ok);
    assert_eq!(
        w.order(r1).payments_left,
        2,
        "the declared payment's slot is spent"
    );
    assert_eq!(w.balance(&w.token, &w.payee), 0, "and no money moved");
}

#[test]
fn order_entry_ttl_covers_the_period() {
    let w = World::new();
    w.env
        .ledger()
        .with_mut(|l| l.min_persistent_entry_ttl = 100);
    let key = StorageKeyView::order(&w.env, &w.account, 1);
    let rule = w.add_order(&w.params());
    assert_eq!(rule, 1);
    let ttl = w
        .env
        .as_contract(&w.policy, || w.env.storage().persistent().get_ttl(&key));
    // The entry must outlive its period: left at the host's minimum (100) it would be archived first.
    assert!(
        u64::from(ttl) >= PERIOD,
        "ttl {ttl} does not cover a one hour period"
    );
    let mut p = w.params();
    p.period_seconds = LIMIT_SECONDS;
    let rule2 = w.add_order(&p);
    let key2 = StorageKeyView::order(&w.env, &w.account, rule2);
    let ttl2 = w
        .env
        .as_contract(&w.policy, || w.env.storage().persistent().get_ttl(&key2));
    assert_eq!(
        ttl2,
        w.env.storage().max_ttl(),
        "a period beyond what the network can hold gets the most it can"
    );
}

pub struct StorageKeyView;
impl StorageKeyView {
    /// The policy's storage key for one order: the vector `["Order", account, rule id]`.
    pub fn order(e: &Env, a: &Address, id: u32) -> soroban_sdk::Vec<Val> {
        soroban_sdk::vec![
            e,
            Symbol::new(e, "Order").to_val(),
            a.to_val(),
            id.into_val(e)
        ]
    }
}
