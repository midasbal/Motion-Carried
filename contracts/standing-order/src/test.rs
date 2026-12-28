extern crate std;

use crate::account::{self, AuthPayload, ContextRule, ContextRuleType, Signer};
use crate::*;
use soroban_sdk::{
    auth::{Context, ContractContext},
    contract, contractimpl, contracttype,
    testutils::{
        storage::Persistent as _, Address as _, Ledger as _, MockAuth, MockAuthInvoke,
        MuxedAddress as _,
    },
    token::{StellarAssetClient, TokenClient},
    vec, xdr, Address, Bytes, BytesN, Env, IntoVal, Map, MuxedAddress, String, Symbol, TryFromVal,
    Val, Vec,
};

// ------------------------------------------------------------------ the pinned account

/// The sha256 of the account contract the product deploys, as pinned in the product.
const PINNED_ACCOUNT_HASH: [u8; 32] = [
    0xc5, 0x14, 0xd3, 0x5e, 0xa6, 0x7e, 0xae, 0xa9, 0xbf, 0xc1, 0xfb, 0x33, 0x27, 0x85, 0x4c, 0x0c,
    0x06, 0x11, 0x1b, 0xc1, 0xdd, 0xeb, 0xd4, 0xfe, 0x21, 0x7c, 0x50, 0x4c, 0x10, 0x04, 0xb9, 0xe1,
];

const PINNED_HEX: &str = "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1";

fn pinned_wasm(env: &Env) -> &'static [u8] {
    let got = env
        .crypto()
        .sha256(&Bytes::from_slice(env, account::WASM))
        .to_bytes();
    assert_eq!(
        got,
        BytesN::from_array(env, &PINNED_ACCOUNT_HASH),
        "the test artifact is not the pinned account contract"
    );
    let product = include_str!("../../../packages/core/src/testnet-contracts.ts");
    assert!(
        product.contains(PINNED_HEX),
        "the hash the tests check is not the one the product pins"
    );
    account::WASM
}

// ------------------------------------------------------------------ the world

const T0: u64 = 1_800_000_000;
const S0: u32 = 1_000;
const PERIOD: u64 = 3_600;
const AMOUNT: i128 = 100_000;
const FIRST_DUE: u64 = T0 + 1_000;
const PAYMENTS: u32 = 3;

fn new_env() -> Env {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|l| {
        l.timestamp = T0;
        l.sequence_number = S0;
        l.min_persistent_entry_ttl = 120_960;
        l.min_temp_entry_ttl = 16;
        l.max_entry_ttl = 3_110_400;
    });
    env
}

/// Move the clock: `seconds` of close time and the ledgers that would pass at five seconds each.
fn advance(env: &Env, seconds: u64) {
    env.ledger().with_mut(|l| {
        l.timestamp += seconds;
        l.sequence_number += (seconds / 5).max(1) as u32;
    });
}

fn set_time(env: &Env, timestamp: u64) {
    let now = env.ledger().timestamp();
    assert!(timestamp >= now);
    advance(env, timestamp - now);
}

fn params(payee: &Address) -> StandingOrderParams {
    StandingOrderParams {
        payee: payee.clone().into(),
        amount: AMOUNT,
        period_seconds: PERIOD,
        payments: PAYMENTS,
        first_due: FIRST_DUE,
    }
}

#[derive(Debug, PartialEq, Eq)]
enum Outcome {
    Paid,
    Refused(u32),
    /// The host refused before or beside the policy (authorization, archived entry, a failed transfer).
    Host,
}

fn refused(e: Error) -> Outcome {
    Outcome::Refused(e as u32)
}

fn outcome<T, C>(
    r: Result<Result<T, C>, Result<soroban_sdk::Error, soroban_sdk::InvokeError>>,
) -> Outcome {
    match r {
        Ok(_) => Outcome::Paid,
        Err(Ok(e)) if e.is_type(xdr::ScErrorType::Contract) => Outcome::Refused(e.get_code()),
        Err(_) => Outcome::Host,
    }
}

struct World {
    env: Env,
    policy: Address,
    account: Address,
    token: Address,
    payee: Address,
}

impl World {
    /// A stand-in account (an address that signs nothing here), with every authorization mocked.
    fn direct() -> World {
        let env = new_env();
        let policy = env.register(StandingOrder, ());
        let admin = Address::generate(&env);
        let token = env.register_stellar_asset_contract_v2(admin).address();
        World {
            payee: Address::generate(&env),
            account: Address::generate(&env),
            token,
            policy,
            env,
        }
    }

    /// The real pinned account contract. Setup is mocked; call `enforcing` to stop mocking.
    fn real() -> World {
        let env = new_env();
        let policy = env.register(StandingOrder, ());
        let admin = Address::generate(&env);
        let token = env.register_stellar_asset_contract_v2(admin).address();
        let governance = Signer::Delegated(Address::generate(&env));
        let wasm = pinned_wasm(&env);
        let account = env.register(
            wasm,
            (vec![&env, governance], Map::<Address, Val>::new(&env)),
        );
        StellarAssetClient::new(&env, &token).mint(&account, &10_000_000);
        World {
            payee: Address::generate(&env),
            account,
            token,
            policy,
            env,
        }
    }

    fn client(&self) -> StandingOrderClient<'_> {
        StandingOrderClient::new(&self.env, &self.policy)
    }

    fn rule(&self, id: u32) -> ContextRule {
        ContextRule {
            context_type: ContextRuleType::CallContract(self.token.clone()),
            id,
            name: String::from_str(&self.env, "order"),
            policies: vec![&self.env, self.policy.clone()],
            policy_ids: vec![&self.env, 1],
            signer_ids: Vec::new(&self.env),
            signers: Vec::new(&self.env),
            valid_until: None,
        }
    }

    /// The rule through the real account: the account installs the policy and returns the rule.
    fn add_order(&self, p: &StandingOrderParams, valid_until: Option<u32>) -> u32 {
        self.add_order_on(&self.token, p, valid_until)
    }

    fn add_order_on(
        &self,
        token: &Address,
        p: &StandingOrderParams,
        valid_until: Option<u32>,
    ) -> u32 {
        self.env.mock_all_auths();
        account::Client::new(&self.env, &self.account)
            .add_context_rule(
                &ContextRuleType::CallContract(token.clone()),
                &String::from_str(&self.env, "order"),
                &valid_until,
                &Vec::new(&self.env),
                &Map::from_array(&self.env, [(self.policy.clone(), p.into_val(&self.env))]),
            )
            .id
    }

    /// A rule anyone can use with no signature, on `token`, with a test-only policy that approves
    /// everything. It stands for any rule of that kind a treasury might also have.
    fn add_open_rule(&self, token: &Address) -> u32 {
        self.env.mock_all_auths();
        let open = self.env.register(OpenPolicy, ());
        account::Client::new(&self.env, &self.account)
            .add_context_rule(
                &ContextRuleType::CallContract(token.clone()),
                &String::from_str(&self.env, "open"),
                &None,
                &Vec::new(&self.env),
                &Map::from_array(&self.env, [(open, 0u32.into_val(&self.env))]),
            )
            .id
    }

    /// The real account's `__check_auth` with attacker-built contexts and no signature at all.
    fn check(&self, contexts: &[Context], rule_ids: &[u32]) -> Outcome {
        let payload = AuthPayload {
            context_rule_ids: Vec::from_slice(&self.env, rule_ids),
            signers: Map::new(&self.env),
        };
        let r = self
            .env
            .try_invoke_contract_check_auth::<soroban_sdk::Error>(
                &self.account,
                &BytesN::from_array(&self.env, &[7; 32]),
                payload.into_val(&self.env),
                &Vec::from_slice(&self.env, contexts),
            );
        match r {
            Ok(()) => Outcome::Paid,
            Err(Ok(e)) if e.is_type(xdr::ScErrorType::Contract) => Outcome::Refused(e.get_code()),
            Err(_) => Outcome::Host,
        }
    }

    fn enforcing(&self) {
        self.env.set_auths(&[]);
    }

    fn transfer_context(
        &self,
        token: &Address,
        from: &Address,
        to: &MuxedAddress,
        amount: i128,
    ) -> Context {
        self.context_of(
            token,
            "transfer",
            vec![
                &self.env,
                from.into_val(&self.env),
                to.into_val(&self.env),
                amount.into_val(&self.env),
            ],
        )
    }

    fn context_of(&self, token: &Address, name: &str, args: Vec<Val>) -> Context {
        Context::Contract(ContractContext {
            contract: token.clone(),
            fn_name: Symbol::new(&self.env, name),
            args,
        })
    }

    /// Ask the policy directly, as the account would from its `__check_auth`.
    fn enforce_direct(&self, rule: &ContextRule, context: &Context) -> Outcome {
        outcome(
            self.client()
                .try_enforce(context, &Vec::new(&self.env), rule, &self.account),
        )
    }

    fn pay_direct(&self, rule: &ContextRule, to: &Address, amount: i128) -> Outcome {
        let context = self.transfer_context(&self.token, &self.account, &to.clone().into(), amount);
        self.enforce_direct(rule, &context)
    }

    fn install_direct(&self, id: u32, p: &StandingOrderParams) -> Outcome {
        outcome(self.client().try_install(p, &self.rule(id), &self.account))
    }

    fn order(&self, id: u32) -> Order {
        self.client().get_order(&id, &self.account)
    }

    fn order_exists(&self, id: u32) -> bool {
        self.client().try_get_order(&id, &self.account).is_ok()
    }

    fn balance(&self, who: &Address) -> i128 {
        TokenClient::new(&self.env, &self.token).balance(who)
    }

    // ---- the real path: an authorization entry built by a stranger, a real transfer

    fn invoke_of<'a>(
        &'a self,
        to: &MuxedAddress,
        amount: i128,
        subs: &'a [MockAuthInvoke<'a>],
    ) -> MockAuthInvoke<'a> {
        self.invoke_on(&self.token, to, amount, subs)
    }

    fn invoke_on<'a>(
        &'a self,
        token: &'a Address,
        to: &MuxedAddress,
        amount: i128,
        subs: &'a [MockAuthInvoke<'a>],
    ) -> MockAuthInvoke<'a> {
        MockAuthInvoke {
            contract: token,
            fn_name: "transfer",
            args: vec![
                &self.env,
                self.account.clone().into_val(&self.env),
                to.into_val(&self.env),
                amount.into_val(&self.env),
            ],
            sub_invokes: subs,
        }
    }

    /// An entry with no signature for the account, naming `rule_ids` for the contexts in order.
    fn entry(&self, invoke: &MockAuthInvoke, rule_ids: &[u32]) -> xdr::SorobanAuthorizationEntry {
        let mut entry: xdr::SorobanAuthorizationEntry = MockAuth {
            address: &self.account,
            invoke,
        }
        .into();
        let payload = AuthPayload {
            context_rule_ids: Vec::from_slice(&self.env, rule_ids),
            signers: Map::new(&self.env),
        };
        let val: Val = payload.into_val(&self.env);
        if let xdr::SorobanCredentials::Address(c) = &mut entry.credentials {
            c.signature = xdr::ScVal::try_from_val(&self.env, &val).unwrap();
            c.signature_expiration_ledger = self.env.ledger().sequence() + 1_000;
            c.nonce = next_nonce();
        }
        entry
    }

    /// Send the transfer the entry authorizes. The transfer is what a keeper or the payee would send.
    fn send(
        &self,
        entry: &xdr::SorobanAuthorizationEntry,
        to: &MuxedAddress,
        amount: i128,
    ) -> bool {
        self.env.set_auths(core::slice::from_ref(entry));
        let r = TokenClient::new(&self.env, &self.token).try_transfer(&self.account, to, &amount);
        r.is_ok() && matches!(r, Ok(Ok(())))
    }

    /// One stranger's payment under `rule_id`: build the entry, send it.
    fn trigger(&self, rule_id: u32, to: &Address, amount: i128) -> bool {
        let to: MuxedAddress = to.clone().into();
        let invoke = self.invoke_of(&to, amount, &[]);
        let entry = self.entry(&invoke, &[rule_id]);
        self.send(&entry, &to, amount)
    }
}

