/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Set to "on" to put the developer lab pages into a build; every other value, or none, leaves them out. */
  readonly VITE_LAB?: string;
  /** Set to "on" for a preview build (Vercel sets it from its deploy environment, see vite.config.ts): the design switcher is offered. */
  readonly VITE_DESIGN_PREVIEW?: string;
  /** "testnet" (default) or "mainnet". */
  readonly VITE_NETWORK?: string;
  /** The pool to ask. Default: the project's pool on the test network; none on the main network. */
  readonly VITE_POOL_URL?: string;
  /** A Soroban RPC. Default: the public one of the test network; none on the main network. */
  readonly VITE_RPC_URL?: string;
  /** A Horizon server. Default: the network's public one. */
  readonly VITE_HORIZON_URL?: string;
}
