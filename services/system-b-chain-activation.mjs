// Attestor-side verification for activating a new source chain. A chain is
// attested only when its vault was created by a transaction whose calldata is
// byte-for-byte the canonical vault bytecode with the canonical constructor
// arguments (chain ID, native coin, attestors, foundation, operations,
// relayer), and the chain is supported and not active yet.

import { Contract, getAddress } from "ethers";
import { ARITHMOS_CHAIN_ID, chainById } from "./system-b-chains.mjs";
import { vaultDeployData } from "./system-b-vault-artifact.mjs";

export const ADD_SOURCE_CHAIN_TYPES = {
  AddSourceChain: [
    { name: "sourceChainId", type: "uint256" },
    { name: "sourceVault", type: "address" },
    { name: "nonce", type: "uint256" },
  ],
};
const ZERO = "0x0000000000000000000000000000000000000000";

function reject(message, statusCode = 422) {
  throw Object.assign(new Error(message), { statusCode });
}

export async function verifyChainActivation({
  sourceChainId,
  sourceProvider,
  destinationProvider,
  gatewayAddress,
  vaultAddress,
  deployTransactionHash,
  roles,
  requiredConfirmations = 12,
}) {
  const chain = chainById(sourceChainId);
  if (!chain || (chain.status !== "activatable" && chain.status !== "live")) reject("This chain cannot be activated.", 400);
  if (!/^0x[0-9a-fA-F]{64}$/.test(deployTransactionHash || "") || !/^0x[0-9a-fA-F]{40}$/.test(vaultAddress || "")) {
    reject("Provide the vault address and its deployment transaction hash.", 400);
  }
  const [sourceNetwork, destinationNetwork] = await Promise.all([sourceProvider.getNetwork(), destinationProvider.getNetwork()]);
  if (sourceNetwork.chainId !== BigInt(sourceChainId)) reject("The source RPC is on the wrong chain.", 503);
  if (destinationNetwork.chainId !== BigInt(ARITHMOS_CHAIN_ID)) reject("The Arithmos RPC is on the wrong chain.", 503);

  const gateway = new Contract(gatewayAddress, [
    "function sourceVaultByChain(uint256) view returns (address)",
    "function getAttestors() view returns (address[])",
    "function threshold() view returns (uint8)",
    "function attestationNonce() view returns (uint256)",
  ], destinationProvider);
  const [existing, gatewayAttestors, gatewayThreshold, nonce] = await Promise.all([
    gateway.sourceVaultByChain(BigInt(sourceChainId)),
    gateway.getAttestors(),
    gateway.threshold(),
    gateway.attestationNonce(),
  ]);
  if (getAddress(existing) !== ZERO) reject("This chain is already active.");
  const sorted = (list) => list.map(getAddress).sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
  if (JSON.stringify(sorted(gatewayAttestors)) !== JSON.stringify(sorted(roles.attestors)) || Number(gatewayThreshold) !== roles.threshold) {
    reject("Configured roles do not match the hub attestor set.", 503);
  }

  const [transaction, receipt, latest] = await Promise.all([
    sourceProvider.getTransaction(deployTransactionHash),
    sourceProvider.getTransactionReceipt(deployTransactionHash),
    // Raw call: ethers briefly caches identical block queries.
    sourceProvider.send("eth_blockNumber", []),
  ]);
  if (!transaction || !receipt || receipt.status !== 1) reject("The vault deployment transaction is missing or failed.");
  if (transaction.to !== null) reject("The vault must be created directly by its deployment transaction.");
  if (!receipt.contractAddress || getAddress(receipt.contractAddress) !== getAddress(vaultAddress)) {
    reject("The deployment transaction did not create this vault address.");
  }
  if (BigInt(latest) - BigInt(receipt.blockNumber) + 1n < BigInt(requiredConfirmations)) {
    reject("The vault deployment does not have enough confirmations yet.");
  }
  if (transaction.data.toLowerCase() !== vaultDeployData(chain, roles).toLowerCase()) {
    reject("The vault bytecode or constructor arguments are not canonical.");
  }
  const code = await sourceProvider.getCode(vaultAddress);
  if (!code || code === "0x") reject("The vault has no contract code.");

  return {
    domain: { name: "Arithmos Market Gateway", version: "2", chainId: Number(ARITHMOS_CHAIN_ID), verifyingContract: getAddress(gatewayAddress) },
    types: ADD_SOURCE_CHAIN_TYPES,
    value: { sourceChainId: BigInt(sourceChainId), sourceVault: getAddress(vaultAddress), nonce },
  };
}