fn next_nonce() -> i64 {
    use std::sync::atomic::{AtomicI64, Ordering};
    static N: AtomicI64 = AtomicI64::new(7_000);
    N.fetch_add(1, Ordering::SeqCst)
}

fn first_event_name(world: &World) -> std::vec::Vec<std::string::String> {
    use soroban_sdk::testutils::Events as _;
    let events = world.env.events().all().filter_by_contract(&world.policy);
    events
        .events()
        .iter()
        .map(|e| {
            let xdr::ContractEventBody::V0(body) = &e.body;
            match body.topics.first() {
                Some(xdr::ScVal::Symbol(s)) => {
                    std::string::String::from_utf8_lossy(s.as_slice()).into_owned()
                }
                _ => std::string::String::new(),
            }
        })
        .collect()
}

// ------------------------------------------------------------------ install

#[test]
fn install_stores_the_order_as_given() {
    let w = World::direct();
    assert_eq!(w.install_direct(1, &params(&w.payee)), Outcome::Paid);
    let o = w.order(1);
    assert_eq!(o.token, w.token);
    assert_eq!(o.payee, MuxedAddress::from(w.payee.clone()));
    assert_eq!(o.amount, AMOUNT);
    assert_eq!(o.period_seconds, PERIOD);
    assert_eq!(o.payments_left, PAYMENTS);
    assert_eq!(o.next_due, FIRST_DUE);
}

#[test]
fn amount_must_be_positive() {
    let w = World::direct();
    for bad in [0, -1, i128::MIN] {
        let mut p = params(&w.payee);
        p.amount = bad;
        assert_eq!(w.install_direct(1, &p), refused(Error::InvalidOrder));
    }
    assert_eq!(w.install_direct(1, &params(&w.payee)), Outcome::Paid);
}

#[test]
fn payments_bounds_are_enforced() {
    let w = World::direct();
    for bad in [0, MAX_PAYMENTS + 1] {
        let mut p = params(&w.payee);
        p.payments = bad;
        assert_eq!(w.install_direct(1, &p), refused(Error::InvalidOrder));
    }
    for (id, ok) in [(1, 1), (2, MAX_PAYMENTS)] {
        let mut p = params(&w.payee);
        p.payments = ok;
        assert_eq!(w.install_direct(id, &p), Outcome::Paid);
        assert_eq!(w.order(id).payments_left, ok);
    }
}

#[test]
fn period_bounds_are_enforced() {
    let w = World::direct();
    for bad in [0, MIN_PERIOD_SECONDS - 1] {
        let mut p = params(&w.payee);
        p.period_seconds = bad;
        assert_eq!(w.install_direct(1, &p), refused(Error::InvalidOrder));
    }
    let mut p = params(&w.payee);
    p.period_seconds = MIN_PERIOD_SECONDS;
    assert_eq!(w.install_direct(1, &p), Outcome::Paid);
    assert_eq!(w.order(1).period_seconds, MIN_PERIOD_SECONDS);
}

#[test]
fn a_first_due_in_the_past_is_due_now() {
    let w = World::direct();
    let mut p = params(&w.payee);
    p.first_due = 5;
    assert_eq!(w.install_direct(1, &p), Outcome::Paid);
    assert_eq!(w.order(1).next_due, 5);
    assert_eq!(w.pay_direct(&w.rule(1), &w.payee, AMOUNT), Outcome::Paid);
}

/// The maximum entry time to live the test host is configured with in `new_env`.
const CONFIGURED_MAX_ENTRY_TTL: u32 = 3_110_400;

/// How far ahead the host lets an entry live when its maximum entry time to live is configured as
/// `configured`: one ledger less, the current ledger counting as the first.
fn host_max(configured: u32) -> u32 {
    configured - 1
}

/// The longest span of close time an entry can be kept alive for, with the maximum entry time to
/// live configured as given: what the host allows, less the margin, at the assumed fastest ledger
/// rate. Worked out here from the configured number, independently of the contract.
fn lifetime_limit(configured: u32) -> u64 {
    (u64::from(host_max(configured)) - u64::from(TTL_MARGIN_LEDGERS))
        * ASSUMED_FASTEST_LEDGER_SECONDS
}

fn set_max_ttl(env: &Env, max_ttl: u32) {
    env.ledger().with_mut(|l| l.max_entry_ttl = max_ttl);
}

fn order_ttl(w: &World, id: u32) -> u32 {
    let key = StorageKey::Order(w.account.clone(), id);
    w.env
        .as_contract(&w.policy, || w.env.storage().persistent().get_ttl(&key))
}

#[test]
fn an_order_at_the_lifetime_limit_is_accepted_and_one_second_over_is_refused() {
    // The limit is read from the host, not typed: it moves with the maximum the test host is
    // configured with, and the three values give three different limits.
    let mut seen = std::vec::Vec::new();
    for max_ttl in [1_000_000u32, CONFIGURED_MAX_ENTRY_TTL, 6_000_000] {
        let w = World::direct();
        set_max_ttl(&w.env, max_ttl);
        let limit = lifetime_limit(max_ttl);
        seen.push(limit);

        // The period at the limit: accepted, and the entry is kept for the whole maximum.
        let mut p = params(&w.payee);
        p.period_seconds = limit;
        assert_eq!(
            w.install_direct(1, &p),
            Outcome::Paid,
            "period at the limit, max {max_ttl}"
        );
        assert_eq!(order_ttl(&w, 1), host_max(max_ttl));
        assert!(
            u64::from(order_ttl(&w, 1)) * ASSUMED_FASTEST_LEDGER_SECONDS
                >= limit + u64::from(TTL_MARGIN_LEDGERS)
        );
        // One second over: refused, nothing stored.
        p.period_seconds = limit + 1;
        assert_eq!(
            w.install_direct(2, &p),
            refused(Error::BeyondEntryLifetimeLimit)
        );
        assert!(!w.order_exists(2));

        // The wait until the first payment, at the limit and one second over.
        let mut q = params(&w.payee);
        q.first_due = T0 + limit;
        assert_eq!(
            w.install_direct(3, &q),
            Outcome::Paid,
            "start at the limit, max {max_ttl}"
        );
        assert_eq!(order_ttl(&w, 3), host_max(max_ttl));
        q.first_due = T0 + limit + 1;
        assert_eq!(
            w.install_direct(4, &q),
            refused(Error::BeyondEntryLifetimeLimit)
        );
        assert!(!w.order_exists(4));
    }
    assert!(
        seen[0] < seen[1] && seen[1] < seen[2],
        "the limit follows the host: {seen:?}"
    );
}

#[test]
fn the_limit_is_a_whole_number_of_ledgers_rounded_up() {
    let w = World::direct();
    let limit = lifetime_limit(CONFIGURED_MAX_ENTRY_TTL);
    // An odd number of seconds needs the next whole ledger: one second under the limit still fits,
    // and the same order is refused where the host's maximum is one ledger lower.
    let mut p = params(&w.payee);
    p.period_seconds = limit - 1;
    assert_eq!(w.install_direct(1, &p), Outcome::Paid);
    set_max_ttl(&w.env, CONFIGURED_MAX_ENTRY_TTL - 1);
    p.period_seconds = limit;
    assert_eq!(
        w.install_direct(2, &p),
        refused(Error::BeyondEntryLifetimeLimit)
    );
}

#[test]
fn an_order_at_the_limit_keeps_covering_its_next_due_time_after_each_payment() {
    let w = World::direct();
    let max = host_max(CONFIGURED_MAX_ENTRY_TTL);
    let mut p = params(&w.payee);
    p.period_seconds = lifetime_limit(CONFIGURED_MAX_ENTRY_TTL);
    assert_eq!(w.install_direct(1, &p), Outcome::Paid);
    set_time(&w.env, FIRST_DUE);
    // Part of the first wait is gone: a payment tops the entry up to the whole maximum again.
    w.env.ledger().with_mut(|l| l.sequence_number += 50_000);
    assert!(order_ttl(&w, 1) < max);
    assert_eq!(w.pay_direct(&w.rule(1), &w.payee, AMOUNT), Outcome::Paid);
    assert_eq!(order_ttl(&w, 1), max);
    assert!(
        u64::from(order_ttl(&w, 1)) * ASSUMED_FASTEST_LEDGER_SECONDS
            >= w.order(1).next_due - w.env.ledger().timestamp()
    );
}

#[test]
fn a_network_limit_lowered_after_install_never_breaks_a_payment() {
    let w = World::direct();
    let mut p = params(&w.payee);
    p.period_seconds = lifetime_limit(CONFIGURED_MAX_ENTRY_TTL);
    assert_eq!(w.install_direct(1, &p), Outcome::Paid);
    set_time(&w.env, FIRST_DUE);
    // The network lowers its maximum, and most of the entry's life has gone by.
    w.env.ledger().with_mut(|l| l.sequence_number += 1_500_000);
    set_max_ttl(&w.env, 2_000_000);
    assert_eq!(w.pay_direct(&w.rule(1), &w.payee, AMOUNT), Outcome::Paid);
    assert_eq!(
        order_ttl(&w, 1),
        host_max(2_000_000),
        "the extension is clamped to what the host allows"
    );
}

#[test]
fn amount_times_payments_overflow_is_refused_at_install() {
    let w = World::direct();
    let mut p = params(&w.payee);
    p.amount = i128::MAX;
    p.payments = 2;
    assert_eq!(w.install_direct(1, &p), refused(Error::MathOverflow));
    p.payments = 1;
    assert_eq!(w.install_direct(1, &p), Outcome::Paid);
}

#[test]
fn install_at_the_end_of_time_is_refused_not_wrapped() {
    let w = World::direct();
    w.env.ledger().with_mut(|l| l.timestamp = u64::MAX - 10);
    let mut p = params(&w.payee);
    p.first_due = u64::MAX;
    assert_eq!(w.install_direct(1, &p), refused(Error::MathOverflow));
}

#[test]
fn install_refuses_a_rule_with_signers() {
    let w = World::direct();
    let mut rule = w.rule(1);
    rule.signers = vec![&w.env, Signer::Delegated(Address::generate(&w.env))];
    rule.signer_ids = vec![&w.env, 1];
    let r = outcome(w.client().try_install(&params(&w.payee), &rule, &w.account));
    assert_eq!(r, refused(Error::RuleHasSigners));
    assert_eq!(w.install_direct(1, &params(&w.payee)), Outcome::Paid);
}

