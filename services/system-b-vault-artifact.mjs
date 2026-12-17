// Canonical System B source-vault artifact (see build-system-b-artifacts.mjs).
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AbiCoder, Interface, getAddress, getCreate2Address, keccak256, zeroPadValue } from "ethers";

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

// Version 3 (ownerless) vault. Its constructor has no chain-specific
// arguments, and it is deployed through CreateX with a salt guarded by the
// activator address, so it has one address on every source chain and only the
// activator can create it there.
const artifactV3 = JSON.parse(readFileSync(path.resolve(here, "system-b-artifacts/system-b-source-vault-v3.json"), "utf8"));
if (keccak256(artifactV3.bytecode) !== artifactV3.bytecodeHash) throw new Error("System B V3 vault artifact is corrupted.");

export const CREATEX_ADDRESS = "0xba5Ed099633D3B313e4D5F7bdc1305d3c28ba5Ed";
export const CREATEX_ABI = ["function deployCreate2(bytes32 salt, bytes initCode) payable returns (address newContract)"];
export const VAULT_V3_ABI = artifactV3.abi;
export const VAULT_V3_BYTECODE = artifactV3.bytecode;
export const VAULT_V3_BYTECODE_HASH = artifactV3.bytecodeHash;
export const VAULT_V3_RUNTIME_HASH = artifactV3.runtimeHash;

const sortAddresses = (list) => [...list].map(getAddress).sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));

/** Constructor arguments of the V3 vault: identical on every source chain. */
export function vaultV3ConstructorArgs(roles) {
  return [BigInt(roles.destinationChainId), sortAddresses(roles.attestors), roles.threshold, getAddress(roles.foundation), getAddress(roles.relayer)];
}

export function vaultV3InitCode(roles) {
  const encoded = AbiCoder.defaultAbiCoder().encode(["uint256", "address[]", "uint8", "address", "address"], vaultV3ConstructorArgs(roles));
  return `${VAULT_V3_BYTECODE}${encoded.slice(2)}`;
}

/** Checks a CreateX salt that only `deployer` can use and that is valid on every chain. */
export function assertGuardedSalt(salt, deployer) {
  if (!/^0x[0-9a-fA-F]{64}$/.test(salt || "")) throw new Error("The V3 vault salt must be 32 bytes.");
  if (getAddress(`0x${salt.slice(2, 42)}`) !== getAddress(deployer)) throw new Error("The V3 vault salt must start with the activator address.");
  if (salt.slice(42, 44) !== "00") throw new Error("The V3 vault salt must have no cross-chain redeploy protection (21st byte 0x00).");
}

/** Address CreateX gives the V3 vault when `deployer` calls deployCreate2(salt, initCode). */
export function predictVaultV3Address(roles, { salt = roles.vaultSalt, deployer = roles.activator, createX = CREATEX_ADDRESS } = {}) {
  assertGuardedSalt(salt, deployer);
  const guardedSalt = keccak256(`${zeroPadValue(getAddress(deployer), 32)}${salt.slice(2)}`);
  return getCreate2Address(getAddress(createX), guardedSalt, keccak256(vaultV3InitCode(roles)));
}

/** Calldata for the activator's CreateX call that deploys the V3 vault. */
export function vaultV3DeployData(roles, salt = roles.vaultSalt) {
  return new Interface(CREATEX_ABI).encodeFunctionData("deployCreate2", [salt, vaultV3InitCode(roles)]);
}
