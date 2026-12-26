import { chainCall, type PoolContext } from "../context.js";
import { fail } from "../respond.js";

/**
 * A wallet signer (`delegated:G...`) is the account G itself: a proof by its key counts here only
 * while that key can still sign for the account, which the account's own signers say now. A key
 * the account has since dropped (its master weight set to zero) could once sign for it and cannot
 * any more, so it must not still cancel, switch private reads or issue tokens at this pool.
 */
export async function delegateStillSigns(ctx: PoolContext, signerId: string): Promise<void> {
  if (!signerId.startsWith("delegated:")) return;
  const account = signerId.slice("delegated:".length);
  if (!(await chainCall(() => ctx.chain.masterKeyCanSign(account)))) {
    fail(
      "not_a_signer",
      `The wallet ${account} can no longer sign for its own account (its key was removed or given no weight), so a proof by it is not accepted.`,
    );
  }
}
