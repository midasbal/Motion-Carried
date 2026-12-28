#![no_std]
//! Standing order: an account policy that lets anyone send one exact payment to one payee once
//! every period, for a fixed number of payments.
//!
//! One context rule on a smart account, scoped to one token, with no signers and this policy as
//! its only policy. The rule authorizes exactly `transfer(account, payee, amount)` on the token,
//! no sooner than `next_due`, and never more than `payments` times. Nobody holds a key for it:
//! the payee, a keeper or a stranger sends the transaction, and nothing but that payment is
//! possible. The account's own governance creates the order by adding the rule and ends it by
//! removing the rule (or setting its end); the policy has no other entry point that changes an
//! order, no admin, no upgrade path and no call to any other contract.
//!
//! Time is the ledger's close time in seconds. After a payment the next one is due one full
//! period after the close time it was sent at, so two payments are never closer than a period,
//! and a missed period is not caught up.
//!
//! The policy writes when the account asks it to authorize, before the transfer runs, and a
//! failed transaction reverts that write with the rest. A payment that is declared in an
//! authorization but never executed would still use its slot; the guard below allows one
//! standing order payment per account per ledger, which closes that for an authorization that
//! declares payments of two orders.
//!
//! The public items of this crate are described with plain `//` comments, not `///` doc
//! comments, on purpose: `soroban-sdk` embeds doc attributes in the contract spec inside the
//! wasm, so a changed doc line changes the code hash of the deployed contract (sha256
//! 855c61b7dd0ab3f9a8865b8b1420563079aca861f76cfa698530add8bb02865a). The `///` lines that were
//! already here are part of that hash and stay exactly as they are.
//!
//! Storage in one place: persistent storage holds one `Order` per account and rule under
//! `StorageKey::Order`, kept alive by `keep_alive` (the entry is extended on install and on every
//! payment, to the span until the next due time plus a margin; a read never extends it).
//! Temporary storage holds the ledger of an account's last payment under `StorageKey::LastPayment`
//! for the one-payment-per-ledger guard. Instance storage is not used.

use soroban_sdk::{
    auth::{Context, ContractContext},
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error,
    symbol_short, Address, Env, MuxedAddress, TryFromVal, Vec,
};

// The types the account hands to a policy come from the pinned account contract's own spec.
mod account {
    soroban_sdk::contractimport!(file = "../test-artifacts/openzeppelin_smart_account.wasm");
}
use account::{ContextRule, ContextRuleType, Signer};

/// The shortest time between two payments: one minute.
pub const MIN_PERIOD_SECONDS: u64 = 60;
/// The most payments one order holds.
pub const MAX_PAYMENTS: u32 = 1_000;

/// Time to live is counted in ledgers, by protocol, while periods are in seconds. An entry is
/// kept alive for a span of seconds at this many seconds per ledger, which is 2.5 times faster
/// than ledgers close today (the network's target is five seconds), so the order outlives its next
/// due time even if validators vote for faster ledgers.
pub const ASSUMED_FASTEST_LEDGER_SECONDS: u64 = 2;
/// Extra ledgers on top of the period, fourteen days at five seconds a ledger.
pub const TTL_MARGIN_LEDGERS: u32 = 14 * 17_280;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StandingOrderParams {
    /// The only recipient, matched exactly, memo id included.
    pub payee: MuxedAddress,
    /// The exact amount of every payment, in the token's base units.
    pub amount: i128,
    /// The least time between two payments, in seconds of ledger close time.
    pub period_seconds: u64,
    /// How many payments in all.
    pub payments: u32,
    /// The close time from which the first payment may be sent.
    pub first_due: u64,
}

// The stored order of one account and rule. Written by install and enforce, read by enforce and
// get_order, removed by uninstall. The fields below that have no `///` line of their own:
//   token           the token contract the rule is scoped to; the only contract a payment may call.
//   payee           the only recipient, matched exactly (a memo id included); copied from the params.
//   amount          the exact amount of every payment, in the token's base units; always above zero.
//   period_seconds  the least time between two payments, at least MIN_PERIOD_SECONDS (60).
//   payments_left   how many payments remain; it counts down from `payments` to zero, and at zero
//                   enforce refuses with Finished.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Order {
    pub token: Address,
    pub payee: MuxedAddress,
    pub amount: i128,
    pub period_seconds: u64,
    /// How many payments the order was created with.
    pub payments: u32,
    pub payments_left: u32,
    /// The close time from which the next payment may be sent.
    pub next_due: u64,
}

