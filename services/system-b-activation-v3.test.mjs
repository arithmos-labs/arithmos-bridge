// V3 chain activation: the activator creates the ownerless source vault through
// CreateX with a salt only it can use, so every chain gets the vault at one
// address, and attestors accept exactly that address.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import ganache from "ganache";
import { BrowserProvider, Contract, ContractFactory, Wallet, parseEther } from "ethers";
import solc from "solc";
import test from "node:test";
import {
  CREATEX_ADDRESS, VAULT_V3_ABI, predictVaultV3Address, vaultV3DeployData,
} from "./system-b-vault-artifact.mjs";
import { verifyChainActivation } from "./system-b-chain-activation.mjs";

const w = (b) => new Wallet(`0x${b.repeat(64)}`);
const attestors = [w("1"), w("2"), w("3")].sort((a, b) => a.address.toLowerCase().localeCompare(b.address.toLowerCase()));
const activator = w("7");
const admin = w("8");
const stranger = w("9");
const roles = {
  destinationChainId: 7_777_002,
  attestors: attestors.map((x) => x.address),
  threshold: 2,
  foundation: w("4").address,
  relayer: w("6").address,
  activator: activator.address,
  vaultSalt: `${activator.address.toLowerCase()}00${"88".repeat(11)}`,
};
const settings = { optimizer: { enabled: true, runs: 500 }, viaIR: true, evmVersion: "london", outputSelection: { "*": { "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object"] } } };

// Stand-in with CreateX's deployCreate2 salt rules for a sender-guarded salt
// without cross-chain redeploy protection: first 20 bytes = msg.sender, 21st
// byte = 0x00, guarded salt = keccak256(bytes32(msg.sender) ++ salt).
const MOCK_CREATEX = `
pragma solidity ^0.8.30;
contract MockCreateX {
  function deployCreate2(bytes32 salt, bytes memory initCode) external payable returns (address newContract) {
    require(address(bytes20(salt)) == msg.sender && salt[20] == 0x00, "InvalidSalt");
    bytes32 guarded = keccak256(abi.encodePacked(bytes32(uint256(uint160(msg.sender))), salt));
    assembly { newContract := create2(callvalue(), add(initCode, 0x20), mload(initCode), guarded) }
    require(newContract != address(0) && newContract.code.length != 0, "FailedContractCreation");
  }
}`;

const compiled = (async () => {
  const names = ["v3/ArithmosMarketTokenFactoryV3.sol", "v3/ArithmosMarketGatewayV3.sol", "v3/ArithmosUserVaultFactoryV3.sol"];
  const sources = Object.fromEntries(await Promise.all(names.map(async (n) => [n, { content: await readFile(fileURLToPath(new URL(`../contracts/${n}`, import.meta.url)), "utf8") }])));
  sources["MockCreateX.sol"] = { content: MOCK_CREATEX };
  return JSON.parse(solc.compile(JSON.stringify({ language: "Solidity", sources, settings }))).contracts;
})();

async function chain(t, chainId) {
  const gp = ganache.provider({ chain: { chainId, hardfork: "london" }, logging: { quiet: true },
    wallet: { accounts: [activator, admin, stranger].map((x) => ({ secretKey: x.privateKey, balance: `0x${parseEther("100").toString(16)}` })) } });
  t.after(() => gp.disconnect());
  const provider = new BrowserProvider(gp, chainId, { cacheTimeout: -1 });
  const c = await compiled;
  await provider.send("evm_setAccountCode", [CREATEX_ADDRESS, `0x${c["MockCreateX.sol"].MockCreateX.evm.deployedBytecode.object}`]);
  return provider;
}

async function hub(t) {
  const provider = await chain(t, 7_777_002);
  const signer = await provider.getSigner(admin.address);
  const c = await compiled;
  const deploy = async (a, args) => { const x = await new ContractFactory(a.abi, `0x${a.evm.bytecode.object}`, signer).deploy(...args); await x.waitForDeployment(); return x; };
  const userFactory = await deploy(c["v3/ArithmosUserVaultFactoryV3.sol"].ArithmosUserVaultFactoryV3, [7_777_002]);
  const marketFactory = await deploy(c["v3/ArithmosMarketTokenFactoryV3.sol"].ArithmosMarketTokenFactoryV3, [7_777_002, await userFactory.getAddress(), roles.relayer]);
  const gateway = await deploy(c["v3/ArithmosMarketGatewayV3.sol"].ArithmosMarketGatewayV3, [
    7_777_002, [], [], await marketFactory.getAddress(), await userFactory.getAddress(), roles.attestors, 2,
  ]);
  return { provider, gateway };
}

