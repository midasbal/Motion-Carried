import { type ApprovalSession, POOL_LIMITS } from "@motion-carried/core";
import { fail, isRecord } from "../respond.js";

/** Check the shape of a posted session; its cryptography is checked by addApprovalSession. */
export function sessionOf(v: unknown): ApprovalSession {
  if (
    !isRecord(v) ||
    typeof v.signer !== "string" ||
    v.signer.length === 0 ||
    v.signer.length > 400 ||
    !Array.isArray(v.approvals)
  ) {
    return fail("bad_request", "A session needs a signer and one approval for every chunk.");
  }
  if (
    v.approvals.length > POOL_LIMITS.chunks ||
    v.approvals.some((a) => a !== null && !isRecord(a))
  ) {
    return fail("bad_request", "A session holds one approval object for every chunk.");
  }
  return v as unknown as ApprovalSession;
}
