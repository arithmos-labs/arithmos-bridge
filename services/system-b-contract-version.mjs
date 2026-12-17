// Which generation of the market contracts the services talk to. V2 is the
// first mainnet set (with an owner and emergency paths); V3 is the ownerless
// set. The value changes the EIP-712 domain versions every service signs or
// verifies, and how the activator deploys a source vault.
//   ARITHMOS_MARKETS_CONTRACT_VERSION=2 (default) or 3

export function marketsContractVersion(env = process.env) {
  const value = String(env.ARITHMOS_MARKETS_CONTRACT_VERSION || "2").trim();
  if (value !== "2" && value !== "3") throw new Error("ARITHMOS_MARKETS_CONTRACT_VERSION must be 2 or 3.");
  return Number(value);
}

/** EIP-712 domain versions of each contract in a contract generation. */
export function domainVersions(version = marketsContractVersion()) {
  return version === 3
    ? { gateway: "3", sourceVault: "3", userVaultFactory: "3", actionVerifier: "3" }
    : { gateway: "2", sourceVault: "2", userVaultFactory: "1", actionVerifier: "1" };
}