#[test]
fn install_refuses_a_second_policy() {
    let w = World::direct();
    let mut rule = w.rule(1);
    rule.policies = vec![&w.env, w.policy.clone(), Address::generate(&w.env)];
    rule.policy_ids = vec![&w.env, 1, 2];
    let r = outcome(w.client().try_install(&params(&w.payee), &rule, &w.account));
    assert_eq!(r, refused(Error::RuleHasOtherPolicies));
    // Nor a rule that does not name this policy at all.
    let mut other = w.rule(1);
    other.policies = vec![&w.env, Address::generate(&w.env)];
    let r = outcome(
        w.client()
            .try_install(&params(&w.payee), &other, &w.account),
    );
    assert_eq!(r, refused(Error::RuleHasOtherPolicies));
    assert_eq!(w.install_direct(1, &params(&w.payee)), Outcome::Paid);
}

#[test]
fn install_refuses_default_and_create_scopes() {
    let w = World::direct();
    for scope in [
        ContextRuleType::Default,
        ContextRuleType::CreateContract(BytesN::from_array(&w.env, &[7; 32])),
        ContextRuleType::CreateContractExternalRef(
            Address::generate(&w.env),
            String::from_str(&w.env, "tag"),
        ),
    ] {
        let mut rule = w.rule(1);
        rule.context_type = scope;
        let r = outcome(w.client().try_install(&params(&w.payee), &rule, &w.account));
        assert_eq!(r, refused(Error::OnlyCallContractAllowed));
    }
    assert_eq!(w.install_direct(1, &params(&w.payee)), Outcome::Paid);
}

#[test]
fn install_refuses_the_account_or_the_policy_as_the_token() {
    let w = World::direct();
    for token in [w.account.clone(), w.policy.clone()] {
        let mut rule = w.rule(1);
        rule.context_type = ContextRuleType::CallContract(token);
        let r = outcome(w.client().try_install(&params(&w.payee), &rule, &w.account));
        assert_eq!(r, refused(Error::InvalidOrder));
    }
    assert_eq!(w.install_direct(1, &params(&w.payee)), Outcome::Paid);
}

#[test]
fn install_over_an_existing_order_is_refused() {
    let w = World::direct();
    assert_eq!(w.install_direct(1, &params(&w.payee)), Outcome::Paid);
    let rule = w.rule(1);
    assert_eq!(
        w.pay_direct(&rule, &w.payee, AMOUNT),
        refused(Error::NotDue)
    );
    set_time(&w.env, FIRST_DUE);
    assert_eq!(w.pay_direct(&rule, &w.payee, AMOUNT), Outcome::Paid);
    // A second install over the used order would reset its counters.
    let mut other = params(&w.payee);
    other.payments = 9;
    assert_eq!(
        w.install_direct(1, &other),
        refused(Error::AlreadyInstalled)
    );
    assert_eq!(w.order(1).payments_left, PAYMENTS - 1);
}

#[test]
fn uninstall_removes_the_order_and_a_missing_one_does_not_panic() {
    let w = World::direct();
    assert_eq!(w.install_direct(1, &params(&w.payee)), Outcome::Paid);
    assert!(w.order_exists(1));
    w.client().uninstall(&w.rule(1), &w.account);
    assert!(!w.order_exists(1));
    // The account swallows a failing uninstall, but ours does not fail for an order that is gone.
    assert!(w.client().try_uninstall(&w.rule(1), &w.account).is_ok());
    assert!(w.client().try_uninstall(&w.rule(9), &w.account).is_ok());
}

#[test]
fn an_order_that_was_never_installed_fails_closed() {
    let w = World::direct();
    assert_eq!(w.install_direct(1, &params(&w.payee)), Outcome::Paid);
    set_time(&w.env, FIRST_DUE);
    assert_eq!(w.pay_direct(&w.rule(1), &w.payee, AMOUNT), Outcome::Paid);
    assert_eq!(
        w.pay_direct(&w.rule(2), &w.payee, AMOUNT),
        refused(Error::NotInstalled)
    );
    assert_eq!(
        outcome(w.client().try_get_order(&2, &w.account)),
        refused(Error::NotInstalled)
    );
}

// ------------------------------------------------------------------ enforce: what is paid

fn ready(w: &World) -> ContextRule {
    assert_eq!(w.install_direct(1, &params(&w.payee)), Outcome::Paid);
    set_time(&w.env, FIRST_DUE);
    w.rule(1)
}

#[test]
fn the_exact_payment_is_allowed_and_counted() {
    let w = World::direct();
    let rule = ready(&w);
    assert_eq!(w.pay_direct(&rule, &w.payee, AMOUNT), Outcome::Paid);
    let o = w.order(1);
    assert_eq!(o.payments_left, PAYMENTS - 1);
    assert_eq!(o.next_due, FIRST_DUE + PERIOD);
}

#[test]
fn wrong_amount_is_refused() {
    let w = World::direct();
    let rule = ready(&w);
    for bad in [AMOUNT - 1, AMOUNT + 1, 1, i128::MAX] {
        assert_eq!(
            w.pay_direct(&rule, &w.payee, bad),
            refused(Error::WrongAmount)
        );
    }
    assert_eq!(w.order(1).payments_left, PAYMENTS);
    assert_eq!(w.pay_direct(&rule, &w.payee, AMOUNT), Outcome::Paid);
}

#[test]
fn zero_and_negative_amounts_are_refused() {
    let w = World::direct();
    let rule = ready(&w);
    for bad in [0, -1, -AMOUNT, i128::MIN] {
        assert_eq!(
            w.pay_direct(&rule, &w.payee, bad),
            refused(Error::WrongAmount)
        );
    }
    assert_eq!(w.pay_direct(&rule, &w.payee, AMOUNT), Outcome::Paid);
}

#[test]
fn other_payee_is_refused() {
    let w = World::direct();
    let rule = ready(&w);
    let stranger = Address::generate(&w.env);
    assert_eq!(
        w.pay_direct(&rule, &stranger, AMOUNT),
        refused(Error::WrongPayee)
    );
    assert_eq!(
        w.pay_direct(&rule, &w.account, AMOUNT),
        refused(Error::WrongPayee)
    );
    assert_eq!(w.pay_direct(&rule, &w.payee, AMOUNT), Outcome::Paid);
}

#[test]
fn same_address_other_memo_id_is_refused() {
    let w = World::direct();
    let with_id = MuxedAddress::new(w.payee.clone(), 77);
    let mut p = params(&w.payee);
    p.payee = with_id.clone();
    assert_eq!(w.install_direct(1, &p), Outcome::Paid);
    set_time(&w.env, FIRST_DUE);
    let rule = w.rule(1);
    for to in [
        MuxedAddress::new(w.payee.clone(), 78),
        MuxedAddress::new(w.payee.clone(), 0),
        w.payee.clone().into(),
    ] {
        let c = w.transfer_context(&w.token, &w.account, &to, AMOUNT);
        assert_eq!(w.enforce_direct(&rule, &c), refused(Error::WrongPayee));
    }
    let c = w.transfer_context(&w.token, &w.account, &with_id, AMOUNT);
    assert_eq!(w.enforce_direct(&rule, &c), Outcome::Paid);
}

#[test]
fn other_sender_is_refused() {
    let w = World::direct();
    let rule = ready(&w);
    let other = Address::generate(&w.env);
    let c = w.transfer_context(&w.token, &other, &w.payee.clone().into(), AMOUNT);
    assert_eq!(w.enforce_direct(&rule, &c), refused(Error::NotAllowed));
    assert_eq!(w.pay_direct(&rule, &w.payee, AMOUNT), Outcome::Paid);
}

#[test]
fn other_token_is_refused() {
    let w = World::direct();
    let rule = ready(&w);
    let other = Address::generate(&w.env);
    let c = w.transfer_context(&other, &w.account, &w.payee.clone().into(), AMOUNT);
    assert_eq!(w.enforce_direct(&rule, &c), refused(Error::NotAllowed));
    // A rule that lies about its scope does not help: the stored token decides.
    let mut lying = rule.clone();
    lying.context_type = ContextRuleType::CallContract(other.clone());
    assert_eq!(w.enforce_direct(&lying, &c), refused(Error::NotAllowed));
    assert_eq!(w.pay_direct(&rule, &w.payee, AMOUNT), Outcome::Paid);
}

#[test]
fn other_functions_are_refused() {
    let w = World::direct();
    let rule = ready(&w);
    let to: MuxedAddress = w.payee.clone().into();
    let three = || {
        vec![
            &w.env,
            w.account.clone().into_val(&w.env),
            to.into_val(&w.env),
            AMOUNT.into_val(&w.env),
        ]
    };
    for name in [
        "transfer_from",
        "approve",
        "burn",
        "mint",
        "clawback",
        "set_admin",
        "balance",
    ] {
        let c = w.context_of(&w.token, name, three());
        assert_eq!(
            w.enforce_direct(&rule, &c),
            refused(Error::NotAllowed),
            "{name}"
        );
    }
    assert_eq!(w.pay_direct(&rule, &w.payee, AMOUNT), Outcome::Paid);
}

#[test]
fn wrong_argument_count_is_refused() {
    let w = World::direct();
    let rule = ready(&w);
    let to: MuxedAddress = w.payee.clone().into();
    let a: Val = w.account.clone().into_val(&w.env);
    let t: Val = to.into_val(&w.env);
    let m: Val = AMOUNT.into_val(&w.env);
    for args in [
        vec![&w.env],
        vec![&w.env, a],
        vec![&w.env, a, t],
        vec![&w.env, a, t, m, m],
    ] {
        let c = w.context_of(&w.token, "transfer", args);
        assert_eq!(w.enforce_direct(&rule, &c), refused(Error::NotAllowed));
    }
    // Three arguments of the wrong kind are not a payment either.
    let c = w.context_of(&w.token, "transfer", vec![&w.env, m, m, m]);
    assert_eq!(w.enforce_direct(&rule, &c), refused(Error::NotAllowed));
    assert_eq!(w.pay_direct(&rule, &w.payee, AMOUNT), Outcome::Paid);
}

#[test]
fn create_contract_context_is_refused() {
    use soroban_sdk::auth::{ContractExecutable, CreateContractHostFnContext};
    let w = World::direct();
    let rule = ready(&w);
    let c = Context::CreateContractHostFn(CreateContractHostFnContext {
        executable: ContractExecutable::Wasm(BytesN::from_array(&w.env, &[3; 32])),
        salt: BytesN::from_array(&w.env, &[4; 32]),
    });
    assert_eq!(w.enforce_direct(&rule, &c), refused(Error::NotAllowed));
    assert_eq!(w.pay_direct(&rule, &w.payee, AMOUNT), Outcome::Paid);
}