// Storage keys and their lifetimes. Order is PERSISTENT storage (its counters must survive), kept
// alive by keep_alive: on install for the longer of the wait until the first payment and one
// period, after every payment for one period, each at two seconds per ledger plus fourteen days of
// margin, never beyond the network's maximum. LastPayment is TEMPORARY storage and is allowed to
// expire. INSTANCE storage is unused: the contract has no admin and no setting.
#[contracttype]
pub enum StorageKey {
    /// One order per account and rule. Persistent: the counters must survive.
    Order(Address, u32),
    /// The ledger of an account's last payment. Temporary: it only has to live through a ledger.
    LastPayment(Address),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    /// No order is stored for this account and rule.
    NotInstalled = 3300,
    /// An order is already stored for this account and rule.
    AlreadyInstalled = 3301,
    /// The rule is not scoped to one token's contract.
    OnlyCallContractAllowed = 3302,
    /// The call is not a `transfer` of the order's token from the account.
    NotAllowed = 3303,
    /// The recipient is not the order's payee.
    WrongPayee = 3304,
    /// The amount is not the order's amount.
    WrongAmount = 3305,
    /// A parameter is outside its bounds.
    InvalidOrder = 3306,
    /// The rule has signers.
    RuleHasSigners = 3307,
    /// The rule has a policy besides this one.
    RuleHasOtherPolicies = 3308,
    /// Every payment of the order has been made.
    Finished = 3309,
    /// The next payment is not due yet.
    NotDue = 3310,
    /// The account already made a standing order payment in this ledger.
    OncePerLedger = 3311,
    /// A time or amount calculation overflowed.
    MathOverflow = 3312,
    /// The period, or the wait until the first payment, is longer than the network lets an entry
    /// live (at the assumed fastest ledger rate and with the margin), so the order could not be kept
    /// alive until its next due time.
    BeyondEntryLifetimeLimit = 3313,
}

// Event StandingOrderAdded: published by install, once, after the order is stored.
// Topics: the event name (standing_order_added), smart_account, context_rule_id.
// Data (a map by field name): token (the token contract), payee, amount (base units),
// period_seconds, payments (how many in all), first_due (close time from which the first payment
// may be sent).
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StandingOrderAdded {
    #[topic]
    pub smart_account: Address,
    #[topic]
    pub context_rule_id: u32,
    pub token: Address,
    pub payee: MuxedAddress,
    pub amount: i128,
    pub period_seconds: u64,
    pub payments: u32,
    pub first_due: u64,
}

// Event StandingOrderPaid: published by enforce, once per authorized payment, after the order's
// counters are updated (so it is rolled back with the transaction if the transfer fails).
// Topics: the event name (standing_order_paid), smart_account, context_rule_id.
// Data (a map by field name): payee, amount (base units), payment_number (1 for the first
// payment), payments_left (after this one), next_due (close time from which the next payment may be
// sent; it is only meaningful while payments_left is above zero).
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StandingOrderPaid {
    #[topic]
    pub smart_account: Address,
    #[topic]
    pub context_rule_id: u32,
    pub payee: MuxedAddress,
    pub amount: i128,
    pub payment_number: u32,
    pub payments_left: u32,
    pub next_due: u64,
}

// Event StandingOrderRemoved: published by uninstall, only when an order was stored.
// Topics: the event name (standing_order_removed), smart_account, context_rule_id.
// Data (a map by field name): payments_made (how many payments ran before the order ended).
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StandingOrderRemoved {
    #[topic]
    pub smart_account: Address,
    #[topic]
    pub context_rule_id: u32,
    pub payments_made: u32,
}

fn fail(e: &Env, error: Error) -> ! {
    panic_with_error!(e, error)
}

