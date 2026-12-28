/**
 * DEVELOPER LAB: the /lab pages exist only to verify passkey and wallet signing in
 * real browsers. They are not part of the product, and the lab holds a signer key in the page's
 * memory, which the app itself never does. They are left out of every build unless the build says
 * VITE_LAB=on (the routes are then not registered and the lab code is not in the bundle).
 */
export const LAB_ENABLED = import.meta.env.VITE_LAB === "on";