#[test]
fn a_signer_in_the_list_pays_nothing_extra() {
    let w = World::direct();
    let rule = ready(&w);
    let signers = vec![&w.env, Signer::Delegated(Address::generate(&w.env))];
    let bad = w.transfer_context(&w.token, &w.account, &w.payee.clone().into(), AMOUNT + 1);
    let r = outcome(w.client().try_enforce(&bad, &signers, &rule, &w.account));
    assert_eq!(r, refused(Error::WrongAmount));
    let good = w.transfer_context(&w.token, &w.account, &w.payee.clone().into(), AMOUNT);
    let r = outcome(w.client().try_enforce(&good, &signers, &rule, &w.account));
    assert_eq!(r, Outcome::Paid);
    assert_eq!(w.order(1).payments_left, PAYMENTS - 1);
}

// ------------------------------------------------------------------ enforce: when

#[test]
fn payment_before_the_first_due_time_is_refused() {
    let w = World::direct();
    assert_eq!(w.install_direct(1, &params(&w.payee)), Outcome::Paid);
    let rule = w.rule(1);
    assert_eq!(
        w.pay_direct(&rule, &w.payee, AMOUNT),
        refused(Error::NotDue)
    );
    set_time(&w.env, FIRST_DUE - 1);
    assert_eq!(
        w.pay_direct(&rule, &w.payee, AMOUNT),
        refused(Error::NotDue)
    );
    assert_eq!(w.order(1).payments_left, PAYMENTS);
}

#[test]
fn payment_on_the_due_second_is_allowed_and_one_second_before_is_not() {
    let w = World::direct();
    assert_eq!(w.install_direct(1, &params(&w.payee)), Outcome::Paid);
    let rule = w.rule(1);
    set_time(&w.env, FIRST_DUE - 1);
    assert_eq!(
        w.pay_direct(&rule, &w.payee, AMOUNT),
        refused(Error::NotDue)
    );
    advance(&w.env, 1);
    assert_eq!(w.env.ledger().timestamp(), FIRST_DUE);
    assert_eq!(w.pay_direct(&rule, &w.payee, AMOUNT), Outcome::Paid);
    // The next one is exactly one period after this close time, not a second sooner.
    set_time(&w.env, FIRST_DUE + PERIOD - 1);
    assert_eq!(
        w.pay_direct(&rule, &w.payee, AMOUNT),
        refused(Error::NotDue)
    );
    advance(&w.env, 1);
    assert_eq!(w.pay_direct(&rule, &w.payee, AMOUNT), Outcome::Paid);
}

#[test]
fn second_payment_in_the_same_transaction_is_refused() {
    let w = World::direct();
    let rule = ready(&w);
    assert_eq!(w.pay_direct(&rule, &w.payee, AMOUNT), Outcome::Paid);
    // The same ledger, the same close time: the order is no longer due.
    assert_eq!(
        w.pay_direct(&rule, &w.payee, AMOUNT),
        refused(Error::NotDue)
    );
    assert_eq!(w.order(1).payments_left, PAYMENTS - 1);
}

#[test]
fn second_payment_before_the_period_is_refused() {
    let w = World::direct();
    let rule = ready(&w);
    assert_eq!(w.pay_direct(&rule, &w.payee, AMOUNT), Outcome::Paid);
    for _ in 0..10 {
        advance(&w.env, 5);
        assert_eq!(
            w.pay_direct(&rule, &w.payee, AMOUNT),
            refused(Error::NotDue)
        );
    }
    assert_eq!(w.order(1).payments_left, PAYMENTS - 1);
}

#[test]
fn a_late_payment_moves_the_schedule_from_now_and_missed_periods_are_not_caught_up() {
    let w = World::direct();
    let rule = ready(&w);
    // Five periods of silence.
    advance(&w.env, PERIOD * 5);
    assert_eq!(w.pay_direct(&rule, &w.payee, AMOUNT), Outcome::Paid);
    assert_eq!(
        w.pay_direct(&rule, &w.payee, AMOUNT),
        refused(Error::NotDue)
    );
    let o = w.order(1);
    assert_eq!(o.next_due, w.env.ledger().timestamp() + PERIOD);
    assert_eq!(o.payments_left, PAYMENTS - 1);
    advance(&w.env, 5);
    assert_eq!(
        w.pay_direct(&rule, &w.payee, AMOUNT),
        refused(Error::NotDue)
    );
}

#[test]
fn finished_order_refuses_further_payments() {
    let w = World::direct();
    let rule = ready(&w);
    for _ in 0..PAYMENTS {
        assert_eq!(w.pay_direct(&rule, &w.payee, AMOUNT), Outcome::Paid);
        advance(&w.env, PERIOD);
    }
    assert_eq!(w.order(1).payments_left, 0);
    advance(&w.env, PERIOD * 10);
    assert_eq!(
        w.pay_direct(&rule, &w.payee, AMOUNT),
        refused(Error::Finished)
    );
}

#[test]
fn many_calls_every_ledger_never_exceed_the_schedule() {
    let w = World::direct();
    // The shortest period and five payments, a call on every ledger for ten periods, with a wrong
    // amount now and then.
    let mut p = params(&w.payee);
    p.period_seconds = MIN_PERIOD_SECONDS;
    p.payments = 5;
    assert_eq!(w.install_direct(1, &p), Outcome::Paid);
    set_time(&w.env, FIRST_DUE);
    let rule = w.rule(1);
    let mut paid_at: std::vec::Vec<u64> = std::vec::Vec::new();
    let end = w.env.ledger().timestamp() + MIN_PERIOD_SECONDS * 10;
    let mut n = 0u32;
    while w.env.ledger().timestamp() < end {
        n += 1;
        let amount = if n.is_multiple_of(7) {
            AMOUNT + 1
        } else {
            AMOUNT
        };
        if w.pay_direct(&rule, &w.payee, amount) == Outcome::Paid {
            paid_at.push(w.env.ledger().timestamp());
        }
        advance(&w.env, 5);
    }
    assert_eq!(
        paid_at.len() as u32,
        5,
        "exactly the payments the order has, no more"
    );
    assert!(paid_at[0] >= FIRST_DUE);
    for pair in paid_at.windows(2) {
        assert!(
            pair[1] - pair[0] >= MIN_PERIOD_SECONDS,
            "two payments closer than a period"
        );
    }
    assert_eq!(w.order(1).payments_left, 0);
}

#[test]
fn next_due_that_overflows_is_refused() {
    let w = World::direct();
    let mut p = params(&w.payee);
    p.first_due = 0;
    assert_eq!(w.install_direct(1, &p), Outcome::Paid);
    w.env.ledger().with_mut(|l| l.timestamp = u64::MAX - 10);
    assert_eq!(
        w.pay_direct(&w.rule(1), &w.payee, AMOUNT),
        refused(Error::MathOverflow)
    );
    assert_eq!(w.order(1).payments_left, PAYMENTS);
}

// ------------------------------------------------------------------ one payment per treasury per ledger

#[test]
fn one_payment_per_treasury_per_ledger() {
    let w = World::direct();
    let other = Address::generate(&w.env);
    assert_eq!(w.install_direct(1, &params(&w.payee)), Outcome::Paid);
    assert_eq!(w.install_direct(2, &params(&other)), Outcome::Paid);
    set_time(&w.env, FIRST_DUE);
    assert_eq!(w.pay_direct(&w.rule(1), &w.payee, AMOUNT), Outcome::Paid);
    assert_eq!(
        w.pay_direct(&w.rule(2), &other, AMOUNT),
        refused(Error::OncePerLedger)
    );
    assert_eq!(
        w.order(2).payments_left,
        PAYMENTS,
        "the refused order kept its slot"
    );
    advance(&w.env, 5);
    assert_eq!(w.pay_direct(&w.rule(2), &other, AMOUNT), Outcome::Paid);
}

#[test]
fn payments_of_different_treasuries_in_one_ledger_do_not_block_each_other() {
    let w = World::direct();
    let second = Address::generate(&w.env);
    assert_eq!(w.install_direct(1, &params(&w.payee)), Outcome::Paid);
    let r = outcome(
        w.client()
            .try_install(&params(&w.payee), &w.rule(1), &second),
    );
    assert_eq!(
        r,
        Outcome::Paid,
        "the same rule id of another account is another order"
    );
    set_time(&w.env, FIRST_DUE);
    assert_eq!(w.pay_direct(&w.rule(1), &w.payee, AMOUNT), Outcome::Paid);
    let c = w.transfer_context(&w.token, &second, &w.payee.clone().into(), AMOUNT);
    let r = outcome(
        w.client()
            .try_enforce(&c, &Vec::new(&w.env), &w.rule(1), &second),
    );
    assert_eq!(r, Outcome::Paid);
    assert_eq!(w.order(1).payments_left, PAYMENTS - 1);
    assert_eq!(
        w.client().get_order(&1, &second).payments_left,
        PAYMENTS - 1
    );
}

// ------------------------------------------------------------------ time to live and archival

#[test]
fn the_order_entry_covers_the_period_even_if_ledgers_close_twice_as_fast() {
    let w = World::direct();
    let key = StorageKey::Order(w.account.clone(), 1);
    let ttl = |w: &World| {
        w.env
            .as_contract(&w.policy, || w.env.storage().persistent().get_ttl(&key))
    };
    let mut p = params(&w.payee);
    p.period_seconds = 30 * 86_400;
    assert_eq!(w.install_direct(1, &p), Outcome::Paid);
    let want = (30 * 86_400 / ASSUMED_FASTEST_LEDGER_SECONDS) as u32 + TTL_MARGIN_LEDGERS;
    assert!(
        ttl(&w) >= want,
        "install left {} ledgers, wanted {want}",
        ttl(&w)
    );
    set_time(&w.env, FIRST_DUE);
    assert_eq!(w.pay_direct(&w.rule(1), &w.payee, AMOUNT), Outcome::Paid);
    assert!(
        ttl(&w) >= want,
        "a payment left {} ledgers, wanted {want}",
        ttl(&w)
    );
}

#[test]
fn an_expired_order_entry_comes_back_with_its_counters_never_fresh() {
    let w = World::direct();
    let rule = ready(&w);
    assert_eq!(w.pay_direct(&rule, &w.payee, AMOUNT), Outcome::Paid);
    let before = w.order(1);
    assert_eq!(before.payments_left, PAYMENTS - 1);
    // Keep the contract itself alive: only the order's entry runs out.
    w.env.as_contract(&w.policy, || {
        w.env.storage().instance().extend_ttl(3_000_000, 3_000_000);
    });
    let key = StorageKey::Order(w.account.clone(), 1);
    let left = w
        .env
        .as_contract(&w.policy, || w.env.storage().persistent().get_ttl(&key));
    w.env.ledger().with_mut(|l| {
        l.sequence_number += left + 10;
        l.timestamp += PERIOD * 3;
    });
    // The test host brings an expired entry back as it was, as a restore does on the network. It is
    // neither absent (which would fail closed) nor fresh (which would pay the whole order again).
    assert_eq!(w.order(1), before);
    assert_eq!(w.pay_direct(&rule, &w.payee, AMOUNT), Outcome::Paid);
    assert_eq!(w.order(1).payments_left, PAYMENTS - 2);
}

// ------------------------------------------------------------------ who may call it directly