/// How many ledgers an entry must live to cover `seconds` of close time: the span at the assumed
/// fastest ledger rate, rounded up, plus the margin. No overflow is possible in a u64.
fn ledgers_to_cover(seconds: u64) -> u64 {
    seconds.div_ceil(ASSUMED_FASTEST_LEDGER_SECONDS) + u64::from(TTL_MARGIN_LEDGERS)
}

/// Whether the network lets an entry live long enough to cover `seconds`. The limit is read from
/// the host every time, never typed here.
fn fits_network_lifetime(e: &Env, seconds: u64) -> bool {
    ledgers_to_cover(seconds) <= u64::from(e.storage().max_ttl())
}

/// Keep the order's entry alive for `seconds` of close time (see `ledgers_to_cover`), never beyond
/// the network's maximum. Orders are only accepted when their spans fit, so the clamp only matters
/// if the network lowers its maximum afterwards.
fn keep_alive(e: &Env, key: &StorageKey, seconds: u64) {
    let want = u32::try_from(ledgers_to_cover(seconds))
        .unwrap_or(u32::MAX)
        .min(e.storage().max_ttl());
    e.storage().persistent().extend_ttl(key, want, want);
}

fn read_order(e: &Env, key: &StorageKey) -> Order {
    e.storage()
        .persistent()
        .get(key)
        .unwrap_or_else(|| fail(e, Error::NotInstalled))
}

#[contract]
pub struct StandingOrder;

// The four entry points of the policy. The account calls install, enforce and uninstall; anyone
// may call get_order. Every failure is a contract error of Error (a panic with that code, so the
// transaction fails and nothing it did is kept). No function calls another contract.
#[contractimpl]
impl StandingOrder {
    // install(e, params, context_rule, smart_account)
    //
    // What it does: stores a new order for this account and rule and publishes StandingOrderAdded.
    // Who authorizes: smart_account (smart_account.require_auth()); the account does this when its
    // own governance rule has added the context rule that names this policy.
    // Arguments:
    //   e             the contract environment, passed by the host.
    //   params        the order: payee, amount (base units), period_seconds, payments, first_due
    //                 (see StandingOrderParams).
    //   context_rule  the rule being installed. It must be scoped to one token contract
    //                 (CallContract), have no signers and have this policy as its only policy.
    //   smart_account the account the order belongs to.
    // Returns: nothing.
    // Errors, in the order they are checked:
    //   OnlyCallContractAllowed (3302)  the rule is not scoped to one token's contract.
    //   InvalidOrder (3306)             the token is the account itself or this policy.
    //   RuleHasSigners (3307)           the rule lists signers.
    //   RuleHasOtherPolicies (3308)     the rule has any policy besides this one, or none.
    //   AlreadyInstalled (3301)         an order is stored for this account and rule already.
    //   InvalidOrder (3306)             the amount is zero or less, payments is zero or above
    //                                   MAX_PAYMENTS (1000), or the period is under MIN_PERIOD_SECONDS (60).
    //   BeyondEntryLifetimeLimit (3313) the wait until the first payment, or the period, is longer
    //                                   than the network lets an entry live.
    //   MathOverflow (3312)             the last due time or the whole order's total overflows.
    // Events: StandingOrderAdded, after the order is stored.
    // Storage: writes Order(smart_account, rule id) in persistent storage and extends its life.
    /// Called by the account when a rule carrying this policy is added.
    pub fn install(
        e: Env,
        params: StandingOrderParams,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        smart_account.require_auth();

        let ContextRuleType::CallContract(token) = &context_rule.context_type else {
            fail(&e, Error::OnlyCallContractAllowed)
        };
        let this = e.current_contract_address();
        if token == &smart_account || token == &this {
            fail(&e, Error::InvalidOrder)
        }
        if !context_rule.signers.is_empty() {
            fail(&e, Error::RuleHasSigners)
        }
        if context_rule.policies.len() != 1 || context_rule.policies.get(0) != Some(this) {
            fail(&e, Error::RuleHasOtherPolicies)
        }
        let key = StorageKey::Order(smart_account.clone(), context_rule.id);
        if e.storage().persistent().has(&key) {
            fail(&e, Error::AlreadyInstalled)
        }

        if params.amount <= 0
            || params.payments == 0
            || params.payments > MAX_PAYMENTS
            || params.period_seconds < MIN_PERIOD_SECONDS
        {
            fail(&e, Error::InvalidOrder)
        }
        // The entry must be able to live until the next due time: until the first payment now, and
        // for a period after every payment. A first payment already due waits no time.
        let wait = params.first_due.saturating_sub(e.ledger().timestamp());
        if !fits_network_lifetime(&e, wait) || !fits_network_lifetime(&e, params.period_seconds) {
            fail(&e, Error::BeyondEntryLifetimeLimit)
        }
        // The last payment can be due no sooner than this, and the whole order's total must be a number.
        let span = params
            .period_seconds
            .checked_mul(u64::from(params.payments - 1))
            .and_then(|s| params.first_due.checked_add(s));
        if span.is_none()
            || params
                .amount
                .checked_mul(i128::from(params.payments))
                .is_none()
        {
            fail(&e, Error::MathOverflow)
        }

        let order = Order {
            token: token.clone(),
            payee: params.payee.clone(),
            amount: params.amount,
            period_seconds: params.period_seconds,
            payments: params.payments,
            payments_left: params.payments,
            next_due: params.first_due,
        };
        e.storage().persistent().set(&key, &order);
        keep_alive(&e, &key, wait.max(order.period_seconds));

        StandingOrderAdded {
            smart_account,
            context_rule_id: context_rule.id,
            token: order.token,
            payee: order.payee,
            amount: order.amount,
            period_seconds: order.period_seconds,
            payments: order.payments,
            first_due: order.next_due,
        }
        .publish(&e);
    }

