//! An independent attack suite for the standing order policy.
//!
//! These tests were written by a reviewer who had not seen the design, before reading the
//! contract's own tests. The list of attacks they were written from is kept outside the repository.
//! Each test keeps its original name and meaning; only the harness was adapted so that they run
//! against the built, pinned wasm in `contracts/artifacts` (not against the contract's source) and
//! against the pinned account in `contracts/test-artifacts`. Run them with `cargo test --locked`
//! in `contracts/`, so that anyone can repeat the review.
#![allow(clippy::too_many_arguments)]

use soroban_sdk::{
    auth::{Context, ContractContext},
    contract, contractimpl,
    testutils::{Address as _, Ledger as _},
    token::{StellarAssetClient, TokenClient},
    vec, xdr, Address, Env, IntoVal, Map, MuxedAddress, String as SString, Symbol, TryFromVal, Val,
    Vec,
};

/// The policy exactly as it is shipped and pinned: the release build in `contracts/artifacts`.
pub mod policy {
    soroban_sdk::contractimport!(file = "../artifacts/motion_carried_standing_order.wasm");
}
pub use policy::{Client as StandingOrderClient, Order, StandingOrderParams};

pub mod account {
    soroban_sdk::contractimport!(file = "../test-artifacts/openzeppelin_smart_account.wasm");
}
pub use account::{AuthPayload, ContextRuleType, Signer};

pub const T0: u64 = 1_000_000;
pub const AMOUNT: i128 = 100;
pub const PERIOD: u64 = 3_600;
pub const FIRST_DUE: u64 = T0 + 1_000;

// Policy error codes.
pub const NOT_INSTALLED: u32 = 3300;
pub const ALREADY_INSTALLED: u32 = 3301;
pub const ONLY_CALL_CONTRACT: u32 = 3302;
pub const NOT_ALLOWED: u32 = 3303;
pub const WRONG_PAYEE: u32 = 3304;
pub const WRONG_AMOUNT: u32 = 3305;
pub const INVALID_ORDER: u32 = 3306;
pub const RULE_HAS_SIGNERS: u32 = 3307;
pub const RULE_HAS_OTHER_POLICIES: u32 = 3308;
pub const FINISHED: u32 = 3309;
pub const NOT_DUE: u32 = 3310;
pub const ONCE_PER_LEDGER: u32 = 3311;
pub const MATH_OVERFLOW: u32 = 3312;
pub const BEYOND_LIFETIME: u32 = 3313;
/// The longest period or wait the contract accepts in this harness: the host's maximum entry time to
/// live here is 6,000,000, the host lets an entry live one ledger less, less the 14 day margin of
/// 241,920 ledgers, at 2 seconds a ledger.
pub const LIMIT_SECONDS: u64 = (6_000_000 - 1 - 241_920) * 2;
// Account error codes.
pub const RULE_NOT_FOUND: u32 = 3000;
pub const UNVALIDATED: u32 = 3002;

#[derive(Debug, PartialEq, Eq, Clone)]
pub enum Out {
    Ok,
    Code(u32),
    Other(std::string::String),
}

pub fn out<T: core::fmt::Debug, E: core::fmt::Debug>(
    r: Result<T, Result<soroban_sdk::Error, soroban_sdk::InvokeError>>,
    _p: core::marker::PhantomData<E>,
) -> Out {
    match r {
        Ok(_) => Out::Ok,
        Err(Ok(e)) => {
            if e.is_type(xdr::ScErrorType::Contract) {
                Out::Code(e.get_code())
            } else {
                Out::Other(std::format!("{e:?}"))
            }
        }
        Err(Err(e)) => Out::Other(std::format!("{e:?}")),
    }
}

pub fn flat<T: core::fmt::Debug>(
    r: Result<
        Result<T, soroban_sdk::ConversionError>,
        Result<soroban_sdk::Error, soroban_sdk::InvokeError>,
    >,
) -> Out {
    match r {
        Ok(Ok(_)) => Out::Ok,
        Ok(Err(e)) => Out::Other(std::format!("{e:?}")),
        Err(Ok(e)) => {
            if e.is_type(xdr::ScErrorType::Contract) {
                Out::Code(e.get_code())
            } else {
                Out::Other(std::format!("{e:?}"))
            }
        }
        Err(Err(e)) => Out::Other(std::format!("{e:?}")),
    }
}