#[test]
fn direct_enforce_for_another_account_fails_auth() {
    let w = World::direct();
    let rule = ready(&w);
    // Nothing mocked now: the policy asks the named account to authorize, and it did not.
    w.enforcing();
    assert_eq!(w.pay_direct(&rule, &w.payee, AMOUNT), Outcome::Host);
    w.env.mock_all_auths();
    assert_eq!(w.order(1).payments_left, PAYMENTS);
    assert_eq!(w.pay_direct(&rule, &w.payee, AMOUNT), Outcome::Paid);
}

#[test]
fn direct_install_and_uninstall_need_the_account() {
    let w = World::direct();
    w.enforcing();
    assert_eq!(w.install_direct(1, &params(&w.payee)), Outcome::Host);
    w.env.mock_all_auths();
    assert_eq!(w.install_direct(1, &params(&w.payee)), Outcome::Paid);
    w.enforcing();
    assert_eq!(
        outcome(w.client().try_uninstall(&w.rule(1), &w.account)),
        Outcome::Host
    );
    assert!(w.order_exists(1));
}

#[test]
fn two_accounts_with_the_same_rule_id_do_not_share_state() {
    let w = World::direct();
    let second = Address::generate(&w.env);
    assert_eq!(w.install_direct(1, &params(&w.payee)), Outcome::Paid);
    let mut other = params(&w.payee);
    other.amount = AMOUNT * 2;
    assert_eq!(
        outcome(w.client().try_install(&other, &w.rule(1), &second)),
        Outcome::Paid
    );
    assert_eq!(w.order(1).amount, AMOUNT);
    assert_eq!(w.client().get_order(&1, &second).amount, AMOUNT * 2);
    set_time(&w.env, FIRST_DUE);
    assert_eq!(w.pay_direct(&w.rule(1), &w.payee, AMOUNT), Outcome::Paid);
    assert_eq!(w.client().get_order(&1, &second).payments_left, PAYMENTS);
    // Uninstalling one leaves the other.
    w.client().uninstall(&w.rule(1), &second);
    assert!(w.order_exists(1));
    assert!(w.client().try_get_order(&1, &second).is_err());
}

#[test]
fn an_order_is_not_usable_through_another_rule_id() {
    let w = World::direct();
    let other = Address::generate(&w.env);
    assert_eq!(w.install_direct(1, &params(&w.payee)), Outcome::Paid);
    assert_eq!(w.install_direct(2, &params(&other)), Outcome::Paid);
    set_time(&w.env, FIRST_DUE);
    assert_eq!(
        w.pay_direct(&w.rule(2), &w.payee, AMOUNT),
        refused(Error::WrongPayee)
    );
    assert_eq!(
        w.pay_direct(&w.rule(1), &other, AMOUNT),
        refused(Error::WrongPayee)
    );
    assert_eq!(w.pay_direct(&w.rule(1), &w.payee, AMOUNT), Outcome::Paid);
}

// ------------------------------------------------------------------ through the real account

#[test]
fn a_stranger_triggers_a_payment_and_the_payee_is_paid() {
    let w = World::real();
    let id = w.add_order(&params(&w.payee), None);
    assert_eq!(w.order(id).payments_left, PAYMENTS);
    set_time(&w.env, FIRST_DUE);
    w.enforcing();
    let before = w.balance(&w.account);
    assert!(w.trigger(id, &w.payee, AMOUNT));
    assert_eq!(w.balance(&w.payee), AMOUNT);
    assert_eq!(w.balance(&w.account), before - AMOUNT);
    assert_eq!(w.order(id).payments_left, PAYMENTS - 1);
}

#[test]
fn the_order_pays_again_each_period_and_stops_after_the_last() {
    let w = World::real();
    let id = w.add_order(&params(&w.payee), None);
    set_time(&w.env, FIRST_DUE);
    w.enforcing();
    for n in 1..=PAYMENTS {
        assert!(w.trigger(id, &w.payee, AMOUNT), "payment {n}");
        assert_eq!(w.balance(&w.payee), AMOUNT * n as i128);
        assert!(
            !w.trigger(id, &w.payee, AMOUNT),
            "a second one in the same period"
        );
        advance(&w.env, PERIOD);
    }
    assert!(!w.trigger(id, &w.payee, AMOUNT), "after the last payment");
    assert_eq!(w.balance(&w.payee), AMOUNT * PAYMENTS as i128);
}

#[test]
fn second_payment_before_the_period_is_refused_through_the_account() {
    let w = World::real();
    let id = w.add_order(&params(&w.payee), None);
    set_time(&w.env, FIRST_DUE);
    w.enforcing();
    assert!(w.trigger(id, &w.payee, AMOUNT));
    advance(&w.env, PERIOD - 10);
    assert!(!w.trigger(id, &w.payee, AMOUNT));
    assert_eq!(w.balance(&w.payee), AMOUNT);
    advance(&w.env, 10);
    assert!(w.trigger(id, &w.payee, AMOUNT));
    assert_eq!(w.balance(&w.payee), AMOUNT * 2);
}

#[test]
fn another_amount_or_payee_through_the_account_is_refused() {
    let w = World::real();
    let id = w.add_order(&params(&w.payee), None);
    set_time(&w.env, FIRST_DUE);
    w.enforcing();
    let thief = Address::generate(&w.env);
    assert!(!w.trigger(id, &thief, AMOUNT));
    assert!(!w.trigger(id, &w.payee, AMOUNT + 1));
    assert!(!w.trigger(id, &w.payee, 1));
    assert_eq!(w.balance(&thief), 0);
    assert_eq!(w.balance(&w.payee), 0);
    assert!(w.trigger(id, &w.payee, AMOUNT));
}

#[test]
fn replayed_authorization_cannot_pay_twice() {
    let w = World::real();
    let id = w.add_order(&params(&w.payee), None);
    set_time(&w.env, FIRST_DUE);
    w.enforcing();
    let to: MuxedAddress = w.payee.clone().into();
    let invoke = w.invoke_of(&to, AMOUNT, &[]);
    let entry = w.entry(&invoke, &[id]);
    assert!(w.send(&entry, &to, AMOUNT));
    assert_eq!(w.order(id).payments_left, PAYMENTS - 1);
    // The same signed entry again, in the same ledger and when the order is due again.
    assert!(!w.send(&entry, &to, AMOUNT));
    advance(&w.env, PERIOD);
    assert!(!w.send(&entry, &to, AMOUNT));
    assert_eq!(w.balance(&w.payee), AMOUNT);
    assert_eq!(
        w.order(id).payments_left,
        PAYMENTS - 1,
        "a replay used no slot"
    );
    // A fresh entry is a fresh payment.
    assert!(w.trigger(id, &w.payee, AMOUNT));
    assert_eq!(w.order(id).payments_left, PAYMENTS - 2);
}

#[test]
fn removing_the_only_policy_of_a_signerless_rule_is_refused_by_the_account() {
    let w = World::real();
    let id = w.add_order(&params(&w.payee), None);
    w.env.mock_all_auths();
    let account = account::Client::new(&w.env, &w.account);
    let policy_id = account.get_policy_id(&w.policy);
    assert!(account.try_remove_policy(&id, &policy_id).is_err());
    assert_eq!(account.get_context_rule(&id).policies.len(), 1);
    set_time(&w.env, FIRST_DUE);
    w.enforcing();
    assert!(
        w.trigger(id, &w.payee, AMOUNT),
        "the rule still pays only the order"
    );
    assert!(!w.trigger(id, &w.payee, AMOUNT + 1));
}

#[test]
fn payment_after_the_rule_is_removed_is_refused_and_leaves_no_state() {
    let w = World::real();
    let id = w.add_order(&params(&w.payee), None);
    set_time(&w.env, FIRST_DUE);
    w.enforcing();
    assert!(w.trigger(id, &w.payee, AMOUNT));
    assert_eq!(w.order(id).payments_left, PAYMENTS - 1);
    w.env.mock_all_auths();
    account::Client::new(&w.env, &w.account).remove_context_rule(&id);
    assert!(!w.order_exists(id), "the policy dropped the order");
    advance(&w.env, PERIOD);
    w.enforcing();
    assert!(!w.trigger(id, &w.payee, AMOUNT));
    assert_eq!(w.balance(&w.payee), AMOUNT);
}

#[test]
fn a_removed_rule_id_is_never_reused() {
    let w = World::real();
    let first = w.add_order(&params(&w.payee), None);
    w.env.mock_all_auths();
    account::Client::new(&w.env, &w.account).remove_context_rule(&first);
    let second = w.add_order(&params(&w.payee), None);
    assert!(second > first);
    assert!(!w.order_exists(first));
    assert_eq!(w.order(second).payments_left, PAYMENTS);
}

#[test]
fn payment_after_valid_until_is_refused_through_the_account() {
    let w = World::real();
    let until = w.env.ledger().sequence() + 500;
    let id = w.add_order(&params(&w.payee), Some(until));
    set_time(&w.env, FIRST_DUE);
    assert!(w.env.ledger().sequence() < until);
    w.enforcing();
    assert!(w.trigger(id, &w.payee, AMOUNT));
    assert_eq!(w.order(id).payments_left, PAYMENTS - 1);
    advance(&w.env, PERIOD);
    assert!(w.env.ledger().sequence() > until);
    assert!(!w.trigger(id, &w.payee, AMOUNT));
    assert_eq!(w.balance(&w.payee), AMOUNT);
    assert_eq!(
        w.order(id).payments_left,
        PAYMENTS - 1,
        "the expired rule used no slot"
    );
}

#[test]
fn two_orders_in_one_authorization_are_refused() {
    let w = World::real();
    let other = Address::generate(&w.env);
    let first = w.add_order(&params(&w.payee), None);
    let second = w.add_order(&params(&other), None);
    set_time(&w.env, FIRST_DUE);
    w.enforcing();
    let to_a: MuxedAddress = w.payee.clone().into();
    let to_b: MuxedAddress = other.clone().into();
    let sub = [w.invoke_of(&to_b, AMOUNT, &[])];
    let root = w.invoke_of(&to_a, AMOUNT, &sub);
    let entry = w.entry(&root, &[first, second]);
    assert!(!w.send(&entry, &to_a, AMOUNT));
    assert_eq!(w.balance(&w.payee), 0);
    assert_eq!(w.order(first).payments_left, PAYMENTS);
    assert_eq!(w.order(second).payments_left, PAYMENTS);
    // Each alone is fine, in successive ledgers.
    assert!(w.trigger(first, &w.payee, AMOUNT));
    advance(&w.env, 5);
    assert!(w.trigger(second, &other, AMOUNT));
}

#[test]
fn the_same_order_twice_in_one_authorization_pays_once_at_most() {
    let w = World::real();
    let id = w.add_order(&params(&w.payee), None);
    set_time(&w.env, FIRST_DUE);
    w.enforcing();
    let to: MuxedAddress = w.payee.clone().into();
    let sub = [w.invoke_of(&to, AMOUNT, &[])];
    let root = w.invoke_of(&to, AMOUNT, &sub);
    let entry = w.entry(&root, &[id, id]);
    assert!(!w.send(&entry, &to, AMOUNT));
    assert_eq!(w.balance(&w.payee), 0);
    assert_eq!(w.order(id).payments_left, PAYMENTS);
    assert!(w.trigger(id, &w.payee, AMOUNT));
    assert_eq!(w.balance(&w.payee), AMOUNT);
}

