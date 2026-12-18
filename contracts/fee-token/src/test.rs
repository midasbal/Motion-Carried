extern crate std;

use super::*;
use soroban_sdk::{testutils::Address as _, Env};

#[test]
fn a_transfer_delivers_less_than_the_decode_says() {
    let env = Env::default();
    env.mock_all_auths();
    let id = env.register(FeeToken, ());
    let client = FeeTokenClient::new(&env, &id);
    let (from, to, collector) = (
        Address::generate(&env),
        Address::generate(&env),
        Address::generate(&env),
    );
    client.init(&collector, &100);
    client.mint(&from, &1_000_0000000);
    client.transfer(&from, &MuxedAddress::from(to.clone()), &100_0000000);
    assert_eq!(client.balance(&to), 99_0000000);
    assert_eq!(client.balance(&collector), 1_0000000);
    assert_eq!(client.balance(&from), 900_0000000);
}

#[test]
#[should_panic(expected = "insufficient balance")]
fn overdrawing_is_refused() {
    let env = Env::default();
    env.mock_all_auths();
    let id = env.register(FeeToken, ());
    let client = FeeTokenClient::new(&env, &id);
    let (from, to) = (Address::generate(&env), Address::generate(&env));
    client.init(&Address::generate(&env), &100);
    client.mint(&from, &10);
    client.transfer(&from, &MuxedAddress::from(to), &11);
}

#[test]
fn the_fee_can_be_switched_off_and_on() {
    let env = Env::default();
    env.mock_all_auths();
    let id = env.register(FeeToken, ());
    let client = FeeTokenClient::new(&env, &id);
    let (from, to, collector) = (
        Address::generate(&env),
        Address::generate(&env),
        Address::generate(&env),
    );
    client.init(&collector, &0);
    client.mint(&from, &1_000);
    client.transfer(&from, &MuxedAddress::from(to.clone()), &100);
    assert_eq!(client.balance(&to), 100);
    client.set_fee(&100);
    client.transfer(&from, &MuxedAddress::from(to.clone()), &100);
    assert_eq!(client.balance(&to), 199);
    assert_eq!(client.balance(&collector), 1);
}
