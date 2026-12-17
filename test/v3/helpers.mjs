// Shared helpers for the version 3 contract tests: local ganache chains,
// fixed test keys, the 2-of-3 attestor set and the EIP-712 type definitions.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ganache from "ganache";
import solc from "solc";
import {
  AbiCoder,
  BrowserProvider,
  Contract,
  ContractFactory,
  Interface,
  Wallet,
  getCreate2Address,
  keccak256,
  parseEther,
  toUtf8Bytes,
  zeroPadValue,
} from "ethers";
import { compileV3, SETTINGS } from "../../scripts/build-v3.mjs";
export { SETTINGS };

export const ARITHMOS = 7_777_002;
export const ROBINHOOD = 4_663;
export const BNB = 56;
export const NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
export const coder = AbiCoder.defaultAbiCoder();

export const keys = {
  deployer: `0x${"11".repeat(32)}`,
  relayer: `0x${"22".repeat(32)}`,
  foundation: `0x${"33".repeat(32)}`,
  service: `0x${"44".repeat(32)}`,
  alice: `0x${"55".repeat(32)}`,
  bob: `0x${"66".repeat(32)}`,
  stranger: `0x${"77".repeat(32)}`,
  attestorA: `0x${"a1".repeat(32)}`,
  attestorB: `0x${"b2".repeat(32)}`,
  attestorC: `0x${"c3".repeat(32)}`,
};
export const attestorWallets = [keys.attestorA, keys.attestorB, keys.attestorC]
  .map((key) => new Wallet(key))
  .sort((a, b) => (a.address.toLowerCase() < b.address.toLowerCase() ? -1 : 1));
export const attestors = attestorWallets.map((wallet) => wallet.address);

export const artifacts = compileV3();

// Small helpers compiled only for the tests.
export const helperOutput = JSON.parse(solc.compile(JSON.stringify({
  language: "Solidity",
  sources: {
    "Helpers.sol": {
      content: `
        pragma solidity ^0.8.30;
        contract TestToken {
          string public name = "Test Dollar";
          string public symbol = "TUSD";
          uint8 public decimals = 6;
          mapping(address => uint256) public balanceOf;
          mapping(address => mapping(address => uint256)) public allowance;
          function mint(address to, uint256 amount) external { balanceOf[to] += amount; }
          function approve(address spender, uint256 amount) external returns (bool) { allowance[msg.sender][spender] = amount; return true; }
          function transfer(address to, uint256 amount) external returns (bool) { balanceOf[msg.sender] -= amount; balanceOf[to] += amount; return true; }
          function transferFrom(address from, address to, uint256 amount) external returns (bool) {
            allowance[from][msg.sender] -= amount; balanceOf[from] -= amount; balanceOf[to] += amount; return true;
          }
        }
        contract Create2Deployer {
          event Deployed(address deployed);
          function deploy(bytes32 salt, bytes calldata code) external returns (address deployed) {
            bytes memory initCode = code;
            assembly { deployed := create2(0, add(initCode, 0x20), mload(initCode), salt) }
            require(deployed != address(0), "deploy failed");
            emit Deployed(deployed);
          }
        }`,
    },
  },
  settings: { ...SETTINGS, outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } },
})));
export const helper = (name) => {
  const entry = helperOutput.contracts["Helpers.sol"][name];
  return { abi: entry.abi, bytecode: `0x${entry.evm.bytecode.object}` };
};

export async function chain(chainId) {
  const raw = ganache.provider({
    chain: { chainId, hardfork: "london", vmErrorsOnRPCResponse: true },
    wallet: { accounts: Object.values(keys).map((secretKey) => ({ secretKey, balance: parseEther("1000") })) },
    logging: { quiet: true },
  });
  // Ganache puts revert data in error.data.result; ethers expects error.data.
  const eip1193 = {
    request: async (args) => {
      try {
        return await raw.request(args);
      } catch (error) {
        if (error?.data && typeof error.data === "object" && typeof error.data.result === "string") {
          throw Object.assign(new Error(error.message), { code: 3, data: error.data.result });
        }
        throw error;
      }
    },
  };
  const provider = new BrowserProvider(eip1193, chainId, { cacheTimeout: -1 });
  const signers = Object.fromEntries(Object.entries(keys).map(([name, key]) => [name, new Wallet(key, provider)]));
  return { provider, signers, chainId };
}

export async function deploy(signer, artifact, ...args) {
  const contract = await new ContractFactory(artifact.abi, artifact.bytecode, signer).deploy(...args);
  await contract.waitForDeployment();
  return contract;
}

export async function now(provider) {
  return (await provider.getBlock("latest")).timestamp;
}