#[test]
fn a_declared_but_unrun_payment_cannot_ride_on_another_order() {
    let w = World::real();
    let victim = Address::generate(&w.env);
    let real = w.add_order(&params(&w.payee), None);
    let target = w.add_order(&params(&victim), None);
    set_time(&w.env, FIRST_DUE);
    w.enforcing();
    // The root payment is real and due; the declared one below it never runs.
    let to_a: MuxedAddress = w.payee.clone().into();
    let to_v: MuxedAddress = victim.clone().into();
    let sub = [w.invoke_of(&to_v, AMOUNT, &[])];
    let root = w.invoke_of(&to_a, AMOUNT, &sub);
    let entry = w.entry(&root, &[real, target]);
    assert!(!w.send(&entry, &to_a, AMOUNT));
    assert_eq!(
        w.order(target).payments_left,
        PAYMENTS,
        "the victim's slot is still there"
    );
    assert_eq!(w.order(target).next_due, FIRST_DUE);
    assert_eq!(w.balance(&victim), 0);
}

#[test]
fn two_triggers_in_one_ledger_use_one_slot_each_ledger() {
    let w = World::real();
    let other = Address::generate(&w.env);
    let first = w.add_order(&params(&w.payee), None);
    let second = w.add_order(&params(&other), None);
    set_time(&w.env, FIRST_DUE);
    w.enforcing();
    assert!(w.trigger(first, &w.payee, AMOUNT));
    assert!(!w.trigger(second, &other, AMOUNT), "the same ledger");
    assert_eq!(w.balance(&other), 0);
    advance(&w.env, 5);
    assert!(w.trigger(second, &other, AMOUNT), "the next ledger");
    assert_eq!(w.balance(&other), AMOUNT);
}

#[test]
fn a_failed_transfer_does_not_use_the_slot() {
    let w = World::real();
    let id = w.add_order(&params(&w.payee), None);
    // Empty the treasury so that the payment itself fails after the policy has run.
    w.env.mock_all_auths();
    let sink = Address::generate(&w.env);
    let all = w.balance(&w.account);
    TokenClient::new(&w.env, &w.token).transfer(&w.account, &sink, &all);
    set_time(&w.env, FIRST_DUE);
    w.enforcing();
    assert!(!w.trigger(id, &w.payee, AMOUNT));
    assert_eq!(w.order(id).payments_left, PAYMENTS);
    assert_eq!(w.order(id).next_due, FIRST_DUE);
    // Fund it again and the same payment goes through, the order unchanged by the failure.
    w.env.mock_all_auths();
    StellarAssetClient::new(&w.env, &w.token).mint(&w.account, &AMOUNT);
    w.enforcing();
    assert!(w.trigger(id, &w.payee, AMOUNT));
    assert_eq!(w.balance(&w.payee), AMOUNT);
}

#[test]
fn later_signers_only_narrow_nothing_widens() {
    let w = World::real();
    let id = w.add_order(&params(&w.payee), None);
    w.env.mock_all_auths();
    let account = account::Client::new(&w.env, &w.account);
    account.add_signer(&id, &Signer::Delegated(Address::generate(&w.env)));
    assert_eq!(account.get_context_rule(&id).signers.len(), 1);
    set_time(&w.env, FIRST_DUE);
    w.enforcing();
    let thief = Address::generate(&w.env);
    assert!(
        !w.trigger(id, &thief, AMOUNT),
        "a signer on the rule does not open it to other payees"
    );
    assert!(!w.trigger(id, &w.payee, AMOUNT + 1));
    assert!(w.trigger(id, &w.payee, AMOUNT));
}

#[test]
fn a_payout_rule_style_approval_cannot_create_an_order_without_governance() {
    // The account only lets its own governance add a rule: a call to add_context_rule that is not
    // authorized by a rule on the account itself is refused, and no order is stored.
    let w = World::real();
    w.enforcing();
    let account = account::Client::new(&w.env, &w.account);
    let r = account.try_add_context_rule(
        &ContextRuleType::CallContract(w.token.clone()),
        &String::from_str(&w.env, "order"),
        &None,
        &Vec::new(&w.env),
        &Map::from_array(
            &w.env,
            [(w.policy.clone(), params(&w.payee).into_val(&w.env))],
        ),
    );
    assert!(r.is_err());
    assert!(!w.order_exists(1));
    w.env.mock_all_auths();
    assert_eq!(w.add_order(&params(&w.payee), None), 1);
    assert!(w.order_exists(1));
}

// ------------------------------------------------------------------ events

#[test]
fn events_describe_install_each_payment_and_removal() {
    let w = World::real();
    let id = w.add_order(&params(&w.payee), None);
    assert!(first_event_name(&w).contains(&std::string::String::from("standing_order_added")));
    set_time(&w.env, FIRST_DUE);
    w.enforcing();
    assert!(w.trigger(id, &w.payee, AMOUNT));
    assert_eq!(
        first_event_name(&w),
        std::vec![std::string::String::from("standing_order_paid")]
    );
    w.env.mock_all_auths();
    account::Client::new(&w.env, &w.account).remove_context_rule(&id);
    assert!(first_event_name(&w).contains(&std::string::String::from("standing_order_removed")));
}

// ------------------------------------------------------------------ test-only contracts

/// A policy that approves everything and keeps nothing: it stands for any other rule an account
/// might have that anyone can use without a signature.
#[contract]
pub struct OpenPolicy;

#[contractimpl]
impl OpenPolicy {
    pub fn install(_e: Env, _params: Val, _rule: ContextRule, _account: Address) {}
    pub fn enforce(
        _e: Env,
        _ctx: Context,
        _signers: Vec<Signer>,
        _rule: ContextRule,
        _account: Address,
    ) {
    }
    pub fn uninstall(_e: Env, _rule: ContextRule, _account: Address) {}
}

#[contracttype]
#[derive(Clone)]
pub enum HostileKey {
    Plan,
    Outer,
    Tried,
    Landed,
}

/// What the hostile token does once its own transfer is authorized.
#[contracttype]
#[derive(Clone)]
pub struct HostilePlan {
    /// 1: transfer on this same token again. 2: transfer on `token`. 3: the account's `execute`
    /// asked to transfer on `token`.
    pub mode: u32,
    pub token: Address,
    pub to: MuxedAddress,
    pub amount: i128,
}

/// A token that asks the account to authorize its transfer like a real token and then, inside that
/// transfer, calls back to ask for a second payment. It moves no money; what it records is how
/// many of its calls were authorized and how many of the callbacks landed.
#[contract]
pub struct HostileToken;

fn bump(e: &Env, key: HostileKey) {
    let n: u32 = e.storage().instance().get(&key).unwrap_or(0);
    e.storage().instance().set(&key, &(n + 1));
}

#[contractimpl]
impl HostileToken {
    pub fn plan(e: Env, plan: HostilePlan) {
        e.storage().instance().set(&HostileKey::Plan, &plan);
    }

    pub fn transfer(e: Env, from: Address, _to: MuxedAddress, _amount: i128) {
        from.require_auth();
        bump(&e, HostileKey::Outer);
        let Some(plan) = e
            .storage()
            .instance()
            .get::<_, HostilePlan>(&HostileKey::Plan)
        else {
            return;
        };
        bump(&e, HostileKey::Tried);
        let landed = match plan.mode {
            1 => TokenClient::new(&e, &e.current_contract_address())
                .try_transfer(&from, &plan.to, &plan.amount)
                .is_ok(),
            2 => TokenClient::new(&e, &plan.token)
                .try_transfer(&from, &plan.to, &plan.amount)
                .is_ok(),
            _ => {
                let inner: Vec<Val> = vec![
                    &e,
                    from.to_val(),
                    plan.to.to_val(),
                    plan.amount.into_val(&e),
                ];
                let args: Vec<Val> = vec![
                    &e,
                    plan.token.to_val(),
                    Symbol::new(&e, "transfer").to_val(),
                    inner.to_val(),
                ];
                e.try_invoke_contract::<Val, soroban_sdk::Error>(
                    &from,
                    &Symbol::new(&e, "execute"),
                    args,
                )
                .is_ok()
            }
        };
        if landed {
            bump(&e, HostileKey::Landed);
        }
    }

    /// (calls authorized, callbacks tried, callbacks that landed)
    pub fn counts(e: Env) -> (u32, u32, u32) {
        let get = |k: HostileKey| e.storage().instance().get(&k).unwrap_or(0);
        (
            get(HostileKey::Outer),
            get(HostileKey::Tried),
            get(HostileKey::Landed),
        )
    }
}

/// A contract that tries a transfer inside its own call and swallows any failure.
#[contract]
pub struct Swallower;

#[contractimpl]
impl Swallower {
    pub fn pay(e: Env, token: Address, from: Address, to: MuxedAddress, amount: i128) -> bool {
        TokenClient::new(&e, &token)
            .try_transfer(&from, &to, &amount)
            .is_ok()
    }
}

// ------------------------------------------------------------------ pure read

#[test]
fn get_order_is_a_pure_read_that_writes_nothing() {
    let w = World::direct();
    assert_eq!(w.install_direct(1, &params(&w.payee)), Outcome::Paid);
    let before = order_ttl(&w, 1);
    w.env.ledger().with_mut(|l| l.sequence_number += 1_000);
    for _ in 0..3 {
        assert_eq!(w.order(1).payments_left, PAYMENTS);
    }
    // Reading did not extend the entry: it lost exactly the ledgers that passed.
    assert_eq!(order_ttl(&w, 1), before - 1_000);
    // And a read of a missing order writes nothing either.
    assert!(w.client().try_get_order(&9, &w.account).is_err());
}

// ------------------------------------------------------------------ attacks through the real account

fn due_real() -> (World, u32) {
    let w = World::real();
    let id = w.add_order(&params(&w.payee), None);
    set_time(&w.env, FIRST_DUE);
    w.enforcing();
    (w, id)
}

#[test]
fn contexts_on_the_accounts_own_functions_are_not_authorized_by_an_order_rule() {
    let (w, id) = due_real();
    let e = &w.env;
    let inner: Vec<Val> = vec![
        e,
        w.account.to_val(),
        Address::generate(e).to_val(),
        10_000i128.into_val(e),
    ];
    let execute = w.context_of(
        &w.account,
        "execute",
        vec![
            e,
            w.token.to_val(),
            Symbol::new(e, "transfer").to_val(),
            inner.to_val(),
        ],
    );
    assert_eq!(w.check(&[execute], &[id]), Outcome::Refused(3002));
    for name in [
        "add_context_rule",
        "add_policy",
        "add_signer",
        "remove_context_rule",
        "remove_policy",
        "upgrade",
        "update_context_rule_valid_until",
    ] {
        let c = w.context_of(&w.account, name, vec![e]);
        assert_eq!(w.check(&[c], &[id]), Outcome::Refused(3002), "{name}");
    }
    // The same through a real entry: a stranger cannot add a signer to the order's rule.
    let signer = Signer::Delegated(Address::generate(e));
    let invoke = MockAuthInvoke {
        contract: &w.account,
        fn_name: "add_signer",
        args: vec![e, id.into_val(e), signer.into_val(e)],
        sub_invokes: &[],
    };
    let entry = w.entry(&invoke, &[id]);
    e.set_auths(core::slice::from_ref(&entry));
    let r = account::Client::new(e, &w.account)
        .try_add_signer(&id, &Signer::Delegated(Address::generate(e)));
    assert!(r.is_err());
    assert_eq!(
        account::Client::new(e, &w.account)
            .get_context_rule(&id)
            .signers
            .len(),
        0
    );
    assert_eq!(w.order(id).payments_left, PAYMENTS);
}