/// A call tree for an authorization entry.
#[derive(Clone)]
pub struct Node {
    pub contract: Address,
    pub fn_name: &'static str,
    pub args: Vec<Val>,
    pub subs: std::vec::Vec<Node>,
}

pub fn transfer_node(
    env: &Env,
    token: &Address,
    from: &Address,
    to: &MuxedAddress,
    amount: i128,
) -> Node {
    Node {
        contract: token.clone(),
        fn_name: "transfer",
        args: vec![env, from.to_val(), to.to_val(), amount.into_val(env)],
        subs: std::vec::Vec::new(),
    }
}

pub fn count(n: &Node) -> u32 {
    1 + n.subs.iter().map(count).sum::<u32>()
}

fn sc_addr(env: &Env, a: &Address) -> xdr::ScAddress {
    match xdr::ScVal::try_from_val(env, &a.to_val()).unwrap() {
        xdr::ScVal::Address(a) => a,
        _ => unreachable!(),
    }
}

fn inv(env: &Env, n: &Node) -> xdr::SorobanAuthorizedInvocation {
    let args: std::vec::Vec<xdr::ScVal> = n
        .args
        .iter()
        .map(|v| xdr::ScVal::try_from_val(env, &v).unwrap())
        .collect();
    xdr::SorobanAuthorizedInvocation {
        function: xdr::SorobanAuthorizedFunction::ContractFn(xdr::InvokeContractArgs {
            contract_address: sc_addr(env, &n.contract),
            function_name: xdr::ScSymbol(n.fn_name.try_into().unwrap()),
            args: args.try_into().unwrap(),
        }),
        sub_invocations: n
            .subs
            .iter()
            .map(|s| inv(env, s))
            .collect::<std::vec::Vec<_>>()
            .try_into()
            .unwrap(),
    }
}

/// A signature-less authorization entry for the account. Nobody signs: the order's rule has no signers.
pub fn entry(
    env: &Env,
    account: &Address,
    root: &Node,
    rule_ids: &[u32],
    nonce: i64,
) -> xdr::SorobanAuthorizationEntry {
    let payload = AuthPayload {
        signers: Map::new(env),
        context_rule_ids: Vec::from_slice(env, rule_ids),
    };
    let pv: Val = payload.into_val(env);
    let sig = xdr::ScVal::try_from_val(env, &pv).unwrap();
    xdr::SorobanAuthorizationEntry {
        credentials: xdr::SorobanCredentials::Address(xdr::SorobanAddressCredentials {
            address: sc_addr(env, account),
            nonce,
            signature_expiration_ledger: env.ledger().sequence() + 100,
            signature: sig,
        }),
        root_invocation: inv(env, root),
    }
}

/// A test contract that does what an attacker contract can do.
#[contract]
pub struct Attacker;

#[contractimpl]
impl Attacker {
    /// Calls token.transfer `times` times and reports how many calls succeeded.
    pub fn pay_many(
        e: Env,
        token: Address,
        from: Address,
        to: MuxedAddress,
        amount: i128,
        times: u32,
    ) -> u32 {
        let c = TokenClient::new(&e, &token);
        let mut ok = 0;
        for _ in 0..times {
            if c.try_transfer(&from, &to, &amount).is_ok() {
                ok += 1;
            }
        }
        ok
    }
    /// Calls token.transfer once and swallows any failure.
    pub fn pay_swallow(
        e: Env,
        token: Address,
        from: Address,
        to: MuxedAddress,
        amount: i128,
    ) -> bool {
        TokenClient::new(&e, &token)
            .try_transfer(&from, &to, &amount)
            .is_ok()
    }
    /// Calls the account's require_auth with arguments of its own choice.
    pub fn demand(_e: Env, account: Address) {
        account.require_auth();
    }
    /// Calls any function on any contract and returns whether it worked.
    pub fn call_raw(e: Env, target: Address, f: Symbol, args: Vec<Val>) -> bool {
        e.try_invoke_contract::<Val, soroban_sdk::Error>(&target, &f, args)
            .is_ok()
    }
    /// Calls policy.enforce directly.
    pub fn poke_enforce(
        e: Env,
        policy: Address,
        ctx: Context,
        rule: account::ContextRule,
        acct: Address,
    ) {
        e.invoke_contract::<()>(
            &policy,
            &Symbol::new(&e, "enforce"),
            vec![
                &e,
                ctx.into_val(&e),
                Vec::<Signer>::new(&e).into_val(&e),
                rule.into_val(&e),
                acct.into_val(&e),
            ],
        );
    }
}

