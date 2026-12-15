import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  AbiCoder,
  getAddress,
  keccak256,
  toBeHex,
} from "ethers";
import solc from "solc";

export const BRIDGE_RESERVE_ADDRESS = "0x0000000000000000000000000000000000000650";
export const BRIDGE_CAP_WEI = 650_000_000n * 10n ** 18n;

const contractFiles = [
  "ArithmosBridgeReserve.sol",
  "RobinhoodBridgeVault.sol",
  "TestArithm.sol",
  "TeamVesting.sol",
];
const coder = AbiCoder.defaultAbiCoder();
export const ECOSYSTEM_ALLOCATION_WEI = 100_000_000n * 10n ** 18n;
export const TEAM_ALLOCATION_WEI = 50_000_000n * 10n ** 18n;
export const TEAM_VESTING_ADDRESS = "0x0000000000000000000000000000000000000651";

export async function compileBridgeContracts() {
  const sources = {};
  for (const fileName of contractFiles) {
    const filePath = fileURLToPath(new URL(`../contracts/${fileName}`, import.meta.url));
    sources[fileName] = { content: await readFile(filePath, "utf8") };
  }
  const input = {
    language: "Solidity",
    sources,
    settings: {
      optimizer: { enabled: true, runs: 500 },
      viaIR: true,
      evmVersion: "london",
      outputSelection: {
        "*": {
          "*": ["abi", "storageLayout", "evm.bytecode.object", "evm.deployedBytecode.object"],
        },
      },
    },
  };
  const output = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (output.errors ?? []).filter((entry) => entry.severity === "error");
  if (errors.length > 0) {
    throw new Error(errors.map((entry) => entry.formattedMessage).join("\n"));
  }
  return output.contracts;
}

export async function compileBridgeReserve() {
  const contracts = await compileBridgeContracts();
  return contracts["ArithmosBridgeReserve.sol"].ArithmosBridgeReserve;
}

function packStorageValue(storage, layout, label, value) {
  const entry = storageEntry(layout.storage, label);
  const key = toBeHex(BigInt(entry.slot), 32);
  const shift = BigInt(entry.offset) * 8n;
  const bitLength = BigInt(layout.types[entry.type].numberOfBytes) * 8n;
  const mask = ((1n << bitLength) - 1n) << shift;
  const existing = BigInt(storage[key] ?? "0x0");
  const packed = (existing & ~mask) | ((BigInt(value) << shift) & mask);
  setStorage(storage, BigInt(entry.slot), packed);
}

export async function buildTeamVestingAccount({ beneficiary, startTimestamp }) {
  const normalizedBeneficiary = getAddress(beneficiary);
  const start = BigInt(startTimestamp);
  if (
    BigInt(normalizedBeneficiary) === 0n
    || start <= 0n
    || start > (1n << 64n) - 1n
  ) {
    throw new Error("Provide a non-zero team EOA and a valid genesis timestamp.");
  }

  const contracts = await compileBridgeContracts();
  const compiled = contracts["TeamVesting.sol"].TeamVesting;
  const storage = {};
  packStorageValue(storage, compiled.storageLayout, "beneficiary", BigInt(normalizedBeneficiary));
  packStorageValue(storage, compiled.storageLayout, "startTimestamp", start);

  return {
    address: TEAM_VESTING_ADDRESS,
    account: {
      balance: toBeHex(TEAM_ALLOCATION_WEI),
      code: `0x${compiled.evm.deployedBytecode.object}`,
      storage,
    },
    config: {
      beneficiary: normalizedBeneficiary,
      allocationWei: TEAM_ALLOCATION_WEI.toString(),
      startTimestamp: start.toString(),
      cliffSeconds: 365 * 24 * 60 * 60,
      vestingSeconds: 4 * 365 * 24 * 60 * 60,
      evmVersion: "london",
      compilerVersion: solc.version(),
    },
    abi: compiled.abi,
  };
}

function storageEntry(layout, label) {
  const entry = layout.find((item) => item.label === label);
  if (!entry) throw new Error(`Missing storage entry: ${label}`);
  return entry;
}

function setStorage(storage, slot, value) {
  if (value === 0n) return;
  storage[toBeHex(slot, 32)] = toBeHex(value, 32);
}