async function deployVault(provider, from, deployRoles = roles) {
  const signer = await provider.getSigner(from.address);
  const tx = await signer.sendTransaction({ to: CREATEX_ADDRESS, data: vaultV3DeployData(deployRoles) });
  await tx.wait();
  return tx.hash;
}

const activation = (src, dst, gateway, vaultAddress, hash, extra = {}) => verifyChainActivation({
  sourceChainId: 8453, sourceProvider: src, destinationProvider: dst, gatewayAddress: gateway,
  vaultAddress, deployTransactionHash: hash, roles, requiredConfirmations: 1, version: 3, ...extra,
});

test("V3: the activator's CreateX deployment lands at the predicted address and activates the chain", async (t) => {
  const src = await chain(t, 8453);
  const { provider: dst, gateway } = await hub(t);
  const predicted = predictVaultV3Address(roles);
  const hash = await deployVault(src, activator);
  const vault = new Contract(predicted, VAULT_V3_ABI, src);
  assert.equal(await vault.SOURCE_CHAIN_ID(), 8453n);
  assert.equal(await vault.DESTINATION_CHAIN_ID(), 7_777_002n);
  assert.equal(await vault.relayer(), roles.relayer);

  const proof = await activation(src, dst, await gateway.getAddress(), predicted, hash);
  assert.equal(proof.domain.version, "3");
  const signatures = await Promise.all(attestors.slice(0, 2).map((x) => x.signTypedData(proof.domain, proof.types, proof.value)));
  await (await gateway.addSourceChain(8453, predicted, signatures)).wait();
  assert.equal(await gateway.sourceVaultByChain(8453), predicted);
  await assert.rejects(activation(src, dst, await gateway.getAddress(), predicted, hash), /already active/);
});

test("V3: the vault gets the same address on every chain", async (t) => {
  const predicted = predictVaultV3Address(roles);
  for (const chainId of [8453, 10, 42161]) {
    const provider = await chain(t, chainId);
    await deployVault(provider, activator);
    const vault = new Contract(predicted, VAULT_V3_ABI, provider);
    assert.equal(await vault.SOURCE_CHAIN_ID(), BigInt(chainId));
  }
});

test("V3: only the activator can use the salt, and a vault with other roles is refused", async (t) => {
  const src = await chain(t, 8453);
  const { provider: dst, gateway } = await hub(t);
  await assert.rejects(deployVault(src, stranger));
  const tampered = { ...roles, relayer: stranger.address };
  const hash = await deployVault(src, activator, tampered);
  await assert.rejects(activation(src, dst, await gateway.getAddress(), predictVaultV3Address(tampered), hash), /canonical V3 address/);
  // The canonical address before its vault exists, and not yet finalized.
  await assert.rejects(activation(src, dst, await gateway.getAddress(), predictVaultV3Address(roles), hash), /enough confirmations/);
  await deployVault(src, activator);
  await assert.rejects(activation(src, dst, await gateway.getAddress(), predictVaultV3Address(roles), hash, { requiredConfirmations: 50 }), /enough confirmations/);
});

test("V3: a salt that is not guarded by the activator is refused before anything is sent", () => {
  assert.throws(() => predictVaultV3Address({ ...roles, vaultSalt: `${stranger.address.toLowerCase()}00${"88".repeat(11)}` }), /start with the activator/);
  assert.throws(() => predictVaultV3Address({ ...roles, vaultSalt: `${activator.address.toLowerCase()}01${"88".repeat(11)}` }), /21st byte/);
});

test("V3: the committed roles and creation code give the mainnet vault address 0x8888…8888", async () => {
  const { loadSystemBRoles } = await import("./system-b-attestor-service.mjs");
  const mainnet = await loadSystemBRoles(fileURLToPath(new URL("./system-b-roles-v3.json", import.meta.url)));
  // Any change to the vault code or its roles moves this address; re-mine the salt if it does.
  assert.equal(predictVaultV3Address(mainnet), "0x8888da0d17469eD2e4498Cc4415224E669Bc8888");
});
