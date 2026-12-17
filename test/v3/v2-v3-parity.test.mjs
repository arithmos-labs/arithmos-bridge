// Parity tests: the same user scenarios run against the live V2 contracts and
// the ownerless V3 contracts, and every balance, share and fee must match.
// V3 removed only privileged paths (owner, emergency sweep, pause, rotation),
// so any difference in user-facing results is a regression.
import assert from "node:assert/strict";
import test from "node:test";
import { Contract, Wallet, keccak256, toUtf8Bytes } from "ethers";
import {
  ACTION_TYPES, ARITHMOS, CREATE_VAULT_TYPES, DEPOSIT_FIELDS, FINALIZE_TYPES, QUOTE_TYPES, REGISTER_KEY_TYPES,
  REGISTER_TYPES, RELEASE_TYPES, ROBINHOOD, artifacts, attestors, chain, coder, deploy, expectRevert, helper,
  increaseTime, now, quorum, v2Artifacts,
} from "./helpers.mjs";

const DAY = 86_400;
const opsAddress = new Wallet(`0x${"0e".repeat(32)}`).address;
const id = (label) => keccak256(toUtf8Bytes(label));

const DEPOSIT_RECORD_FIELDS = [
  { name: "depositId", type: "bytes32" }, { name: "marketId", type: "bytes32" }, { name: "depositor", type: "address" },
  { name: "destinationVault", type: "address" }, { name: "amount", type: "uint256" }, { name: "purpose", type: "uint8" },
  { name: "arithmosTxHash", type: "bytes32" }, { name: "logIndex", type: "uint256" }, { name: "arithmosBlockHash", type: "bytes32" },
  { name: "deadline", type: "uint256" }, { name: "nonce", type: "uint256" },
];
const CONFIRM_TYPES = { ConfirmDeposit: DEPOSIT_RECORD_FIELDS };
const REFUND_TYPES = { RefundDeposit: DEPOSIT_RECORD_FIELDS };
const RECORD_CANCEL_TYPES = {
  RecordReturnCancellation: [
    { name: "requestId", type: "bytes32" }, { name: "marketId", type: "bytes32" }, { name: "owner", type: "address" },
    { name: "recipient", type: "address" }, { name: "grossAmount", type: "uint256" }, { name: "feeAmount", type: "uint256" },
    { name: "returnKind", type: "uint8" }, { name: "arithmosTxHash", type: "bytes32" }, { name: "logIndex", type: "uint256" },
    { name: "arithmosBlockHash", type: "bytes32" }, { name: "deadline", type: "uint256" }, { name: "nonce", type: "uint256" },
  ],
};
const TRANSFER_FIELDS = DEPOSIT_FIELDS;
const CANCEL_DEPOSIT_TYPES = { CancelDeposit: TRANSFER_FIELDS };
const CANCEL_RETURN_TYPES = { CancelReturn: FINALIZE_TYPES.FinalizeReturn };
const FEE_CLAIM_TYPES = {
  FeeClaimPaid: [
    { name: "claimId", type: "bytes32" }, { name: "marketId", type: "bytes32" }, { name: "token", type: "address" },
    { name: "claimant", type: "address" }, { name: "amount", type: "uint256" }, { name: "sourceChainId", type: "uint256" },
    { name: "sourceVault", type: "address" }, { name: "sourceTxHash", type: "bytes32" }, { name: "logIndex", type: "uint256" },
    { name: "sourceBlockHash", type: "bytes32" }, { name: "deadline", type: "uint256" }, { name: "nonce", type: "uint256" },
  ],
};

