import { REFERENCE_SITE } from "../../data/reference.js";

/**
 * A path of this app. On the hosted site it stays inside the app; from any other copy it opens the
 * hosted site's page, because the reference treasury's history lives in the hosted pool.
 */
export const hostedPath = (path: string): string =>
  window.location.origin === REFERENCE_SITE ? path : `${REFERENCE_SITE}${path}`;