    // enforce(e, context, _authenticated_signers, context_rule, smart_account)
    //
    // What it does: decides whether one authorized call may run under the order and, if so, counts
    // it: one payment less, the next one due a full period after this ledger's close time.
    // Who authorizes: smart_account (smart_account.require_auth()). The account calls it from its
    // own __check_auth for every context the rule is named for, so a stranger who sends the
    // transaction needs no key of the policy's.
    // Arguments:
    //   e                       the contract environment, passed by the host.
    //   context                 the call being authorized; it must be a contract call of
    //                           transfer(from, to, amount) on the order's token, with from equal
    //                           to smart_account, to equal to the payee and amount equal to the order's.
    //   _authenticated_signers  the signers the account verified; ignored on purpose, because a
    //                           signer may pay nothing a stranger may not.
    //   context_rule            the rule the call is made under; it must still be scoped to the
    //                           order's token. Its id selects the stored order.
    //   smart_account           the account paying.
    // Returns: nothing (it refuses by panicking).
    // Errors:
    //   NotInstalled (3300)     no order is stored for this account and rule.
    //   NotAllowed (3303)       the context is not a contract call, or is not transfer of the
    //                           order's token with three arguments, or the rule is not scoped to
    //                           that token, or the sender is not the account, or an argument is
    //                           not of the expected type.
    //   WrongPayee (3304)       the recipient is not the order's payee.
    //   WrongAmount (3305)      the amount is not the order's amount.
    //   Finished (3309)         no payment is left.
    //   NotDue (3310)           the ledger's close time is before next_due.
    //   OncePerLedger (3311)    this account already made a standing order payment in this ledger.
    //   MathOverflow (3312)     the next due time would overflow.
    // Events: StandingOrderPaid, after the counters are updated.
    // Storage: rewrites the Order (persistent, life extended by one period plus the margin) and
    // writes LastPayment(smart_account) (temporary) with this ledger's number.
    /// Called by the account, from its `__check_auth`, for every context the rule is named for.
    /// Refuses by panicking. The signers are ignored on purpose: a signer pays nothing a stranger
    /// cannot.
    pub fn enforce(
        e: Env,
        context: Context,
        _authenticated_signers: Vec<Signer>,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        smart_account.require_auth();

        let key = StorageKey::Order(smart_account.clone(), context_rule.id);
        let mut order = read_order(&e, &key);

        let Context::Contract(ContractContext {
            contract,
            fn_name,
            args,
        }) = context
        else {
            fail(&e, Error::NotAllowed)
        };
        if contract != order.token
            || fn_name != symbol_short!("transfer")
            || args.len() != 3
            || context_rule.context_type != ContextRuleType::CallContract(order.token.clone())
        {
            fail(&e, Error::NotAllowed)
        }
        let from = Address::try_from_val(&e, &args.get_unchecked(0))
            .unwrap_or_else(|_| fail(&e, Error::NotAllowed));
        if from != smart_account {
            fail(&e, Error::NotAllowed)
        }
        let to = MuxedAddress::try_from_val(&e, &args.get_unchecked(1))
            .unwrap_or_else(|_| fail(&e, Error::NotAllowed));
        if to != order.payee {
            fail(&e, Error::WrongPayee)
        }
        let amount = i128::try_from_val(&e, &args.get_unchecked(2))
            .unwrap_or_else(|_| fail(&e, Error::NotAllowed));
        if amount != order.amount {
            fail(&e, Error::WrongAmount)
        }

        if order.payments_left == 0 {
            fail(&e, Error::Finished)
        }
        let now = e.ledger().timestamp();
        if now < order.next_due {
            fail(&e, Error::NotDue)
        }
        let ledger = e.ledger().sequence();
        let last = StorageKey::LastPayment(smart_account.clone());
        if e.storage().temporary().get::<_, u32>(&last) == Some(ledger) {
            fail(&e, Error::OncePerLedger)
        }

        order.payments_left -= 1;
        order.next_due = now
            .checked_add(order.period_seconds)
            .unwrap_or_else(|| fail(&e, Error::MathOverflow));
        e.storage().persistent().set(&key, &order);
        keep_alive(&e, &key, order.period_seconds);
        e.storage().temporary().set(&last, &ledger);

        StandingOrderPaid {
            smart_account,
            context_rule_id: context_rule.id,
            payee: order.payee,
            amount: order.amount,
            payment_number: order.payments - order.payments_left,
            payments_left: order.payments_left,
            next_due: order.next_due,
        }
        .publish(&e);
    }