const versions = {
  V2: {
    sourceDomainVersion: "2",
    gatewayDomainVersion: "2",
    factoryDomainVersion: "1",
    verifierDomainVersion: "1",
    deploySource: (signers) => deploy(signers.deployer, v2Artifacts.ArithmosSourceMarketVault, ROBINHOOD, "Ether", "ETH",
      attestors, 2, signers.foundation.address, opsAddress, signers.relayer.address),
    async deployArithmos(signers, sourceVault) {
      const d = signers.deployer;
      const verifier = await deploy(d, v2Artifacts.ArithmosActionVerifier, d.address, signers.service.address);
      const factory = await deploy(d, v2Artifacts.ArithmosUserVaultFactory, d.address, opsAddress);
      const tokenFactory = await deploy(d, v2Artifacts.ArithmosMarketTokenFactoryV2, await factory.getAddress(), d.address, signers.relayer.address);
      const reserve = await deploy(d, v2Artifacts.ArithmosFeeBurnReserve, await tokenFactory.getAddress(), d.address);
      const gateway = await deploy(d, v2Artifacts.ArithmosMarketGatewayV2, [ROBINHOOD], [sourceVault], await tokenFactory.getAddress(),
        await factory.getAddress(), d.address, attestors, 2);
      const backing = await deploy(d, v2Artifacts.ArithmosBackingVault, await tokenFactory.getAddress(), await factory.getAddress(),
        await gateway.getAddress(), await reserve.getAddress());
      await (await factory.setActionVerifier(await verifier.getAddress())).wait();
      await (await factory.setMarketTokenFactory(await tokenFactory.getAddress())).wait();
      for (const vault of [gateway, backing, reserve]) await (await factory.setSystemVault(await vault.getAddress())).wait();
      await (await tokenFactory.setBridgeIssuer(await gateway.getAddress())).wait();
      await (await reserve.setGateway(await gateway.getAddress())).wait();
      await (await gateway.setSystemModules(await backing.getAddress(), await reserve.getAddress())).wait();
      return { verifier, factory, tokenFactory, reserve, gateway, backing, ledgerAbi: v2Artifacts.ArithmosUserVault.abi, tokenAbi: v2Artifacts.ArithmosMarketTokenV2.abi };
    },
  },
  V3: {
    sourceDomainVersion: "3",
    gatewayDomainVersion: "3",
    factoryDomainVersion: "3",
    verifierDomainVersion: "3",
    deploySource: (signers) => deploy(signers.deployer, artifacts.ArithmosSourceMarketVaultV3, ARITHMOS, attestors, 2,
      signers.foundation.address, signers.relayer.address),
    async deployArithmos(signers, sourceVault) {
      const d = signers.deployer;
      const verifier = await deploy(d, artifacts.ArithmosActionVerifierV3, ARITHMOS, signers.service.address);
      const factory = await deploy(d, artifacts.ArithmosUserVaultFactoryV3, ARITHMOS);
      const tokenFactory = await deploy(d, artifacts.ArithmosMarketTokenFactoryV3, ARITHMOS, await factory.getAddress(), signers.relayer.address);
      const reserve = await deploy(d, artifacts.ArithmosFeeBurnReserveV3, ARITHMOS, await tokenFactory.getAddress());
      const gateway = await deploy(d, artifacts.ArithmosMarketGatewayV3, ARITHMOS, [ROBINHOOD], [sourceVault], await tokenFactory.getAddress(),
        await factory.getAddress(), attestors, 2);
      const backing = await deploy(d, artifacts.ArithmosBackingVaultV3, ARITHMOS, await tokenFactory.getAddress(), await factory.getAddress(),
        await gateway.getAddress(), await reserve.getAddress());
      await (await factory.initialize(await verifier.getAddress(), await tokenFactory.getAddress(),
        [await gateway.getAddress(), await backing.getAddress(), await reserve.getAddress()])).wait();
      await (await tokenFactory.setBridgeIssuer(await gateway.getAddress())).wait();
      await (await reserve.setGateway(await gateway.getAddress())).wait();
      await (await gateway.setSystemModules(await backing.getAddress(), await reserve.getAddress())).wait();
      return { verifier, factory, tokenFactory, reserve, gateway, backing, ledgerAbi: artifacts.ArithmosUserVaultV3.abi, tokenAbi: artifacts.ArithmosMarketTokenV3.abi };
    },
  },
};

function eventArgs(contract, receipt, name) {
  for (const log of receipt.logs) {
    try {
      const parsed = contract.interface.parseLog(log);
      if (parsed?.name === name) return parsed.args;
    } catch {
      // Logs from other contracts.
    }
  }
  throw new Error(`event ${name} not found`);
}