#[test]
fn contexts_on_the_policys_own_functions_are_not_authorized_by_an_order_rule() {
    let (w, id) = due_real();
    let e = &w.env;
    let rule = account::Client::new(e, &w.account).get_context_rule(&id);
    for name in ["install", "uninstall", "enforce", "get_order"] {
        let c = w.context_of(
            &w.policy,
            name,
            vec![e, rule.clone().into_val(e), w.account.to_val()],
        );
        assert_eq!(w.check(&[c], &[id]), Outcome::Refused(3002), "{name}");
    }
    assert_eq!(w.order(id).payments_left, PAYMENTS);
}

#[test]
fn removing_only_the_policy_deletes_the_order_and_leaves_the_rule_needing_its_signer() {
    let w = World::real();
    let id = w.add_order(&params(&w.payee), None);
    w.env.mock_all_auths();
    let account = account::Client::new(&w.env, &w.account);
    account.add_signer(&id, &Signer::Delegated(Address::generate(&w.env)));
    account.remove_policy(&id, &account.get_policy_id(&w.policy));
    assert!(!w.order_exists(id), "the policy dropped the order");
    assert_eq!(account.get_context_rule(&id).policies.len(), 0);
    set_time(&w.env, FIRST_DUE);
    w.enforcing();
    assert!(
        !w.trigger(id, &w.payee, AMOUNT),
        "the rule now needs its signer"
    );
    assert_eq!(w.balance(&w.payee), 0);
}

#[test]
fn a_second_policy_added_later_only_narrows() {
    let w = World::real();
    let id = w.add_order(&params(&w.payee), None);
    w.env.mock_all_auths();
    let open = w.env.register(OpenPolicy, ());
    account::Client::new(&w.env, &w.account).add_policy(&id, &open, &0u32.into_val(&w.env));
    set_time(&w.env, FIRST_DUE);
    w.enforcing();
    // An approve-everything policy next to ours widens nothing: every term is still enforced.
    let thief = Address::generate(&w.env);
    assert!(!w.trigger(id, &thief, AMOUNT));
    assert!(!w.trigger(id, &w.payee, AMOUNT + 1));
    assert!(w.trigger(id, &w.payee, AMOUNT));
    assert_eq!(w.balance(&thief), 0);
    assert_eq!(w.balance(&w.payee), AMOUNT);
}

#[test]
fn wrong_value_types_in_each_argument_position_are_refused() {
    let w = World::direct();
    let rule = ready(&w);
    let e = &w.env;
    let to: MuxedAddress = w.payee.clone().into();
    let good: [Val; 3] = [w.account.to_val(), to.to_val(), AMOUNT.into_val(e)];
    let wrong: [Val; 4] = [
        5u32.into_val(e),
        Symbol::new(e, "payee").to_val(),
        true.into_val(e),
        Val::VOID.to_val(),
    ];
    for position in 0..3 {
        for bad in wrong {
            let mut args = good;
            args[position] = bad;
            let c = w.context_of(&w.token, "transfer", Vec::from_slice(e, &args));
            assert_eq!(
                w.enforce_direct(&rule, &c),
                refused(Error::NotAllowed),
                "position {position}"
            );
        }
    }
    // The amount in another integer width is not the amount.
    for narrow in [
        (AMOUNT as u32).into_val(e),
        (AMOUNT as i32).into_val(e),
        (AMOUNT as u64).into_val(e),
        (AMOUNT as i64).into_val(e),
    ] {
        let mut args = good;
        args[2] = narrow;
        let c = w.context_of(&w.token, "transfer", Vec::from_slice(e, &args));
        assert_eq!(w.enforce_direct(&rule, &c), refused(Error::NotAllowed));
    }
    assert_eq!(w.order(1).payments_left, PAYMENTS);
    assert_eq!(w.pay_direct(&rule, &w.payee, AMOUNT), Outcome::Paid);
}

#[test]
fn a_real_token_approve_through_a_real_entry_is_refused() {
    let (w, id) = due_real();
    let e = &w.env;
    let spender = Address::generate(e);
    let invoke = MockAuthInvoke {
        contract: &w.token,
        fn_name: "approve",
        args: vec![
            e,
            w.account.to_val(),
            spender.to_val(),
            1_000i128.into_val(e),
            (e.ledger().sequence() + 100).into_val(e),
        ],
        sub_invokes: &[],
    };
    let entry = w.entry(&invoke, &[id]);
    e.set_auths(core::slice::from_ref(&entry));
    let r = TokenClient::new(e, &w.token).try_approve(
        &w.account,
        &spender,
        &1_000,
        &(e.ledger().sequence() + 100),
    );
    assert!(r.is_err());
    assert_eq!(
        TokenClient::new(e, &w.token).allowance(&w.account, &spender),
        0
    );
    assert_eq!(w.order(id).payments_left, PAYMENTS);
    assert!(w.trigger(id, &w.payee, AMOUNT));
}

#[test]
fn a_failure_swallowed_by_an_attacker_contract_after_the_policy_approved_leaves_no_state() {
    let w = World::real();
    let id = w.add_order(&params(&w.payee), None);
    // Empty the treasury: the policy approves, the token then fails, the attacker swallows it.
    w.env.mock_all_auths();
    let sink = Address::generate(&w.env);
    let all = w.balance(&w.account);
    TokenClient::new(&w.env, &w.token).transfer(&w.account, &sink, &all);
    let attacker = w.env.register(Swallower, ());
    set_time(&w.env, FIRST_DUE);
    w.enforcing();
    let to: MuxedAddress = w.payee.clone().into();
    let invoke = w.invoke_of(&to, AMOUNT, &[]);
    let entry = w.entry(&invoke, &[id]);
    w.env.set_auths(core::slice::from_ref(&entry));
    let client = SwallowerClient::new(&w.env, &attacker);
    assert!(!client.pay(&w.token, &w.account, &to, &AMOUNT));
    assert_eq!(w.order(id).payments_left, PAYMENTS);
    assert_eq!(w.order(id).next_due, FIRST_DUE);
    // The slot is free too: fund the account and the same ledger pays.
    w.env.mock_all_auths();
    StellarAssetClient::new(&w.env, &w.token).mint(&w.account, &AMOUNT);
    w.enforcing();
    assert!(w.trigger(id, &w.payee, AMOUNT));
    assert_eq!(w.balance(&w.payee), AMOUNT);
}

// ------------------------------------------------------------------ a hostile token

/// Three orders on one account: one on the hostile token, one more on the hostile token, and one
/// on a real token. Everything is due.
struct Hostile {
    w: World,
    hostile: Address,
    other_token: Address,
    other_payee: Address,
    first: u32,
    second_on_hostile: u32,
    second_on_real: u32,
}

fn hostile_world() -> Hostile {
    let mut w = World::real();
    let hostile = w.env.register(HostileToken, ());
    w.token = hostile.clone();
    let admin = Address::generate(&w.env);
    let other_token = w.env.register_stellar_asset_contract_v2(admin).address();
    StellarAssetClient::new(&w.env, &other_token).mint(&w.account, &10_000_000);
    let other_payee = Address::generate(&w.env);
    let first = w.add_order(&params(&w.payee), None);
    let second_on_hostile = w.add_order(&params(&other_payee), None);
    let second_on_real = w.add_order_on(&other_token, &params(&other_payee), None);
    set_time(&w.env, FIRST_DUE);
    w.enforcing();
    Hostile {
        w,
        hostile,
        other_token,
        other_payee,
        first,
        second_on_hostile,
        second_on_real,
    }
}

impl Hostile {
    /// A stranger asks the hostile token for the first order's payment, and the token calls back for
    /// a second payment. The callback is authorized in one of two ways: declared inside the same
    /// authorization as the first payment (so the account's policy sees both payments at once), or
    /// by an entry of its own that the callback uses. Returns whether the outer call held.
    fn run(
        &self,
        plan: HostilePlan,
        callback: &MockAuthInvoke,
        callback_rules: &[u32],
        declared: bool,
    ) -> bool {
        let w = &self.w;
        w.env.mock_all_auths();
        HostileTokenClient::new(&w.env, &self.hostile).plan(&plan);
        w.enforcing();
        let to: MuxedAddress = w.payee.clone().into();
        let mut entries = std::vec::Vec::new();
        let mut rules = std::vec![self.first];
        if declared {
            rules.extend_from_slice(callback_rules);
            let root = w.invoke_of(&to, AMOUNT, core::slice::from_ref(callback));
            entries.push(w.entry(&root, &rules));
        } else {
            entries.push(w.entry(&w.invoke_of(&to, AMOUNT, &[]), &rules));
            entries.push(w.entry(callback, callback_rules));
        }
        w.env.set_auths(&entries);
        TokenClient::new(&w.env, &self.hostile)
            .try_transfer(&w.account, &to, &AMOUNT)
            .is_ok()
    }

    fn counts(&self) -> (u32, u32, u32) {
        HostileTokenClient::new(&self.w.env, &self.hostile).counts()
    }

    fn orders_left(&self) -> [u32; 3] {
        let w = &self.w;
        [
            w.order(self.first).payments_left,
            w.order(self.second_on_hostile).payments_left,
            w.order(self.second_on_real).payments_left,
        ]
    }

    /// The outcome both ways of authorizing the callback must have: no second payment.
    fn assert_no_second_payment(&self, held: bool, declared: bool) {
        let w = &self.w;
        if declared {
            // The account's check saw two payments in one authorization and refused all of it.
            assert!(
                !held,
                "two payments declared together must be refused whole"
            );
            assert_eq!(self.counts(), (0, 0, 0));
            assert_eq!(self.orders_left(), [PAYMENTS, PAYMENTS, PAYMENTS]);
        } else {
            // The first payment is real; the callback was tried and did not land.
            assert!(held, "the outer call itself is a real payment");
            assert_eq!(self.counts(), (1, 1, 0));
            assert_eq!(self.orders_left(), [PAYMENTS - 1, PAYMENTS, PAYMENTS]);
        }
        assert_eq!(
            TokenClient::new(&w.env, &self.other_token).balance(&self.other_payee),
            0
        );
    }
}

#[test]
fn a_hostile_token_cannot_call_back_for_a_second_payment_of_the_same_order() {
    for declared in [true, false] {
        let h = hostile_world();
        let w = &h.w;
        let to: MuxedAddress = w.payee.clone().into();
        let plan = HostilePlan {
            mode: 1,
            token: h.hostile.clone(),
            to: to.clone(),
            amount: AMOUNT,
        };
        let callback = w.invoke_of(&to, AMOUNT, &[]);
        let held = h.run(plan, &callback, &[h.first], declared);
        h.assert_no_second_payment(held, declared);
    }
}

