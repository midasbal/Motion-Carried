/**
 * Contracts already deployed on testnet that this product builds on. They are
 * shared infrastructure owned by others (their rent is extended by whoever needs
 * them, see carried health, extend and restore), so they are named here, never redeployed.
 */
export const TESTNET_CONTRACTS = {
  /** OpenZeppelin stellar-accounts 0.8.0 account wasm (digest scheme preimage-v1). */
  accountWasmHash: "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1",
  ed25519Verifier: "CAAVTMCBXEIBPR64EAASKFXERVPYFZA2JYP5A3BG6PESWEFUJX5IHKN4",
  webauthnVerifier: "CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F",
  thresholdPolicy: "CAZ2WFUDXGX265LOEARFEOYYUL6F4BYWXZLGUAWZNJY3MRFPNLSZVS4S",
  weightedThresholdPolicy: "CDBYLFLUNPAYGE3AHZSMB4TFWECFCCHX6CJFMFO6HRPKK2W5PFU2LCKE",
  spendingLimitPolicy: "CC3CEYQAP6NPNFIYSWL5MVZRCPJZGWX4XO7WDEJOUVGO2FZX5OONYPA5",
  /** Stellar Asset Contract of the native asset. */
  nativeAsset: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
} as const;