async function sourceScenario(version) {
  const { provider, signers } = await chain(ROBINHOOD);
  const { alice, bob, foundation, relayer, stranger } = signers;
  const vault = await version.deploySource(signers);
  const vaultAddress = await vault.getAddress();
  const token = await deploy(signers.deployer, helper("TestToken"));
  const tokenAddress = await token.getAddress();
  const domain = { name: "Arithmos Source Market Vault", version: version.sourceDomainVersion, chainId: ROBINHOOD, verifyingContract: vaultAddress };
  const proofRef = { arithmosTxHash: id("arithmos-tx"), logIndex: 0n, arithmosBlockHash: id("arithmos-block") };

  const registerDeadline = (await now(provider)) + 600;
  const register = {
    token: tokenAddress, creator: alice.address, nameHash: id("Test Dollar"), symbolHash: id("TUSD"), ponsVersion: 1,
    listingHash: id("listing"), nonce: await vault.attestationNonce(), deadline: registerDeadline,
  };
  await (await vault.connect(alice).registerMarket(tokenAddress, 1, register.listingHash, registerDeadline,
    await quorum(domain, REGISTER_TYPES, register))).wait();
  const marketId = await vault.marketIdForSource(tokenAddress);

  for (const user of [alice, bob]) {
    await (await token.mint(user.address, 10_000_000n)).wait();
    await (await token.connect(user).approve(vaultAddress, 10_000_000n)).wait();
  }
  async function deposit(user, amount, purpose) {
    const deadline = (await now(provider)) + 600;
    const signature = await relayer.signTypedData(domain, QUOTE_TYPES, { fee: 0n, deadline });
    const receipt = await (await vault.connect(user).deposit(tokenAddress, user.address, amount, purpose, 0n, deadline, signature)).wait();
    return eventArgs(vault, receipt, "MarketDeposit").depositId;
  }
  async function attestRecord(types, depositId, call) {
    const record = await vault.deposits(depositId);
    const deadline = (await now(provider)) + 600;
    const value = {
      depositId, marketId, depositor: record.depositor, destinationVault: record.destinationVault, amount: record.amount,
      purpose: record.purpose, ...proofRef, deadline, nonce: await vault.attestationNonce(),
    };
    const signatures = await quorum(domain, types, value);
    await (await call(depositId, proofRef.arithmosTxHash, 0, proofRef.arithmosBlockHash, deadline, signatures)).wait();
  }
  const confirm = (depositId) => attestRecord(CONFIRM_TYPES, depositId, (...args) => vault.connect(stranger).confirmDeposit(...args));

  // Shield, Add backing, then another Shield that pays the backer.
  await confirm(await deposit(alice, 1_000_000n, 1));
  await confirm(await deposit(bob, 2_000_000n, 2));
  await confirm(await deposit(alice, 500_000n, 1));

  const claimable = {
    creator: await vault.creatorFeesClaimable(marketId, alice.address),
    foundation: await vault.foundationFeesClaimable(marketId),
    backer: await vault.claimableBackerFees(marketId, bob.address),
    shares: await vault.backingShares(marketId, bob.address),
  };
  await (await vault.connect(alice).claimCreatorFees(marketId, claimable.creator)).wait();
  await (await vault.connect(foundation).claimFoundationFees(marketId, claimable.foundation)).wait();
  await (await vault.connect(bob).claimBackerFees(marketId, claimable.backer)).wait();
  await expectRevert(vault.connect(stranger).claimFoundationFees(marketId, 1n), "InvalidDeposit");

  // A deposit that was never credited on Arithmos is refunded after 7 days.
  const stuck = await deposit(alice, 300_000n, 1);
  await expectRevert(attestRecord(REFUND_TYPES, stuck, (...args) => vault.connect(stranger).refundDeposit(...args)), "DepositNotRefundable");
  await increaseTime(provider, 7 * DAY + 1);
  const aliceBeforeRefund = await token.balanceOf(alice.address);
  await attestRecord(REFUND_TYPES, stuck, (...args) => vault.connect(stranger).refundDeposit(...args));
  const refunded = (await token.balanceOf(alice.address)) - aliceBeforeRefund;

  // A cancelled Arithmos return can never be released afterwards.
  async function returnValue(requestId, owner, recipient, gross, kind) {
    return { requestId, marketId, owner, recipient, grossAmount: gross, feeAmount: gross / 100n, returnKind: kind, ...proofRef,
      deadline: (await now(provider)) + 600, nonce: await vault.attestationNonce() };
  }
  const cancelValue = await returnValue(id("cancelled-return"), alice.address, alice.address, 100_000n, 1);
  const cancelArgs = [cancelValue.requestId, marketId, alice.address, alice.address, 100_000n, 1_000n, 1,
    proofRef.arithmosTxHash, 0, proofRef.arithmosBlockHash, cancelValue.deadline];
  await (await vault.connect(stranger).recordReturnCancellation(...cancelArgs, await quorum(domain, RECORD_CANCEL_TYPES, cancelValue))).wait();
  const releaseAfterCancel = { ...cancelValue, token: tokenAddress, nonce: await vault.attestationNonce() };
  await expectRevert(vault.connect(stranger).releaseReturn(...cancelArgs, await quorum(domain, RELEASE_TYPES, releaseAfterCancel)), "DuplicateProof");

  // Backing exit releases part of Bob's position.
  const exitValue = { ...(await returnValue(id("backing-exit"), bob.address, bob.address, 1_000_000n, 2)), token: tokenAddress };
  const bobBeforeExit = await token.balanceOf(bob.address);
  await (await vault.connect(stranger).releaseReturn(exitValue.requestId, marketId, bob.address, bob.address, 1_000_000n, 10_000n, 2,
    proofRef.arithmosTxHash, 0, proofRef.arithmosBlockHash, exitValue.deadline, await quorum(domain, RELEASE_TYPES, exitValue))).wait();

  return {
    claimable,
    refunded,
    backingExitPaid: (await token.balanceOf(bob.address)) - bobBeforeExit,
    sharesAfterExit: await vault.backingShares(marketId, bob.address),
    vaultBalance: await token.balanceOf(vaultAddress),
    lockedBalance: (await vault.markets(marketId)).lockedBalance,
    alice: await token.balanceOf(alice.address),
    bob: await token.balanceOf(bob.address),
    foundation: await token.balanceOf(foundation.address),
    creatorAfterAccrual: await vault.creatorFeesClaimable(marketId, alice.address),
    foundationAfterAccrual: await vault.foundationFeesClaimable(marketId),
  };
}