#[test]
fn a_hostile_token_cannot_call_back_for_a_payment_of_another_order_on_itself() {
    for declared in [true, false] {
        let h = hostile_world();
        let w = &h.w;
        let to: MuxedAddress = h.other_payee.clone().into();
        let plan = HostilePlan {
            mode: 1,
            token: h.hostile.clone(),
            to: to.clone(),
            amount: AMOUNT,
        };
        let callback = w.invoke_of(&to, AMOUNT, &[]);
        let held = h.run(plan, &callback, &[h.second_on_hostile], declared);
        h.assert_no_second_payment(held, declared);
    }
}

#[test]
fn a_hostile_token_cannot_call_back_for_a_payment_of_another_order_on_a_real_token() {
    for declared in [true, false] {
        let h = hostile_world();
        let w = &h.w;
        let to: MuxedAddress = h.other_payee.clone().into();
        let plan = HostilePlan {
            mode: 2,
            token: h.other_token.clone(),
            to: to.clone(),
            amount: AMOUNT,
        };
        let callback = w.invoke_on(&h.other_token, &to, AMOUNT, &[]);
        let held = h.run(plan, &callback, &[h.second_on_real], declared);
        h.assert_no_second_payment(held, declared);
    }
}

#[test]
fn a_hostile_token_cannot_call_back_through_the_accounts_execute() {
    for declared in [true, false] {
        let h = hostile_world();
        let w = &h.w;
        let to: MuxedAddress = h.other_payee.clone().into();
        let plan = HostilePlan {
            mode: 3,
            token: h.other_token.clone(),
            to: to.clone(),
            amount: AMOUNT,
        };
        // The callback asks the account to execute the other order's transfer.
        let inner = w.invoke_on(&h.other_token, &to, AMOUNT, &[]);
        let sub = [inner];
        let callback = MockAuthInvoke {
            contract: &w.account,
            fn_name: "execute",
            args: vec![
                &w.env,
                h.other_token.to_val(),
                Symbol::new(&w.env, "transfer").to_val(),
                vec![
                    &w.env,
                    w.account.to_val(),
                    to.to_val(),
                    AMOUNT.into_val(&w.env),
                ]
                .to_val(),
            ],
            sub_invokes: &sub,
        };
        let rules = [h.second_on_real, h.second_on_real];
        let held = h.run(plan, &callback, &rules, declared);
        h.assert_no_second_payment(held, declared);
    }
}

// ------------------------------------------------------------------ a limit of the design

/// This documents a limit of the design, not a property the contract can enforce. The contract only
/// sees the payment contexts handed to it; it cannot see which of them will really run. On an
/// account that also has any other rule usable without a signature, a stranger can put a payment
/// of the order into the same authorization as a root that rule allows, and never run it. The order
/// loses one of its payments and no money moves. The defense is in the product: a treasury with
/// orders must have no other rule usable without a signature (the linter treats any such rule as
/// critical), and orders of two different policy deployments must never share an account.
#[test]
fn limit_of_the_design_a_declared_unrun_payment_under_another_signerless_rule_uses_up_an_order_payment(
) {
    let w = World::real();
    let admin = Address::generate(&w.env);
    let other_token = w.env.register_stellar_asset_contract_v2(admin).address();
    StellarAssetClient::new(&w.env, &other_token).mint(&w.account, &1_000);
    let order = w.add_order(&params(&w.payee), None);
    let open = w.add_open_rule(&other_token);
    set_time(&w.env, FIRST_DUE);
    w.enforcing();
    let attacker = Address::generate(&w.env);
    let to_attacker: MuxedAddress = attacker.clone().into();
    let to_payee: MuxedAddress = w.payee.clone().into();
    // Root: a transfer the open rule allows, which really runs. Below it, declared and never run:
    // the order's payment.
    let declared = [w.invoke_of(&to_payee, AMOUNT, &[])];
    let root = w.invoke_on(&other_token, &to_attacker, 1, &declared);
    let entry = w.entry(&root, &[open, order]);
    w.env.set_auths(core::slice::from_ref(&entry));
    TokenClient::new(&w.env, &other_token).transfer(&w.account, &to_attacker, &1);
    assert_eq!(w.balance(&w.payee), 0, "the payee was paid nothing");
    assert_eq!(
        w.order(order).payments_left,
        PAYMENTS - 1,
        "yet the order has one payment fewer"
    );
}

// ------------------------------------------------------------------ the surface of the contract

#[test]
fn no_function_widens_an_order_and_nothing_calls_out() {
    let source = include_str!("lib.rs");
    let body = source
        .split("#[contractimpl]")
        .nth(1)
        .expect("the contract's functions");
    let body = body.split("#[cfg(test)]").next().unwrap();
    let mut names: std::vec::Vec<&str> = body
        .lines()
        .filter_map(|l| l.trim_start().strip_prefix("pub fn "))
        .map(|rest| rest.split(['(', '<']).next().unwrap())
        .collect();
    names.sort();
    assert_eq!(names, ["enforce", "get_order", "install", "uninstall"]);
    assert!(
        !source.contains("Client::new"),
        "the policy calls no other contract"
    );
    assert!(
        !source.contains("invoke_contract"),
        "the policy calls no other contract"
    );
    assert!(
        !source.contains("update_current_contract_wasm"),
        "no upgrade path"
    );
    // get_order is a pure read: its body and the reader it calls write and extend nothing.
    let read = source
        .split("pub fn get_order")
        .nth(1)
        .unwrap()
        .split("\n    }\n")
        .next()
        .unwrap();
    for word in ["extend_ttl", "keep_alive", ".set(", ".remove(", ".publish("] {
        assert!(!read.contains(word), "get_order must not use {word}");
    }
    let reader = source
        .split("fn read_order")
        .nth(1)
        .unwrap()
        .split("\n}\n")
        .next()
        .unwrap();
    for word in ["extend_ttl", "keep_alive", ".set(", ".remove("] {
        assert!(!reader.contains(word), "read_order must not use {word}");
    }
    assert!(
        source.matches("require_auth()").count() >= 3,
        "install, enforce and uninstall ask the account"
    );
}

// ------------------------------------------------------------------ vectors for the product
//
// `vectors.json` is read by the product's tests (packages/core) and checked here: the contract's
// constants, the lifetime rule, the encoding of an order's storage key, and the authorization
// entries this contract accepts for a fixed order (a payee with no memo id and one with a memo
// id). The product's builders must produce the same bytes. To rewrite the file after a deliberate
// change run: STANDING_ORDER_WRITE_VECTORS=1 cargo test --locked vectors (inside contracts/).

use soroban_sdk::xdr::{Limits, WriteXdr};

const FIXED_NONCE: i64 = 4_242;
const MEMO_ID: u64 = 77;

fn text_of(a: &Address) -> std::string::String {
    let s = a.to_string();
    let mut buf = [0u8; 64];
    let n = s.len() as usize;
    s.copy_into_slice(&mut buf[..n]);
    std::str::from_utf8(&buf[..n]).unwrap().into()
}

fn scval_base64(env: &Env, val: Val) -> std::string::String {
    xdr::ScVal::try_from_val(env, &val)
        .unwrap()
        .to_xdr_base64(Limits::none())
        .unwrap()
}

/// One accepted authorization: the entry the account takes with no signature, for a fixed order.
fn accepted_entry(memo: Option<u64>) -> std::string::String {
    let w = World::real();
    let to: MuxedAddress = match memo {
        Some(id) => MuxedAddress::new(w.payee.clone(), id),
        None => w.payee.clone().into(),
    };
    let mut p = params(&w.payee);
    p.payee = to.clone();
    let rule_id = w.add_order(&p, None);
    set_time(&w.env, FIRST_DUE);
    w.enforcing();
    let invoke = w.invoke_of(&to, AMOUNT, &[]);
    let mut entry = w.entry(&invoke, &[rule_id]);
    let expiry = match &mut entry.credentials {
        xdr::SorobanCredentials::Address(c) => {
            c.nonce = FIXED_NONCE;
            c.signature_expiration_ledger
        }
        _ => unreachable!("the entry is an address credential"),
    };
    assert!(
        w.send(&entry, &to, AMOUNT),
        "the real account must accept the fixed entry"
    );
    assert_eq!(w.order(rule_id).payments_left, PAYMENTS - 1);
    let key: Val = StorageKey::Order(w.account.clone(), rule_id).into_val(&w.env);
    std::format!(
        "    {{\n      \"memoId\": {},\n      \"account\": \"{}\",\n      \"token\": \"{}\",\n      \"payee\": \"{}\",\n      \"policy\": \"{}\",\n      \"amount\": \"{}\",\n      \"ruleId\": {},\n      \"nonce\": {},\n      \"expirationLedger\": {},\n      \"entry\": \"{}\",\n      \"storageKey\": \"{}\"\n    }}",
        memo.map_or(std::string::String::from("null"), |m| std::format!("{m}")),
        text_of(&w.account),
        text_of(&w.token),
        text_of(&w.payee),
        text_of(&w.policy),
        AMOUNT,
        rule_id,
        FIXED_NONCE,
        expiry,
        entry.to_xdr_base64(Limits::none()).unwrap(),
        scval_base64(&w.env, key),
    )
}

fn vectors_text() -> std::string::String {
    let spans: [u64; 10] = [
        0, 1, 2, 3, 59, 60, 86_400, 2_592_000, 5_736_958, 5_736_959,
    ];
    let cover: std::vec::Vec<std::string::String> = spans
        .iter()
        .map(|s| {
            std::format!(
                "    {{ \"seconds\": {}, \"ledgers\": {} }}",
                s,
                ledgers_to_cover(*s)
            )
        })
        .collect();
    std::format!(
        "{{\n  \"note\": \"Written by the contract's tests (cargo test vectors inside contracts/). The product's tests read it.\",\n  \"constants\": {{\n    \"assumedFastestLedgerSeconds\": {},\n    \"ttlMarginLedgers\": {},\n    \"minPeriodSeconds\": {},\n    \"maxPayments\": {}\n  }},\n  \"cover\": [\n{}\n  ],\n  \"authorizations\": [\n{},\n{}\n  ]\n}}\n",
        ASSUMED_FASTEST_LEDGER_SECONDS,
        TTL_MARGIN_LEDGERS,
        MIN_PERIOD_SECONDS,
        MAX_PAYMENTS,
        cover.join(",\n"),
        accepted_entry(None),
        accepted_entry(Some(MEMO_ID)),
    )
}

#[test]
fn the_vectors_file_matches_what_this_contract_accepts_and_computes() {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/vectors.json");
    let text = vectors_text();
    if std::env::var("STANDING_ORDER_WRITE_VECTORS").is_ok() {
        std::fs::write(path, &text).unwrap();
    }
    let on_disk = std::fs::read_to_string(path)
        .expect("vectors.json is missing: run with STANDING_ORDER_WRITE_VECTORS=1");
    assert_eq!(
        on_disk, text,
        "vectors.json differs from what the contract gives; rewrite it with STANDING_ORDER_WRITE_VECTORS=1 if the change is deliberate"
    );
    assert_eq!(ledgers_to_cover(60), 30 + u64::from(TTL_MARGIN_LEDGERS));
}
