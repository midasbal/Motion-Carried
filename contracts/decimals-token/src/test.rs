extern crate std;

use super::*;
use soroban_sdk::{testutils::Address as _, Env};

#[test]
fn the_scale_is_the_one_set_at_init_and_a_transfer_moves_exactly_the_amount() {
    let env = Env::default();
    env.mock_all_auths();
    let id = env.register(DecimalsToken, ());
    let client = DecimalsTokenClient::new(&env, &id);
    let (from, to) = (Address::generate(&env), Address::generate(&env));
    client.init(&6);
    assert_eq!(client.decimals(), 6);
    client.mint(&from, &1_000_000_000);
    client.transfer(&from, &MuxedAddress::from(to.clone()), &100_000_000);
    assert_eq!(client.balance(&to), 100_000_000);
    assert_eq!(client.balance(&from), 900_000_000);
}

#[test]
#[should_panic(expected = "insufficient balance")]
fn overdrawing_is_refused() {
    let env = Env::default();
    env.mock_all_auths();
    let id = env.register(DecimalsToken, ());
    let client = DecimalsTokenClient::new(&env, &id);
    let (from, to) = (Address::generate(&env), Address::generate(&env));
    client.init(&6);
    client.mint(&from, &10);
    client.transfer(&from, &MuxedAddress::from(to), &11);
}