async function arithmosScenario(version) {
  const { provider, signers } = await chain(ARITHMOS);
  const { alice, bob, relayer, service, stranger } = signers;
  const sourceVault = new Wallet(`0x${"88".repeat(32)}`).address;
  const sourceToken = new Wallet(`0x${"99".repeat(32)}`).address;
  const c = await version.deployArithmos(signers, sourceVault);
  const addresses = {
    factory: await c.factory.getAddress(), verifier: await c.verifier.getAddress(), gateway: await c.gateway.getAddress(),
    backing: await c.backing.getAddress(), reserve: await c.reserve.getAddress(),
  };
  const gatewayDomain = { name: "Arithmos Market Gateway", version: version.gatewayDomainVersion, chainId: ARITHMOS, verifyingContract: addresses.gateway };
  const factoryDomain = { name: "Arithmos User Vault Factory", version: version.factoryDomainVersion, chainId: ARITHMOS, verifyingContract: addresses.factory };
  const verifierDomain = { name: "Arithmos Action Verifier", version: version.verifierDomainVersion, chainId: ARITHMOS, verifyingContract: addresses.verifier };

  await (await c.tokenFactory.connect(relayer).createMarket(ROBINHOOD, sourceToken, "Test Dollar", "TUSD", 6)).wait();
  const marketId = await c.tokenFactory.marketIdForSource(ROBINHOOD, sourceToken);
  const token = new Contract(await c.tokenFactory.marketTokenById(marketId), c.tokenAbi, provider);

  const ledgers = {};
  const keyHashes = {};
  for (const user of [alice, bob]) {
    const deadline = (await now(provider)) + 600;
    const signature = await user.signTypedData(factoryDomain, CREATE_VAULT_TYPES, { owner: user.address, relayer: relayer.address, nonce: 0n, deadline });
    await (await c.factory.connect(relayer).createVault(user.address, relayer.address, deadline, signature)).wait();
    ledgers[user.address] = new Contract(await c.factory.vaultOf(user.address), c.ledgerAbi, relayer);
    keyHashes[user.address] = id(`${user.address}-mldsa-key`);
    const keyDeadline = (await now(provider)) + 200;
    const keySig = await user.signTypedData(verifierDomain, REGISTER_KEY_TYPES,
      { account: user.address, publicKeyHash: keyHashes[user.address], nonce: 0n, deadline: keyDeadline });
    await (await c.verifier.connect(relayer).registerPublicKey(user.address, keyHashes[user.address], keyDeadline, keySig)).wait();
  }
  const aliceLedger = ledgers[alice.address];
  const bobLedger = ledgers[bob.address];
  const aliceLedgerAddress = await aliceLedger.getAddress();

  async function authorize(user, actionHash) {
    const validUntil = (await now(provider)) + 100;
    const proofHash = id(`proof-${actionHash}`);
    const permit = { account: user.address, actionHash, publicKeyHash: keyHashes[user.address], proofHash, validUntil };
    return coder.encode(["bytes32", "bytes32", "uint64", "bytes", "bytes"], [keyHashes[user.address], proofHash, validUntil,
      await user.signTypedData(verifierDomain, ACTION_TYPES, permit), await service.signTypedData(verifierDomain, ACTION_TYPES, permit)]);
  }
  async function depositProof(label, user, amount, purpose) {
    return {
      depositId: id(label), marketId, sourceToken, depositor: user.address, destinationVault: await ledgers[user.address].getAddress(),
      amount, purpose, sourceChainId: ROBINHOOD, destinationChainId: ARITHMOS, sourceVault, sourceTxHash: id(`${label}-tx`),
      logIndex: 0n, sourceBlockHash: id(`${label}-block`), deadline: (await now(provider)) + 600,
    };
  }
  async function signedProof(types, proof) {
    return quorum(gatewayDomain, types, { ...proof, nonce: await c.gateway.attestationNonce() });
  }

  // Shield credit, then a Ledger-to-Ledger transfer.
  const shield = await depositProof("shield", alice, 1_000_000n, 1);
  await (await c.gateway.connect(stranger).completeDeposit(shield, await signedProof({ CompleteDeposit: DEPOSIT_FIELDS }, shield))).wait();
  const transferDeadline = (await now(provider)) + 600;
  const bobLedgerAddress = await bobLedger.getAddress();
  const transferHash = await aliceLedger.transferActionHash(await token.getAddress(), bobLedgerAddress, 100_000n, await aliceLedger.actionNonce(), transferDeadline);
  await (await aliceLedger.transferMarketToken(await token.getAddress(), bobLedgerAddress, 100_000n, transferDeadline, await authorize(alice, transferHash))).wait();

  // Add backing, then a backing exit after the 7-day lock that is cancelled and restored.
  const backingProof = await depositProof("backing", alice, 2_000_000n, 2);
  await (await c.gateway.connect(stranger).completeDeposit(backingProof, await signedProof({ CompleteDeposit: DEPOSIT_FIELDS }, backingProof))).wait();
  const positionAfterBacking = (await c.backing.positions(backingProof.depositId)).amount;
  const exitDeadline = (await now(provider)) + 30 * DAY;
  await expectRevert(c.backing.connect(relayer).requestExit(backingProof.depositId, 500_000n, alice.address, exitDeadline, "0x"), "InvalidPosition");
  await increaseTime(provider, 7 * DAY + 1);
  const exitHash = await c.backing.exitActionHash(backingProof.depositId, 500_000n, alice.address, await c.backing.actionNonces(alice.address), exitDeadline);
  const exitReceipt = await (await c.backing.connect(relayer).requestExit(backingProof.depositId, 500_000n, alice.address, exitDeadline,
    await authorize(alice, exitHash))).wait();
  const exitRequestId = eventArgs(c.gateway, exitReceipt, "ReturnRequested").requestId;
  const positionDuringExit = (await c.backing.positions(backingProof.depositId)).amount;
  await increaseTime(provider, 7 * DAY + 1);
  const pending = await c.gateway.pendingReturns(exitRequestId);
  const cancelReturn = {
    requestId: exitRequestId, marketId, token: await token.getAddress(), owner: alice.address, sourceRecipient: alice.address,
    grossAmount: pending.grossAmount, feeAmount: pending.feeAmount, netAmount: pending.netAmount, returnKind: 2, sourceChainId: ROBINHOOD,
    sourceVault, sourceTxHash: id("cancel-marker-tx"), logIndex: 0n, sourceBlockHash: id("cancel-marker-block"),
    deadline: (await now(provider)) + 600,
  };
  await (await c.gateway.connect(stranger).cancelReturn(exitRequestId, cancelReturn.sourceTxHash, 0, cancelReturn.sourceBlockHash,
    cancelReturn.deadline, await signedProof(CANCEL_RETURN_TYPES, cancelReturn))).wait();
  const positionAfterCancel = (await c.backing.positions(backingProof.depositId)).amount;

  // Unshield to the source chain, finalized by the quorum.
  const unshieldDeadline = (await now(provider)) + 600;
  const unshieldHash = await aliceLedger.unshieldActionHash(await token.getAddress(), alice.address, 200_000n, await aliceLedger.actionNonce(), unshieldDeadline);
  const unshieldReceipt = await (await aliceLedger.requestUnshield(await token.getAddress(), 200_000n, alice.address, unshieldDeadline,
    await authorize(alice, unshieldHash))).wait();
  const unshieldId = eventArgs(c.gateway, unshieldReceipt, "ReturnRequested").requestId;
  const finalize = {
    requestId: unshieldId, marketId, token: await token.getAddress(), owner: alice.address, sourceRecipient: alice.address,
    grossAmount: 200_000n, feeAmount: 2_000n, netAmount: 198_000n, returnKind: 1, sourceChainId: ROBINHOOD, sourceVault,
    sourceTxHash: id("release-tx"), logIndex: 0n, sourceBlockHash: id("release-block"), deadline: (await now(provider)) + 600,
  };
  await (await c.gateway.connect(stranger).finalizeReturn(unshieldId, finalize.sourceTxHash, 0, finalize.sourceBlockHash,
    finalize.deadline, await signedProof(FINALIZE_TYPES, finalize))).wait();

  // A source fee claim burns its mirror from the fee reserve.
  const feeClaim = {
    claimId: id("fee-claim"), marketId, token: await token.getAddress(), claimant: alice.address, amount: 3_000n,
    sourceChainId: ROBINHOOD, sourceVault, sourceTxHash: id("fee-tx"), logIndex: 0n, sourceBlockHash: id("fee-block"),
    deadline: (await now(provider)) + 600,
  };
  const feeArgs = [feeClaim.claimId, marketId, alice.address, 3_000n, feeClaim.sourceTxHash, 0, feeClaim.sourceBlockHash, feeClaim.deadline];
  const feeSigs = await signedProof(FEE_CLAIM_TYPES, feeClaim);
  await (await c.gateway.connect(stranger).burnFeeClaim(...feeArgs, feeSigs)).wait();
  await expectRevert(c.gateway.connect(stranger).burnFeeClaim(...feeArgs, feeSigs), "DuplicateProof");

  // A cancelled source deposit can never be credited later.
  const late = await depositProof("late", bob, 50_000n, 1);
  await (await c.gateway.connect(stranger).cancelDeposit(late, await signedProof(CANCEL_DEPOSIT_TYPES, late))).wait();
  await expectRevert(c.gateway.connect(stranger).completeDeposit(late, await signedProof({ CompleteDeposit: DEPOSIT_FIELDS }, late)), "InvalidDeposit");

  return {
    aliceLedger: await token.balanceOf(aliceLedgerAddress),
    bobLedger: await token.balanceOf(bobLedgerAddress),
    backing: await token.balanceOf(addresses.backing),
    gateway: await token.balanceOf(addresses.gateway),
    reserve: await token.balanceOf(addresses.reserve),
    totalSupply: await token.totalSupply(),
    positionAfterBacking,
    positionDuringExit,
    positionAfterCancel,
    unshieldStatus: (await c.gateway.pendingReturns(unshieldId)).status,
    exitStatus: (await c.gateway.pendingReturns(exitRequestId)).status,
  };
}

test("source vault parity: fees, backing, claims, refunds, cancellations and backing exits match V2", async () => {
  const v2 = await sourceScenario(versions.V2);
  const v3 = await sourceScenario(versions.V3);
  assert.deepEqual(v3, v2);
  // Shield 1,000,000 and 500,000 plus backing 2,000,000 pay 35,000 in fees.
  assert.equal(v2.claimable.creator + v2.claimable.foundation + v2.claimable.backer, 35_000n);
  assert.equal(v2.claimable.shares, 1_980_000n);
  assert.equal(v2.refunded, 300_000n);
  assert.equal(v2.backingExitPaid, 990_000n);
});

test("Arithmos parity: Shield, Ledger transfer, backing exit and its cancellation, Unshield, fee burn and deposit cancellation match V2", async () => {
  const v2 = await arithmosScenario(versions.V2);
  const v3 = await arithmosScenario(versions.V3);
  assert.deepEqual(v3, v2);
  assert.equal(v2.positionAfterBacking, 1_980_000n);
  assert.equal(v2.positionDuringExit, 1_480_000n);
  assert.equal(v2.positionAfterCancel, 1_980_000n);
  assert.equal(v2.unshieldStatus, 2n);
  assert.equal(v2.exitStatus, 3n);
});