pub fn fresh_nonce() -> i64 {
    use std::sync::atomic::{AtomicI64, Ordering};
    static N: AtomicI64 = AtomicI64::new(1_000);
    N.fetch_add(1, Ordering::SeqCst)
}

pub struct World {
    pub env: Env,
    pub policy: Address,
    pub account: Address,
    pub admin: Address,
    pub token: Address,
    pub token2: Address,
    pub payee: Address,
    pub attacker: Address,
}

pub fn policy_address(env: &Env) -> Address {
    env.register(policy::WASM, ())
}

impl Default for World {
    fn default() -> Self {
        Self::new()
    }
}

impl World {
    pub fn new() -> World {
        let env = Env::default();
        env.ledger().with_mut(|l| {
            l.timestamp = T0;
            l.sequence_number = 10_000;
            l.min_persistent_entry_ttl = 3_000_000;
            l.min_temp_entry_ttl = 16;
            l.max_entry_ttl = 6_000_000;
        });
        env.mock_all_auths();
        let policy = policy_address(&env);
        let admin = Address::generate(&env);
        let account = Self::new_account(&env, &admin);
        let tadmin = Address::generate(&env);
        let token = env
            .register_stellar_asset_contract_v2(tadmin.clone())
            .address();
        let token2 = env.register_stellar_asset_contract_v2(tadmin).address();
        StellarAssetClient::new(&env, &token).mint(&account, &10_000);
        StellarAssetClient::new(&env, &token2).mint(&account, &10_000);
        let payee = Address::generate(&env);
        let attacker = Address::generate(&env);
        World {
            env,
            policy,
            account,
            admin,
            token,
            token2,
            payee,
            attacker,
        }
    }

    pub fn new_account(env: &Env, admin: &Address) -> Address {
        env.register(
            account::WASM,
            (
                vec![env, Signer::Delegated(admin.clone())],
                Map::<Address, Val>::new(env),
            ),
        )
    }