export async function quorum(domain, types, value, count = 2) {
  const signatures = [];
  for (const wallet of attestorWallets.slice(0, count)) signatures.push(await wallet.signTypedData(domain, types, value));
  return signatures;
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** Compiles the live V2 market contracts with the same settings, for parity tests. */
export function compileV2() {
  const files = [
    "contracts/v2/ArithmosSourceMarketVault.sol",
    "contracts/v2/ArithmosMarketGatewayV2.sol",
    "contracts/v2/ArithmosMarketTokenFactoryV2.sol",
    "contracts/ArithmosUserVaultFactory.sol",
    "contracts/ArithmosBackingVault.sol",
    "contracts/ArithmosActionVerifier.sol",
    "contracts/ArithmosFeeBurnReserve.sol",
  ];
  const sources = Object.fromEntries(files.map((file) => [file, { content: readFileSync(path.join(root, file), "utf8") }]));
  const output = JSON.parse(solc.compile(JSON.stringify({
    language: "Solidity",
    sources,
    settings: { ...SETTINGS, outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } },
  }), {
    import: (file) => ({ contents: readFileSync(path.join(root, file), "utf8") }),
  }));
  const errors = (output.errors || []).filter((entry) => entry.severity === "error");
  if (errors.length) throw new Error(errors.map((entry) => entry.formattedMessage).join("\n"));
  const contracts = {};
  for (const entries of Object.values(output.contracts)) {
    for (const [name, value] of Object.entries(entries)) {
      if (value.evm.bytecode.object) contracts[name] = { contract: name, abi: value.abi, bytecode: `0x${value.evm.bytecode.object}` };
    }
  }
  return contracts;
}

export const v2Artifacts = compileV2();

const errorInterface = new Interface([...new Map([...Object.values(artifacts), ...Object.values(v2Artifacts)]
  .flatMap((artifact) => artifact.abi.filter((entry) => entry.type === "error"))
  .map((entry) => [`${entry.name}(${entry.inputs.map((input) => input.type).join(",")})`, entry])).values()]);

export function revertName(error) {
  const data = typeof error?.data === "string" ? error.data : error?.info?.error?.data;
  if (typeof data !== "string" || data.length < 10) return null;
  try {
    return errorInterface.parseError(data)?.name || data.slice(0, 10);
  } catch {
    return data.slice(0, 10);
  }
}

export async function increaseTime(provider, seconds) {
  await provider.send("evm_increaseTime", [seconds]);
  await provider.send("evm_mine", []);
}

export async function expectRevert(promise, errorName) {
  let caught = null;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, `expected a revert${errorName ? ` with ${errorName}` : ""}`);
  if (errorName) assert.equal(revertName(caught), errorName);
}

export const REGISTER_TYPES = {
  RegisterMarket: [
    { name: "token", type: "address" }, { name: "creator", type: "address" }, { name: "nameHash", type: "bytes32" },
    { name: "symbolHash", type: "bytes32" }, { name: "ponsVersion", type: "uint8" }, { name: "listingHash", type: "bytes32" },
    { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" },
  ],
};
export const QUOTE_TYPES = { RelayQuote: [{ name: "fee", type: "uint256" }, { name: "deadline", type: "uint256" }] };
export const RELEASE_TYPES = {
  ReturnRelease: [
    { name: "requestId", type: "bytes32" }, { name: "marketId", type: "bytes32" }, { name: "token", type: "address" },
    { name: "owner", type: "address" }, { name: "recipient", type: "address" }, { name: "grossAmount", type: "uint256" },
    { name: "feeAmount", type: "uint256" }, { name: "returnKind", type: "uint8" }, { name: "arithmosTxHash", type: "bytes32" },
    { name: "logIndex", type: "uint256" }, { name: "arithmosBlockHash", type: "bytes32" }, { name: "deadline", type: "uint256" },
    { name: "nonce", type: "uint256" },
  ],
};

export const CREATE_VAULT_TYPES = {
  CreateVault: [
    { name: "owner", type: "address" }, { name: "relayer", type: "address" },
    { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" },
  ],
};
export const REGISTER_KEY_TYPES = {
  RegisterMLDSAKey: [
    { name: "account", type: "address" }, { name: "publicKeyHash", type: "bytes32" },
    { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" },
  ],
};
export const ACTION_TYPES = {
  ActionAuthorization: [
    { name: "account", type: "address" }, { name: "actionHash", type: "bytes32" }, { name: "publicKeyHash", type: "bytes32" },
    { name: "proofHash", type: "bytes32" }, { name: "validUntil", type: "uint64" },
  ],
};
export const DEPOSIT_FIELDS = [
  { name: "depositId", type: "bytes32" }, { name: "marketId", type: "bytes32" }, { name: "sourceToken", type: "address" },
  { name: "depositor", type: "address" }, { name: "destinationVault", type: "address" }, { name: "amount", type: "uint256" },
  { name: "purpose", type: "uint8" }, { name: "sourceChainId", type: "uint256" }, { name: "destinationChainId", type: "uint256" },
  { name: "sourceVault", type: "address" }, { name: "sourceTxHash", type: "bytes32" }, { name: "logIndex", type: "uint256" },
  { name: "sourceBlockHash", type: "bytes32" }, { name: "deadline", type: "uint256" }, { name: "nonce", type: "uint256" },
];
export const FINALIZE_TYPES = {
  FinalizeReturn: [
    { name: "requestId", type: "bytes32" }, { name: "marketId", type: "bytes32" }, { name: "token", type: "address" },
    { name: "owner", type: "address" }, { name: "sourceRecipient", type: "address" }, { name: "grossAmount", type: "uint256" },
    { name: "feeAmount", type: "uint256" }, { name: "netAmount", type: "uint256" }, { name: "returnKind", type: "uint8" },
    { name: "sourceChainId", type: "uint256" }, { name: "sourceVault", type: "address" }, { name: "sourceTxHash", type: "bytes32" },
    { name: "logIndex", type: "uint256" }, { name: "sourceBlockHash", type: "bytes32" }, { name: "deadline", type: "uint256" },
    { name: "nonce", type: "uint256" },
  ],
};

