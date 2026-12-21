/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Set to "off" to remove the developer lab pages from a build. */
  readonly VITE_LAB?: string;
  /** "testnet" (default) or "mainnet". */
  readonly VITE_NETWORK?: string;
  /** The pool to ask. Default: the project's pool on the test network; none on the main network. */
  readonly VITE_POOL_URL?: string;
  /** A Soroban RPC. Default: the public one of the test network; none on the main network. */
  readonly VITE_RPC_URL?: string;
  /** A Horizon server. Default: the network's public one. */
  readonly VITE_HORIZON_URL?: string;
}
