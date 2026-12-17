// End-to-end System B lifecycle on the ownerless V3 contracts, across two
// simulated chains (Ethereum 1 and Arithmos 7777002), using the real attestor
// verifier with ARITHMOS_MARKETS_CONTRACT_VERSION=3:
// register → Shield → credit → confirm → Unshield → release → finalize →
// creator fee claim → mirror burn. Each attestation is produced by the
// verifier from on-chain logs, signed by two attestors, and submitted.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import ganache from "ganache";
import { AbiCoder, BrowserProvider, Contract, ContractFactory, Wallet, id, keccak256, parseEther, toUtf8Bytes } from "ethers";
import solc from "solc";
import test from "node:test";

process.env.ARITHMOS_MARKETS_CONTRACT_VERSION = "3";
const {
  verifyMarketDepositForCredit,
  verifyMarketDepositConfirmation,
  verifyMarketReturnForSourceRelease,
  verifyMarketReturnFinalization,
  verifyMarketFeeClaim,
} = await import("./system-b-proof-verifier.mjs");

const SOURCE = 1;
const ARITHMOS = 7_777_002;

const testSource = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;
contract StandardToken {
    string public name; string public symbol; uint8 public immutable decimals;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    constructor(string memory n, string memory s, uint8 d) { name = n; symbol = s; decimals = d; }
    function mint(address to, uint256 a) external { balanceOf[to] += a; }
    function approve(address sp, uint256 a) external returns (bool) { allowance[msg.sender][sp] = a; return true; }
    function transfer(address to, uint256 a) external returns (bool) { require(balanceOf[msg.sender] >= a); balanceOf[msg.sender] -= a; balanceOf[to] += a; return true; }
    function transferFrom(address f, address to, uint256 a) external returns (bool) {
        require(allowance[f][msg.sender] >= a && balanceOf[f] >= a); allowance[f][msg.sender] -= a; balanceOf[f] -= a; balanceOf[to] += a; return true;
    }
}
contract TestActionAuthorizer {
    function verifyAction(address account, bytes32 actionHash, bytes calldata authorization) external pure returns (bool) {
        (address a, bytes32 h) = abi.decode(authorization, (address, bytes32));
        return a == account && h == actionHash;
    }
}`;

const compiled = (async () => {
  const names = [
    "v3/ArithmosSourceMarketVaultV3.sol",
    "v3/ArithmosMarketTokenFactoryV3.sol",
    "v3/ArithmosMarketGatewayV3.sol",
    "v3/ArithmosUserVaultFactoryV3.sol",
    "v3/ArithmosFeeBurnReserveV3.sol",
    "v3/ArithmosBackingVaultV3.sol",
  ];
  const sources = Object.fromEntries(await Promise.all(names.map(async (name) => [
    name, { content: await readFile(fileURLToPath(new URL(`../contracts/${name}`, import.meta.url)), "utf8") },
  ])));
  sources["Test.sol"] = { content: testSource };
  const out = JSON.parse(solc.compile(JSON.stringify({
    language: "Solidity",
    sources,
    settings: { optimizer: { enabled: true, runs: 500 }, viaIR: true, evmVersion: "london", outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } },
  })));
  const errors = (out.errors ?? []).filter((e) => e.severity === "error");
  if (errors.length) throw new Error(errors.map((e) => e.formattedMessage).join("\n"));
  return out.contracts;
})();

const w = (b) => new Wallet(`0x${b.repeat(64)}`);
const attestors = [w("1"), w("2"), w("3")].sort((a, b) => a.address.toLowerCase().localeCompare(b.address.toLowerCase()));
const creator = w("4");
const user = w("5");
const foundation = w("6");
const relayer = w("8");
const admin = w("9");

function chain(t, chainId) {
  const gp = ganache.provider({
    chain: { chainId, hardfork: "london" },
    logging: { quiet: true },
    wallet: { accounts: [...attestors, creator, user, foundation, relayer, admin].map((x) => ({ secretKey: x.privateKey, balance: `0x${parseEther("1000").toString(16)}` })) },
  });
  t.after(() => gp.disconnect());
  return new BrowserProvider(gp, undefined, { cacheTimeout: -1 });
}
async function deploy(artifact, signer, args = []) {
  const c = await new ContractFactory(artifact.abi, `0x${artifact.evm.bytecode.object}`, signer).deploy(...args);
  await c.waitForDeployment();
  return c;
}
const sign = (attestation) => Promise.all(attestors.slice(0, 2).map((x) => x.signTypedData(attestation.domain, attestation.types, attestation.value)));
const logIndexOf = (receipt, iface, name) => receipt.logs.find((log) => { try { return iface.parseLog(log)?.name === name; } catch { return false; } }).index;
const parsed = (receipt, iface, name) => iface.parseLog(receipt.logs.find((log) => { try { return iface.parseLog(log)?.name === name; } catch { return false; } }));

test("V3: a full Shield → Unshield → fee-claim lifecycle verifies and settles across chains", async (t) => {
  const artifacts = await compiled;
  const src = chain(t, SOURCE);
  const dst = chain(t, ARITHMOS);
  const creatorSrc = await src.getSigner(creator.address);
  const userSrc = await src.getSigner(user.address);
  const relayerSrc = await src.getSigner(relayer.address);
  const adminDst = await dst.getSigner(admin.address);
  const relayerDst = await dst.getSigner(relayer.address);

  // Source chain: vault + a 6-decimal stablecoin market.
  const vault = await deploy(artifacts["v3/ArithmosSourceMarketVaultV3.sol"].ArithmosSourceMarketVaultV3, creatorSrc, [
    ARITHMOS, attestors.map((x) => x.address), 2, foundation.address, relayer.address,
  ]);
  const usdc = await deploy(artifacts["Test.sol"].StandardToken, creatorSrc, ["USD Coin", "USDC", 6]);
  const vaultDomain = { name: "Arithmos Source Market Vault", version: "3", chainId: SOURCE, verifyingContract: await vault.getAddress() };
  const deadline = BigInt((await src.getBlock("latest")).timestamp + 3600);
  const registerValue = {
    token: await usdc.getAddress(), creator: creator.address, nameHash: keccak256(toUtf8Bytes("USD Coin")), symbolHash: keccak256(toUtf8Bytes("USDC")),
    ponsVersion: 4, listingHash: id("open-listing"), nonce: await vault.attestationNonce(), deadline,
  };
  const registerTypes = { RegisterMarket: [
    { name: "token", type: "address" }, { name: "creator", type: "address" }, { name: "nameHash", type: "bytes32" }, { name: "symbolHash", type: "bytes32" },
    { name: "ponsVersion", type: "uint8" }, { name: "listingHash", type: "bytes32" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" } ] };
  await (await vault.connect(creatorSrc).registerMarket(await usdc.getAddress(), 4, registerValue.listingHash, deadline,
    await sign({ domain: vaultDomain, types: registerTypes, value: registerValue }))).wait();

  // Arithmos hub with Ethereum as its source chain, wired once and then ownerless.
  const userFactory = await deploy(artifacts["v3/ArithmosUserVaultFactoryV3.sol"].ArithmosUserVaultFactoryV3, adminDst, [ARITHMOS]);
  const marketFactory = await deploy(artifacts["v3/ArithmosMarketTokenFactoryV3.sol"].ArithmosMarketTokenFactoryV3, adminDst, [ARITHMOS, await userFactory.getAddress(), relayer.address]);
  const authorizer = await deploy(artifacts["Test.sol"].TestActionAuthorizer, adminDst);
  const gateway = await deploy(artifacts["v3/ArithmosMarketGatewayV3.sol"].ArithmosMarketGatewayV3, adminDst, [
    ARITHMOS, [SOURCE], [await vault.getAddress()], await marketFactory.getAddress(), await userFactory.getAddress(), attestors.map((x) => x.address), 2,
  ]);
  const fees = await deploy(artifacts["v3/ArithmosFeeBurnReserveV3.sol"].ArithmosFeeBurnReserveV3, adminDst, [ARITHMOS, await marketFactory.getAddress()]);
  await (await fees.setGateway(await gateway.getAddress())).wait();
  const backing = await deploy(artifacts["v3/ArithmosBackingVaultV3.sol"].ArithmosBackingVaultV3, adminDst, [
    ARITHMOS, await marketFactory.getAddress(), await userFactory.getAddress(), await gateway.getAddress(), await fees.getAddress(),
  ]);
  await (await userFactory.initialize(await authorizer.getAddress(), await marketFactory.getAddress(),
    [await gateway.getAddress(), await backing.getAddress(), await fees.getAddress()])).wait();
  await (await gateway.setSystemModules(await backing.getAddress(), await fees.getAddress())).wait();
  await (await marketFactory.setBridgeIssuer(await gateway.getAddress())).wait();
  await (await marketFactory.connect(relayerDst).createMarket(SOURCE, await usdc.getAddress(), "USD Coin", "USDC", 6)).wait();
  const marketId = await vault.marketIdByToken(await usdc.getAddress());
  const marketToken = new Contract(await marketFactory.marketTokenById(marketId), artifacts["v3/ArithmosMarketTokenFactoryV3.sol"].ArithmosMarketTokenV3.abi, dst);

  const ledgerDeadline = BigInt((await dst.getBlock("latest")).timestamp + 3600);
  const ledgerSig = await user.signTypedData(
    { name: "Arithmos User Vault Factory", version: "3", chainId: ARITHMOS, verifyingContract: await userFactory.getAddress() },
    { CreateVault: [{ name: "owner", type: "address" }, { name: "relayer", type: "address" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] },
    { owner: user.address, relayer: relayer.address, nonce: await userFactory.nonces(user.address), deadline: ledgerDeadline },
  );
  await (await userFactory.connect(relayerDst).createVault(user.address, relayer.address, ledgerDeadline, ledgerSig)).wait();
  const ledgerAddress = await userFactory.vaultOf(user.address);

  const common = {
    sourceChainId: SOURCE,
    sourceProvider: src,
    destinationProvider: dst,
    sourceVaultAddress: await vault.getAddress(),
    marketTokenFactoryAddress: await marketFactory.getAddress(),
    userVaultFactoryAddress: await userFactory.getAddress(),
    gatewayAddress: await gateway.getAddress(),
    requiredConfirmations: 1,
  };

  // 1. Shield 10 USDC on Ethereum, credited to the Ledger on Arithmos.
  await (await usdc.mint(user.address, 10_000_000n)).wait();
  await (await usdc.connect(userSrc).approve(await vault.getAddress(), 10_000_000n)).wait();
  const quoteDeadline = BigInt((await src.getBlock("latest")).timestamp + 600);
  const fee = parseEther("0.0003");
  const quoteSig = await relayer.signTypedData(vaultDomain, { RelayQuote: [{ name: "fee", type: "uint256" }, { name: "deadline", type: "uint256" }] }, { fee, deadline: quoteDeadline });
  const depositReceipt = await (await vault.connect(userSrc).deposit(await usdc.getAddress(), ledgerAddress, 10_000_000n, 1, fee, quoteDeadline, quoteSig, { value: fee })).wait();
  const credit = await verifyMarketDepositForCredit({ ...common, transactionHash: depositReceipt.hash, logIndex: logIndexOf(depositReceipt, vault.interface, "MarketDeposit") });
  assert.equal(credit.value.sourceChainId, BigInt(SOURCE));
  const { nonce: _n, ...proof } = credit.value;
  const creditReceipt = await (await gateway.connect(relayerDst).completeDeposit(proof, await sign(credit))).wait();
  assert.equal(await marketToken.balanceOf(ledgerAddress), 9_900_000n);

  // 2. The credit is confirmed back on the source vault (fees accrue there).
  const confirm = await verifyMarketDepositConfirmation({ ...common, transactionHash: creditReceipt.hash, logIndex: logIndexOf(creditReceipt, gateway.interface, "SourceDepositCompleted") });
  await (await vault.connect(relayerSrc).confirmDeposit(confirm.value.depositId, confirm.value.arithmosTxHash ?? confirm.value.destinationTxHash,
    confirm.value.logIndex, confirm.value.arithmosBlockHash ?? confirm.value.destinationBlockHash, confirm.value.deadline, await sign(confirm))).wait();
  assert.equal((await vault.deposits(confirm.value.depositId)).completed, true);

  // 3. Unshield 5 USDC from the Ledger back to the user's Ethereum wallet.
  const ledger = new Contract(ledgerAddress, artifacts["v3/ArithmosUserVaultFactoryV3.sol"].ArithmosUserVaultV3.abi, relayerDst);
  const gross = 5_000_000n;
  const unshieldDeadline = BigInt((await dst.getBlock("latest")).timestamp + 3600);
  const actionHash = await ledger.unshieldActionHash(await marketToken.getAddress(), user.address, gross, await ledger.actionNonce(), unshieldDeadline);
  const authorization = AbiCoder.defaultAbiCoder().encode(["address", "bytes32"], [user.address, actionHash]);
  const unshieldReceipt = await (await ledger.requestUnshield(await marketToken.getAddress(), gross, user.address, unshieldDeadline, authorization)).wait();
  const releaseProof = await verifyMarketReturnForSourceRelease({ ...common, transactionHash: unshieldReceipt.hash, logIndex: logIndexOf(unshieldReceipt, gateway.interface, "ReturnRequested") });
  const v = releaseProof.value;
  const releaseReceipt = await (await vault.connect(relayerSrc).releaseReturn(v.requestId, v.marketId, v.owner, v.recipient, v.grossAmount, v.feeAmount,
    v.returnKind, v.arithmosTxHash, v.logIndex, v.arithmosBlockHash, v.deadline, await sign(releaseProof))).wait();
  assert.equal(await usdc.balanceOf(user.address), 4_950_000n);

  // 4. The source release finalizes the Arithmos request (burns the escrow).
  const finalize = await verifyMarketReturnFinalization({ ...common, transactionHash: releaseReceipt.hash, logIndex: logIndexOf(releaseReceipt, vault.interface, "ReturnReleased") });
  assert.equal(finalize.value.sourceChainId, BigInt(SOURCE));
  await (await gateway.finalizeReturn(finalize.value.requestId, finalize.value.sourceTxHash, finalize.value.logIndex, finalize.value.sourceBlockHash,
    finalize.value.deadline, await sign(finalize))).wait();
  assert.equal((await gateway.pendingReturns(v.requestId)).status, 2n);

  // 5. The creator claims fees on Ethereum; the Arithmos fee mirror is burned.
  const claimable = await vault.creatorFeesClaimable(marketId, creator.address);
  assert.ok(claimable > 0n);
  const claimReceipt = await (await vault.connect(creatorSrc).claimCreatorFees(marketId, claimable)).wait();
  const feeProof = await verifyMarketFeeClaim({ ...common, transactionHash: claimReceipt.hash, logIndex: logIndexOf(claimReceipt, vault.interface, "FeeClaimed") });
  assert.equal(feeProof.value.sourceChainId, BigInt(SOURCE));
  const supplyBefore = await marketToken.totalSupply();
  await (await gateway.burnFeeClaim(feeProof.value.claimId, feeProof.value.marketId, feeProof.value.claimant, feeProof.value.amount,
    feeProof.value.sourceTxHash, feeProof.value.logIndex, feeProof.value.sourceBlockHash, feeProof.value.deadline, await sign(feeProof))).wait();
  assert.equal(await marketToken.totalSupply(), supplyBefore - claimable);
  void parsed;
});
