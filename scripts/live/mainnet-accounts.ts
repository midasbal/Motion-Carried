/**
 * The mainnet account the live claims may print findings about, kept apart from the set that reads
 * it so another set can name it without running that set's claims.
 */

/**
 * The issuer of a public token, locked on purpose: its own key has weight 0 and no other signer
 * exists, its authorization flags are immutable, and it publishes a home domain. Nobody can ever
 * sign for it, so reading it exposes no one's weakness; the product's check says exactly that.
 * Chosen over any live multisig because a claim of ours must not print the structure of an account
 * that someone else still has to keep safe.
 */
export const LOCKED_ISSUER = "GDSTRSHXHGJ7ZIVRBXEYE5Q74XUVCUSEKEBR7UCHEUUEK72N7I7KJ6JH";