    pub fn acct(&self, a: &Address) -> account::Client<'_> {
        account::Client::new(&self.env, a)
    }

    pub fn params(&self) -> StandingOrderParams {
        StandingOrderParams {
            payee: self.payee.clone().into(),
            amount: AMOUNT,
            period_seconds: PERIOD,
            payments: 3,
            first_due: FIRST_DUE,
        }
    }

    /// Adds an order rule through the account's own rule change (governance, approved).
    pub fn try_add_order(
        &self,
        account: &Address,
        token: &Address,
        p: &StandingOrderParams,
    ) -> Result<u32, Out> {
        self.env.mock_all_auths();
        let mut pol: Map<Address, Val> = Map::new(&self.env);
        pol.set(self.policy.clone(), p.into_val(&self.env));
        let r = self.acct(account).try_add_context_rule(
            &ContextRuleType::CallContract(token.clone()),
            &SString::from_str(&self.env, "order"),
            &None,
            &Vec::new(&self.env),
            &pol,
        );
        let res = match r {
            Ok(Ok(rule)) => Ok(rule.id),
            other => Err(flat(other)),
        };
        self.no_mock();
        res
    }

    pub fn add_order(&self, p: &StandingOrderParams) -> u32 {
        self.try_add_order(&self.account, &self.token, p).unwrap()
    }

    /// Governance step through the account, with mocked authorization (setup only).
    pub fn governed<R>(&self, f: impl FnOnce() -> R) -> R {
        self.env.mock_all_auths();
        let r = f();
        self.no_mock();
        r
    }

    /// Switch off mocking: from here only real authorization entries count.
    pub fn no_mock(&self) {
        self.env.set_auths(&[]);
    }

    pub fn set_time(&self, ts: u64) {
        self.env.ledger().with_mut(|l| l.timestamp = ts);
    }
    pub fn next_ledger(&self) {
        self.env.ledger().with_mut(|l| l.sequence_number += 1);
    }
    pub fn set_ledger_and_time(&self, ts: u64) {
        self.set_time(ts);
        self.next_ledger();
    }

    pub fn balance(&self, token: &Address, who: &Address) -> i128 {
        TokenClient::new(&self.env, token).balance(who)
    }

    pub fn order(&self, rule: u32) -> Order {
        self.order_of(&self.account, rule)
    }
    pub fn order_of(&self, account: &Address, rule: u32) -> Order {
        StandingOrderClient::new(&self.env, &self.policy).get_order(&rule, account)
    }
    pub fn try_order_of(&self, account: &Address, rule: u32) -> Out {
        flat(StandingOrderClient::new(&self.env, &self.policy).try_get_order(&rule, account))
    }

    /// The real path: one top-level token.transfer with a real, signature-less authorization entry.
    pub fn pay_e2e(&self, rule: u32, to: &MuxedAddress, amount: i128) -> Out {
        self.pay_e2e_from(&self.account, &self.token, rule, to, amount, 0)
    }
    pub fn pay_e2e_from(
        &self,
        account: &Address,
        token: &Address,
        rule: u32,
        to: &MuxedAddress,
        amount: i128,
        nonce: i64,
    ) -> Out {
        let node = transfer_node(&self.env, token, account, to, amount);
        // nonce 0 means: pick a fresh one.
        let nonce = if nonce == 0 { fresh_nonce() } else { nonce };
        let e = entry(&self.env, account, &node, &[rule], nonce);
        self.env.set_auths(&[e]);
        let r = TokenClient::new(&self.env, token).try_transfer(account, to, &amount);
        flat(r)
    }

    /// Direct call into the real account wasm's __check_auth with hand-built contexts.
    pub fn check(&self, account: &Address, ctxs: &[Context], rules: &[u32]) -> Out {
        let payload = AuthPayload {
            signers: Map::new(&self.env),
            context_rule_ids: Vec::from_slice(&self.env, rules),
        };
        let r = self
            .env
            .try_invoke_contract_check_auth::<soroban_sdk::Error>(
                account,
                &soroban_sdk::BytesN::from_array(&self.env, &[7; 32]),
                payload.into_val(&self.env),
                &Vec::from_slice(&self.env, ctxs),
            );
        out(r, core::marker::PhantomData::<()>)
    }

    pub fn transfer_ctx(
        &self,
        token: &Address,
        from: &Address,
        to: &MuxedAddress,
        amount: i128,
    ) -> Context {
        Context::Contract(ContractContext {
            contract: token.clone(),
            fn_name: Symbol::new(&self.env, "transfer"),
            args: vec![
                &self.env,
                from.to_val(),
                to.to_val(),
                amount.into_val(&self.env),
            ],
        })
    }
    pub fn ctx(&self, contract: &Address, f: &str, args: Vec<Val>) -> Context {
        Context::Contract(ContractContext {
            contract: contract.clone(),
            fn_name: Symbol::new(&self.env, f),
            args,
        })
    }

    /// An attack that must fail: the real entry is refused by the host (the host hides the
    /// account's error code behind a generic authorization failure), and the same contexts through
    /// the account's __check_auth directly give the exact code.
    pub fn expect_refused(
        &self,
        account: &Address,
        token: &Address,
        rule: u32,
        to: &MuxedAddress,
        amount: i128,
        code: u32,
    ) {
        let c = self.transfer_ctx(token, account, to, amount);
        assert_eq!(
            self.check(account, &[c], &[rule]),
            Out::Code(code),
            "direct"
        );
        let r = self.pay_e2e_from(account, token, rule, to, amount, 0);
        match &r {
            Out::Other(s) if s.contains("InvalidAction") => {}
            // The token itself refuses some amounts (negative) before it asks the account.
            Out::Code(_) => {}
            other => panic!("end to end was not refused: {other:?}"),
        }
    }

    pub fn muxed(&self, a: &Address, id: u64) -> MuxedAddress {
        <MuxedAddress as soroban_sdk::testutils::MuxedAddress>::new(a, id)
    }
}

/// A permissive policy, for the one test that shows what an unrelated signer-less rule would allow.
#[contract]
pub struct OpenPolicy;

#[contractimpl]
impl OpenPolicy {
    /// Called by the account when a rule carrying this policy is added: accepts any parameters and
    /// stores nothing. Nobody authorizes, nothing is returned, it never fails and publishes no event.
    pub fn install(_e: Env, _p: Val, _rule: account::ContextRule, _account: Address) {}
    /// Called by the account for every context the rule is named for: allows every call, whatever
    /// the context, the signers or the rule, by returning without a panic. It never fails.
    pub fn enforce(
        _e: Env,
        _ctx: Context,
        _s: Vec<Signer>,
        _rule: account::ContextRule,
        _account: Address,
    ) {
    }
    /// Called by the account when the rule is removed: does nothing and never fails.
    pub fn uninstall(_e: Env, _rule: account::ContextRule, _account: Address) {}
}
