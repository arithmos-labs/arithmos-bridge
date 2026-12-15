// Canonical System B source-vault artifact (see build-system-b-artifacts.mjs).
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AbiCoder, getAddress, keccak256 } from "ethers";

const here = path.dirname(fileURLToPath(import.meta.url));
const artifact = JSON.parse(readFileSync(path.resolve(here, "system-b-artifacts/system-b-source-vault.json"), "utf8"));
if (keccak256(artifact.bytecode) !== artifact.bytecodeHash) throw new Error("System B vault artifact is corrupted.");

export const VAULT_ABI = artifact.abi;
export const VAULT_BYTECODE = artifact.bytecode;
export const VAULT_BYTECODE_HASH = artifact.bytecodeHash;
export const VAULT_SOURCE_HASH = artifact.sourceHash;

/** Constructor arguments every System B vault must use on `chain`. */
export function vaultConstructorArgs(chain, roles) {
  return [
    BigInt(chain.chainId),
    chain.native.name,
    chain.native.symbol,
    [...roles.attestors].map(getAddress).sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())),
    roles.threshold,
    getAddress(roles.foundation),
    getAddress(roles.operations),
    getAddress(roles.relayer),
  ];
}

/** Exact creation calldata for the canonical vault on `chain`. */
export function vaultDeployData(chain, roles) {
  const encoded = AbiCoder.defaultAbiCoder().encode(
    ["uint256", "string", "string", "address[]", "uint8", "address", "address", "address"],
    vaultConstructorArgs(chain, roles),
  );
  return `${VAULT_BYTECODE}${encoded.slice(2)}`;
}
