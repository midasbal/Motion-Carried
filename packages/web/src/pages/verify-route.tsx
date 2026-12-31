import { useEffect, useRef } from "react";
import { packFromSearch, REFERENCE_PAYOUT_PROPOSAL } from "../data/reference.js";
import { useSearch } from "../router.js";
import { useGuide } from "./guide.js";
import type { PageProps } from "./props.js";
import { VerifyPage } from "./verify.js";
import { PacksBlock, usePackChecks } from "./verify-packs.js";

/**
 * The page of its own for checking something: a composed form, the result, and the four sample packs
 * under it. A pack is named in the address (`/verify?pack=honest`) and checked at once, by the same
 * code that checks a pasted file, with its verdict beside it as when it is pressed. Only the four
 * committed packs can be named; the address never carries a file or a URL.
 */
export function VerifyRoute(props: PageProps) {
  const search = useSearch();
  const which = packFromSearch(search);
  const checks = usePackChecks(props.app);
  const guide = useGuide();
  const asked = useRef<string | undefined>(undefined);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a named pack is checked once per address.
  useEffect(() => {
    if (which === undefined || asked.current === `${which}${search}`) return;
    asked.current = `${which}${search}`;
    void checks.check(which);
  }, [which, search]);

  return (
    <VerifyPage
      {...props}
      heading="Check a file yourself"
      suggest={
        guide.record?.active && guide.record.mode === "own" && guide.record.proposal !== undefined
          ? { label: "Use your payout's id", value: guide.record.proposal }
          : { label: "Use the reference payout's id", value: REFERENCE_PAYOUT_PROPOSAL }
      }
      {...(checks.request ? { request: checks.request } : {})}
      afterResult={<PacksBlock checks={checks} />}
    />
  );
}