    // uninstall(e, context_rule, smart_account)
    //
    // What it does: removes the order of this account and rule, if there is one.
    // Who authorizes: smart_account (smart_account.require_auth()); the account calls it when the
    // rule or the policy is removed.
    // Arguments:
    //   e             the contract environment, passed by the host.
    //   context_rule  the rule being removed; its id selects the order.
    //   smart_account the account the order belongs to.
    // Returns: nothing.
    // Errors: none of its own. A missing order is not an error.
    // Events: StandingOrderRemoved, only when an order was stored and is now removed.
    // Storage: removes Order(smart_account, rule id) from persistent storage; LastPayment is left
    // to expire on its own.
    /// Called by the account when the rule or the policy is removed. Never fails for a missing
    /// order: the account ignores a failure here anyway.
    pub fn uninstall(e: Env, context_rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();

        let key = StorageKey::Order(smart_account.clone(), context_rule.id);
        let order: Option<Order> = e.storage().persistent().get(&key);
        if let Some(order) = order {
            e.storage().persistent().remove(&key);
            StandingOrderRemoved {
                smart_account,
                context_rule_id: context_rule.id,
                payments_made: order.payments - order.payments_left,
            }
            .publish(&e);
        }
    }

    // get_order(e, context_rule_id, smart_account) -> Order
    //
    // What it does: returns the stored order of an account's rule.
    // Who authorizes: nobody; anyone may call it, and it needs no authorization.
    // Arguments:
    //   e                the contract environment, passed by the host.
    //   context_rule_id  the id of the account's context rule that carries the order.
    //   smart_account    the account the order belongs to.
    // Returns: the Order (token, payee, amount, period_seconds, payments, payments_left, next_due).
    // Errors: NotInstalled (3300) when no order is stored for this account and rule.
    // Events: none. Storage: reads Order (persistent) and writes nothing, not even a life extension.
    /// The stored order of an account's rule. A pure read: it writes nothing, not even a time to
    /// live extension. Anyone can extend the entry with the network's own extend operation.
    pub fn get_order(e: Env, context_rule_id: u32, smart_account: Address) -> Order {
        read_order(&e, &StorageKey::Order(smart_account, context_rule_id))
    }
}

#[cfg(test)]
mod test;