export async function buildBridgeReserveAccount({ attestors, threshold }) {
  if (!Array.isArray(attestors) || !Number.isInteger(threshold)) {
    throw new Error("Provide an attestors array and an integer threshold.");
  }
  const normalized = attestors.map((address) => getAddress(address));
  const sorted = [...normalized].sort((left, right) => {
    const leftValue = BigInt(left.toLowerCase());
    const rightValue = BigInt(right.toLowerCase());
    return leftValue < rightValue ? -1 : leftValue > rightValue ? 1 : 0;
  });
  if (
    sorted.length < 3
    || sorted.length > 20
    || threshold < 2
    || threshold > sorted.length
    || new Set(sorted.map((address) => address.toLowerCase())).size !== sorted.length
  ) {
    throw new Error("Attestors must be 3–20 unique addresses with a threshold of at least 2.");
  }

  const contracts = await compileBridgeContracts();
  const compiled = contracts["ArithmosBridgeReserve.sol"].ArithmosBridgeReserve;
  const layout = compiled.storageLayout.storage;
  const hashSlot = BigInt(storageEntry(layout, "expectedAttestorConfigHash").slot);
  const initializedSlot = BigInt(storageEntry(layout, "initialized").slot);
  const initializedOffset = storageEntry(layout, "initialized").offset;
  const signerMappingSlot = BigInt(storageEntry(layout, "isAttestor").slot);
  const attestorArraySlot = BigInt(storageEntry(layout, "attestors").slot);
  const thresholdSlot = BigInt(storageEntry(layout, "threshold").slot);

  const configHash = keccak256(coder.encode(["address[]", "uint8"], [sorted, threshold]));
  const storage = {};
  setStorage(storage, hashSlot, BigInt(configHash));
  setStorage(storage, initializedSlot, 1n << BigInt(initializedOffset * 8));
  setStorage(storage, thresholdSlot, BigInt(threshold));

  for (const address of sorted) {
    const mapSlot = BigInt(
      keccak256(coder.encode(["address", "uint256"], [address, signerMappingSlot])),
    );
    setStorage(storage, mapSlot, 1n);
  }

  setStorage(storage, attestorArraySlot, BigInt(sorted.length));
  const arrayBase = BigInt(keccak256(coder.encode(["uint256"], [attestorArraySlot])));
  sorted.forEach((address, index) => {
    setStorage(storage, arrayBase + BigInt(index), BigInt(address));
  });

  return {
    address: BRIDGE_RESERVE_ADDRESS,
    account: {
      balance: toBeHex(BRIDGE_CAP_WEI),
      code: `0x${compiled.evm.deployedBytecode.object}`,
      storage,
    },
    config: {
      asset: "ARITHM",
      reserveWei: BRIDGE_CAP_WEI.toString(),
      attestors: sorted,
      threshold,
      configHash,
      evmVersion: "london",
      compilerVersion: solc.version(),
    },
    abi: compiled.abi,
  };
}

export async function mergeBridgeReserveIntoGenesis(genesis, config) {
  if (
    genesis?.config?.chainId !== 7_777_002
    || genesis?.config?.londonBlock !== 0
    || !genesis.config.qbft
    || !genesis.extraData
    || typeof genesis.alloc !== "object"
    || genesis.alloc === null
    || Array.isArray(genesis.alloc)
  ) {
    throw new Error("Input must be an Arithmos Chain ID 7777002 QBFT genesis with London active at block zero.");
  }
  const reserve = await buildBridgeReserveAccount(config);
  if (genesis.alloc[reserve.address] !== undefined) {
    throw new Error(`Genesis already allocates the reserved bridge contract address ${reserve.address}.`);
  }
  return {
    ...genesis,
    alloc: {
      ...genesis.alloc,
      [reserve.address]: reserve.account,
    },
  };
}

export async function mergeProductionAllocationsIntoGenesis(genesis, config) {
  const ecosystemAddress = getAddress(config.ecosystemAddress);
  const teamBeneficiary = getAddress(config.teamBeneficiary);
  const genesisTimestamp = BigInt(config.genesisTimestamp);
  if (
    BigInt(ecosystemAddress) === 0n
    || BigInt(teamBeneficiary) === 0n
    || ecosystemAddress === teamBeneficiary
    || ecosystemAddress.toLowerCase() === BRIDGE_RESERVE_ADDRESS.toLowerCase()
    || ecosystemAddress.toLowerCase() === TEAM_VESTING_ADDRESS.toLowerCase()
    || teamBeneficiary.toLowerCase() === BRIDGE_RESERVE_ADDRESS.toLowerCase()
    || teamBeneficiary.toLowerCase() === TEAM_VESTING_ADDRESS.toLowerCase()
    || genesisTimestamp <= 0n
    || genesisTimestamp > (1n << 64n) - 1n
  ) {
    throw new Error("Genesis needs distinct non-zero EOA addresses and a valid start timestamp.");
  }
  const genesisWithReserve = await mergeBridgeReserveIntoGenesis(genesis, config);
  const teamVesting = await buildTeamVestingAccount({
    beneficiary: teamBeneficiary,
    startTimestamp: genesisTimestamp,
  });
  const existingAddresses = new Set(Object.keys(genesisWithReserve.alloc).map((address) => address.toLowerCase()));
  if (
    existingAddresses.has(ecosystemAddress.toLowerCase())
    || existingAddresses.has(teamVesting.address.toLowerCase())
  ) {
    throw new Error("Genesis already allocates an ecosystem or team-vesting address.");
  }
  return {
    ...genesisWithReserve,
    timestamp: toBeHex(genesisTimestamp),
    alloc: {
      ...genesisWithReserve.alloc,
      [ecosystemAddress]: { balance: toBeHex(ECOSYSTEM_ALLOCATION_WEI) },
      [teamVesting.address]: teamVesting.account,
    },
  };
}

async function runCli() {
  const configIndex = process.argv.indexOf("--config");
  const outputIndex = process.argv.indexOf("--out");
  const genesisIndex = process.argv.indexOf("--genesis");
  if (configIndex < 0 || !process.argv[configIndex + 1]) {
    throw new Error(
      "Usage: node bridge-reserve-genesis.mjs --config <public-production-config.json> [--genesis <candidate.json>] [--out <output.json>]",
    );
  }
  const config = JSON.parse(await readFile(process.argv[configIndex + 1], "utf8"));
  let output;
  if (genesisIndex >= 0 && process.argv[genesisIndex + 1]) {
    const candidate = JSON.parse(await readFile(process.argv[genesisIndex + 1], "utf8"));
    const genesis = await mergeProductionAllocationsIntoGenesis(candidate, config);
    output = JSON.stringify(genesis, null, 2);
  } else {
    const result = await buildBridgeReserveAccount(config);
    output = JSON.stringify(
      { address: result.address, account: result.account, config: result.config },
      null,
      2,
    );
  }
  if (outputIndex >= 0 && process.argv[outputIndex + 1]) {
    await writeFile(process.argv[outputIndex + 1], `${output}\n`);
  } else {
    process.stdout.write(`${output}\n`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runCli().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
