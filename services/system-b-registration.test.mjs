import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import ganache from "ganache";
import { BrowserProvider, ContractFactory, Wallet, id, parseEther } from "ethers";
import solc from "solc";
import test from "node:test";
import { NATIVE_TOKEN } from "./system-b-chains.mjs";
import { hashOpenListing, verifySystemBRegistrationRequest, OPEN_LISTING_VERSION, NATIVE_LISTING_VERSION } from "./system-b-registration-attestation.mjs";

const tokenSource = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;
contract T { string public name; string public symbol; uint8 public decimals;
  constructor(string memory n, string memory s, uint8 d) { name = n; symbol = s; decimals = d; } }`;

const compiled = (async () => {
  const vault = await readFile(fileURLToPath(new URL("../contracts/v2/ArithmosSourceMarketVault.sol", import.meta.url)), "utf8");
  const out = JSON.parse(solc.compile(JSON.stringify({
    language: "Solidity",
    sources: { "V.sol": { content: vault }, "T.sol": { content: tokenSource } },
    settings: { optimizer: { enabled: true, runs: 500 }, viaIR: true, evmVersion: "london", outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } },
  })));
  return out.contracts;
})();

const w = (b) => new Wallet(`0x${b.repeat(64)}`);
const attestors = [w("1"), w("2"), w("3")].sort((a, b) => a.address.toLowerCase().localeCompare(b.address.toLowerCase()));
const creator = w("4");

async function setup(t) {
  const gp = ganache.provider({ chain: { chainId: 1, hardfork: "london" }, logging: { quiet: true },
    wallet: { accounts: [...attestors, creator, w("5"), w("6"), w("7")].map((x) => ({ secretKey: x.privateKey, balance: `0x${parseEther("100").toString(16)}` })) } });
  t.after(() => gp.disconnect());
  const provider = new BrowserProvider(gp, undefined, { cacheTimeout: -1 });
  const signer = await provider.getSigner(creator.address);
  const c = await compiled;
  const deploy = async (a, args) => { const x = await new ContractFactory(a.abi, `0x${a.evm.bytecode.object}`, signer).deploy(...args); await x.waitForDeployment(); return x; };
  const vault = await deploy(c["V.sol"].ArithmosSourceMarketVault, [1, "Ether", "ETH", attestors.map((x) => x.address), 2, w("5").address, w("6").address, w("7").address]);
  return { provider, signer, vault, deployToken: (n, s, d) => deploy(c["T.sol"].T, [n, s, d]) };
}

const deadlineSoon = () => Math.floor(Date.now() / 1000) + 120;

test("open listing: any ERC-20 on an open chain is attested and registers on the vault", async (t) => {
  const { provider, signer, vault, deployToken } = await setup(t);
  const token = await deployToken("Pepe", "PEPE", 18);
  const listingHash = hashOpenListing({ chainId: 1, token: await token.getAddress(), name: "Pepe", symbol: "PEPE", decimals: 18 });
  const proof = await verifySystemBRegistrationRequest({
    sourceChainId: 1, sourceProvider: provider, sourceVaultAddress: await vault.getAddress(),
    token: await token.getAddress(), creator: creator.address, listingHash, deadline: deadlineSoon(),
  });
  assert.equal(proof.value.ponsVersion, OPEN_LISTING_VERSION);
  const signatures = await Promise.all(attestors.slice(0, 2).map((x) => x.signTypedData(proof.domain, proof.types, proof.value)));
  await (await vault.connect(signer).registerMarket(await token.getAddress(), proof.value.ponsVersion, listingHash, proof.value.deadline, signatures)).wait();
  assert.notEqual(await vault.marketIdByToken(await token.getAddress()), `0x${"0".repeat(64)}`);
  // A second attestation for the same token is refused.
  await assert.rejects(verifySystemBRegistrationRequest({
    sourceChainId: 1, sourceProvider: provider, sourceVaultAddress: await vault.getAddress(),
    token: await token.getAddress(), creator: creator.address, listingHash, deadline: deadlineSoon(),
  }), /already registered/);
});

test("native coin registers with the chain's native name and symbol", async (t) => {
  const { provider, signer, vault } = await setup(t);
  const listingHash = hashOpenListing({ chainId: 1, token: NATIVE_TOKEN, name: "Ether", symbol: "ETH", decimals: 18 });
  const proof = await verifySystemBRegistrationRequest({
    sourceChainId: 1, sourceProvider: provider, sourceVaultAddress: await vault.getAddress(),
    token: NATIVE_TOKEN, creator: creator.address, listingHash, deadline: deadlineSoon(),
  });
  assert.equal(proof.value.ponsVersion, NATIVE_LISTING_VERSION);
  const signatures = await Promise.all(attestors.slice(0, 2).map((x) => x.signTypedData(proof.domain, proof.types, proof.value)));
  await (await vault.connect(signer).registerMarket(NATIVE_TOKEN, proof.value.ponsVersion, listingHash, proof.value.deadline, signatures)).wait();
});

test("wrong listing hash, wrong chain, too many decimals, and no code are refused", async (t) => {
  const { provider, vault, deployToken } = await setup(t);
  const base = { sourceChainId: 1, sourceProvider: provider, sourceVaultAddress: await vault.getAddress(), creator: creator.address, deadline: deadlineSoon() };
  const token = await deployToken("Mog Coin", "MOG", 18);
  await assert.rejects(verifySystemBRegistrationRequest({ ...base, token: await token.getAddress(), listingHash: id("forged") }), /listing hash/);
  await assert.rejects(verifySystemBRegistrationRequest({ ...base, sourceChainId: 8453, token: await token.getAddress(), listingHash: id("x") }), /wrong chain/);
  const huge = await deployToken("Huge", "HUGE", 40);
  await assert.rejects(verifySystemBRegistrationRequest({ ...base, token: await huge.getAddress(),
    listingHash: hashOpenListing({ chainId: 1, token: await huge.getAddress(), name: "Huge", symbol: "HUGE", decimals: 40 }) }), /decimals/);
  await assert.rejects(verifySystemBRegistrationRequest({ ...base, token: "0x00000000000000000000000000000000000000aa", listingHash: id("x") }), /no contract code/);
  await assert.rejects(verifySystemBRegistrationRequest({ ...base, sourceChainId: 81457, token: await token.getAddress(), listingHash: id("x") }), /not supported/);
});
