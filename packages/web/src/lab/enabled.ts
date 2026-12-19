/**
 * DEVELOPER LAB: the /lab pages exist only to verify passkey and wallet signing in
 * real browsers. They are not part of the product. They are built into the web app by
 * default; build with VITE_LAB=off to leave them out (the routes are then not registered and the
 * lab code is not in the bundle).
 */
export const LAB_ENABLED = import.meta.env.VITE_LAB !== "off";
