import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ganache from "ganache";
import {
  AbiCoder,
  BrowserProvider,
  Contract,
  ContractFactory,
  Wallet,
  keccak256,
  toBeHex,
  toUtf8Bytes,
} from "ethers";
import test from "node:test";
import {
  BRIDGE_RESERVE_ADDRESS,
  BRIDGE_CAP_WEI,
  ECOSYSTEM_ALLOCATION_WEI,
  TEAM_ALLOCATION_WEI,
  TEAM_VESTING_ADDRESS,
  buildTeamVestingAccount,
  buildBridgeReserveAccount,
  compileBridgeContracts,
  compileBridgeReserve,
  mergeBridgeReserveIntoGenesis,
  mergeProductionAllocationsIntoGenesis,
} from "./bridge-reserve-genesis.mjs";
import {
  signVerifiedAttestation,
  verifyDepositForRefund,
  verifyDepositForRelease,
  verifyReturnCancellation,
  verifyReturnForSourceRelease,
} from "./bridge-proof-verifier.mjs";
import { createBridgeRelayer } from "./bridge-relayer-service.mjs";

const chainId = 7_777_002;
const reserveAmount = BRIDGE_CAP_WEI;
const testCap = 10_000n * 10n ** 18n;
const eip712Domain = {
  name: "Arithmos Bridge Reserve",
  version: "1",
  chainId,
};
const registerAssetTypes = {
  RegisterAsset: [
    { name: "entryId", type: "bytes32" },
    { name: "sourceChainId", type: "uint256" },
    { name: "sourceVault", type: "address" },
    { name: "sourceToken", type: "address" },
    { name: "sourceDecimals", type: "uint8" },
    { name: "cap", type: "uint256" },
    { name: "isTestAsset", type: "bool" },
    { name: "nonce", type: "uint256" },
  ],
};
const releaseTypes = {
  Release: [
    { name: "entryId", type: "bytes32" },
    { name: "sourceDepositId", type: "bytes32" },
    { name: "sourceTxHash", type: "bytes32" },
    { name: "logIndex", type: "uint256" },
    { name: "sourceBlockHash", type: "bytes32" },
    { name: "sourceSender", type: "address" },
    { name: "recipient", type: "address" },
    { name: "amount", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
};
const cancelReturnTypes = {
  CancelReturn: [
    { name: "returnId", type: "bytes32" },
    { name: "entryId", type: "bytes32" },
    { name: "sender", type: "address" },
    { name: "sourceRecipient", type: "address" },
    { name: "amount", type: "uint256" },
    { name: "arithmosTxHash", type: "bytes32" },
    { name: "logIndex", type: "uint256" },
    { name: "arithmosBlockHash", type: "bytes32" },
    { name: "deadline", type: "uint256" },
  ],
};
const sourceRegisterAssetTypes = {
  RegisterAsset: [
    { name: "entryId", type: "bytes32" },
    { name: "assetId", type: "bytes32" },
    { name: "sourceChainId", type: "uint256" },
    { name: "vault", type: "address" },
    { name: "token", type: "address" },
    { name: "sourceDecimals", type: "uint8" },
    { name: "cap", type: "uint256" },
    { name: "isTestAsset", type: "bool" },
    { name: "nonce", type: "uint256" },
  ],
};
const returnReleaseTypes = {
  ReturnRelease: [
    { name: "entryId", type: "bytes32" },
    { name: "returnId", type: "bytes32" },
    { name: "recipient", type: "address" },
    { name: "amount", type: "uint256" },
    { name: "arithmosTxHash", type: "bytes32" },
    { name: "logIndex", type: "uint256" },
    { name: "arithmosBlockHash", type: "bytes32" },
    { name: "deadline", type: "uint256" },
  ],
};
const refundDepositTypes = {
  RefundDeposit: [
    { name: "depositId", type: "bytes32" },
    { name: "entryId", type: "bytes32" },
    { name: "depositor", type: "address" },
    { name: "destinationRecipient", type: "address" },
    { name: "amount", type: "uint256" },
    { name: "sourceTxHash", type: "bytes32" },
    { name: "logIndex", type: "uint256" },
    { name: "sourceBlockHash", type: "bytes32" },
    { name: "deadline", type: "uint256" },
  ],
};

function sortedWallets(wallets) {
  return [...wallets].sort((left, right) =>
    BigInt(left.address.toLowerCase()) < BigInt(right.address.toLowerCase()) ? -1 : 1,
  );
}

async function signatures(wallets, types, value, verifyingContract, domainName = eip712Domain.name, domainChainId = chainId) {
  const domain = { name: domainName, version: "1", chainId: domainChainId, verifyingContract };
  return Promise.all(
    sortedWallets(wallets).map((wallet) => wallet.signTypedData(domain, types, value)),
  );
}

function makeEntryId(sourceChainId, sourceVault, sourceToken) {
  return keccak256(
    AbiCoder.defaultAbiCoder().encode(
      ["uint256", "address", "address"],
      [sourceChainId, sourceVault, sourceToken],
    ),
  );
}

test("reserve enforces quorum, per-CA caps, replay protection, and return accounting", async (t) => {
  const compiled = await compileBridgeReserve();
  const deployer = new Wallet(`0x${"11".repeat(32)}`);
  const attestors = sortedWallets([
    new Wallet(`0x${"21".repeat(32)}`),
    new Wallet(`0x${"22".repeat(32)}`),
    new Wallet(`0x${"23".repeat(32)}`),
  ]);
  const recipient = new Wallet(`0x${"31".repeat(32)}`);
  const sourceSender = new Wallet(`0x${"32".repeat(32)}`);
  const sourceVault = new Wallet(`0x${"41".repeat(32)}`);
  const testToken = new Wallet(`0x${"51".repeat(32)}`);
  const officialToken = new Wallet(`0x${"52".repeat(32)}`);
  const signerAddresses = attestors.map((wallet) => wallet.address);
  const genesisAccount = await buildBridgeReserveAccount({ attestors: signerAddresses, threshold: 2 });

  const ganacheProvider = ganache.provider({
    chain: { chainId, hardfork: "london" },
    logging: { quiet: true },
    wallet: {
      accounts: [deployer, ...attestors, recipient].map((wallet) => ({
        secretKey: wallet.privateKey,
        balance: "0x" + (reserveAmount * 2n).toString(16),
      })),
    },
  });
  t.after(() => ganacheProvider.disconnect());

  const provider = new BrowserProvider(ganacheProvider, undefined, { cacheTimeout: -1 });
  const deployerSigner = await provider.getSigner(deployer.address);
  const reserveAddress = genesisAccount.address;
  await provider.send("evm_setAccountCode", [reserveAddress, genesisAccount.account.code]);
  for (const [slot, value] of Object.entries(genesisAccount.account.storage)) {
    await provider.send("evm_setAccountStorageAt", [reserveAddress, slot, value]);
  }
  await provider.send("evm_setAccountBalance", [reserveAddress, genesisAccount.account.balance]);
  const reserve = new Contract(reserveAddress, compiled.abi, deployerSigner);
  assert.equal(reserveAddress, BRIDGE_RESERVE_ADDRESS);
  assert.equal(await reserve.initialized(), true);
  assert.equal(await reserve.threshold(), 2n);
  assert.equal(await reserve.attestorCount(), 3n);
  assert.equal(await reserve.isAttestor(attestors[0].address), true);
  assert.equal(await reserve.expectedAttestorConfigHash(), genesisAccount.config.configHash);

  const testEntryId = makeEntryId(chainId + 1, sourceVault.address, testToken.address);
  const testRegistration = {
    entryId: testEntryId,
    sourceChainId: chainId + 1,
    sourceVault: sourceVault.address,
    sourceToken: testToken.address,
    sourceDecimals: 18,
    cap: testCap,
    isTestAsset: true,
    nonce: 0,
  };
  const testRegistrationSignatures = await signatures(
    attestors.slice(0, 2),
    registerAssetTypes,
    testRegistration,
    reserveAddress,
  );
  await (
    await reserve.registerAsset(
      testEntryId,
      testRegistration.sourceChainId,
      testRegistration.sourceVault,
      testRegistration.sourceToken,
      testRegistration.sourceDecimals,
      testRegistration.cap,
      testRegistration.isTestAsset,
      testRegistrationSignatures,
    )
  ).wait();

  const officialEntryId = makeEntryId(chainId + 1, sourceVault.address, officialToken.address);
  const officialRegistration = {
    entryId: officialEntryId,
    sourceChainId: chainId + 1,
    sourceVault: sourceVault.address,
    sourceToken: officialToken.address,
    sourceDecimals: 18,
    cap: reserveAmount - testCap,
    isTestAsset: false,
    nonce: 1,
  };
  const officialRegistrationSignatures = await signatures(
    attestors.slice(0, 2),
    registerAssetTypes,
    officialRegistration,
    reserveAddress,
  );
  await (
    await reserve.registerAsset(
      officialEntryId,
      officialRegistration.sourceChainId,
      officialRegistration.sourceVault,
      officialRegistration.sourceToken,
      officialRegistration.sourceDecimals,
      officialRegistration.cap,
      officialRegistration.isTestAsset,
      officialRegistrationSignatures,
    )
  ).wait();
  assert.equal(await reserve.registeredCap(), reserveAmount);
  assert.equal(await provider.getBalance(reserveAddress), reserveAmount);
  await assert.rejects(reserve.initialize(signerAddresses, 2));
  assert.equal(await reserve.ARITHM_ASSET_ID(), keccak256(toUtf8Bytes("ARITHM")));

  const testAssetOverCap = {
    entryId: testEntryId,
    sourceDepositId: keccak256(toUtf8Bytes("test-deposit-over-cap")),
    sourceTxHash: keccak256(toUtf8Bytes("test-asset-over-cap")),
    logIndex: 0,
    sourceBlockHash: keccak256(toUtf8Bytes("test-asset-block")),
    sourceSender: sourceSender.address,
    recipient: recipient.address,
    amount: testCap + 1n,
    deadline: BigInt((await provider.getBlock("latest")).timestamp) + 3600n,
  };
  const testAssetOverCapSignatures = await signatures(
    attestors.slice(0, 2),
    releaseTypes,
    testAssetOverCap,
    reserveAddress,
  );
  await assert.rejects(
    reserve.release(
      testEntryId,
      testAssetOverCap.sourceDepositId,
      testAssetOverCap.sourceTxHash,
      testAssetOverCap.logIndex,
      testAssetOverCap.sourceBlockHash,
      testAssetOverCap.sourceSender,
      testAssetOverCap.recipient,
      testAssetOverCap.amount,
      testAssetOverCap.deadline,
      testAssetOverCapSignatures,
    ),
  );

  const firstRelease = {
    entryId: officialEntryId,
    sourceDepositId: keccak256(toUtf8Bytes("official-deposit-id-1")),
    sourceTxHash: keccak256(toUtf8Bytes("official-deposit-1")),
    logIndex: 4,
    sourceBlockHash: keccak256(toUtf8Bytes("source-block-1")),
    sourceSender: sourceSender.address,
    recipient: recipient.address,
    amount: 10_000_000n * 10n ** 18n,
    deadline: BigInt((await provider.getBlock("latest")).timestamp) + 3600n,
  };
  const firstReleaseSignatures = await signatures(
    attestors.slice(0, 2),
    releaseTypes,
    firstRelease,
    reserveAddress,
  );
  const recipientBefore = await provider.getBalance(recipient.address);
  await (
    await reserve.release(
      firstRelease.entryId,
      firstRelease.sourceDepositId,
      firstRelease.sourceTxHash,
      firstRelease.logIndex,
      firstRelease.sourceBlockHash,
      firstRelease.sourceSender,
      firstRelease.recipient,
      firstRelease.amount,
      firstRelease.deadline,
      firstReleaseSignatures,
    )
  ).wait();
  const recipientAfter = await provider.getBalance(recipient.address);
  assert.equal(recipientAfter - recipientBefore, firstRelease.amount);
  assert.equal(await reserve.totalOutstanding(), firstRelease.amount);

  await assert.rejects(
    reserve.release(
      firstRelease.entryId,
      firstRelease.sourceDepositId,
      firstRelease.sourceTxHash,
      firstRelease.logIndex,
      firstRelease.sourceBlockHash,
      firstRelease.sourceSender,
      firstRelease.recipient,
      firstRelease.amount,
      firstRelease.deadline,
      firstReleaseSignatures,
    ),
  );

  const recipientSigner = await provider.getSigner(recipient.address);
  const returned = 4_000_000n * 10n ** 18n;
  const returnReceipt = await (
    await reserve.connect(recipientSigner).lockForReturn(officialEntryId, sourceSender.address, {
      value: returned,
    })
  ).wait();
  const returnEvent = returnReceipt.logs
    .map((log) => {
      try {
        return reserve.interface.parseLog(log);
      } catch {
        return null;
      }
    })
    .find((event) => event?.name === "ReturnLocked");
  const returnId = returnEvent.args.returnId;
  assert.equal(await reserve.totalOutstanding(), firstRelease.amount - returned);
  assert.equal(
    await provider.getBalance(reserveAddress),
    reserveAmount - firstRelease.amount + returned,
  );
  await assert.rejects(
    reserve.cancelReturnLock(
      returnId,
      keccak256(toUtf8Bytes("return-tx")),
      1,
      keccak256(toUtf8Bytes("return-block")),
      BigInt((await provider.getBlock("latest")).timestamp) + 3600n,
      [],
    ),
  );
  await provider.send("evm_increaseTime", [7 * 24 * 60 * 60 + 1]);
  await provider.send("evm_mine", []);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const cancelProof = {
    returnId,
    entryId: officialEntryId,
    sender: recipient.address,
    sourceRecipient: sourceSender.address,
    amount: returned,
    arithmosTxHash: keccak256(toUtf8Bytes("return-tx")),
    logIndex: 1,
    arithmosBlockHash: keccak256(toUtf8Bytes("return-block")),
    deadline: BigInt((await provider.getBlock("latest")).timestamp) + 3600n,
  };
  const cancelSignatures = await signatures(
    attestors.slice(0, 2),
    cancelReturnTypes,
    cancelProof,
    reserveAddress,
  );
  await (
    await reserve.cancelReturnLock(
      cancelProof.returnId,
      cancelProof.arithmosTxHash,
      cancelProof.logIndex,
      cancelProof.arithmosBlockHash,
      cancelProof.deadline,
      cancelSignatures,
    )
  ).wait();
  assert.equal(await reserve.totalOutstanding(), firstRelease.amount);
  assert.equal((await reserve.returnLocks(returnId)).cancelled, true);

  const oneSignatureOnly = {
    entryId: officialEntryId,
    sourceDepositId: keccak256(toUtf8Bytes("official-deposit-id-2")),
    sourceTxHash: keccak256(toUtf8Bytes("official-deposit-2")),
    logIndex: 1,
    sourceBlockHash: keccak256(toUtf8Bytes("source-block-2")),
    sourceSender: sourceSender.address,
    recipient: recipient.address,
    amount: 1_000_000n * 10n ** 18n,
    deadline: BigInt((await provider.getBlock("latest")).timestamp) + 3600n,
  };
  const singleSignature = await signatures(
    attestors.slice(0, 1),
    releaseTypes,
    oneSignatureOnly,
    reserveAddress,
  );
  await assert.rejects(
    reserve.release(
      oneSignatureOnly.entryId,
      oneSignatureOnly.sourceDepositId,
      oneSignatureOnly.sourceTxHash,
      oneSignatureOnly.logIndex,
      oneSignatureOnly.sourceBlockHash,
      oneSignatureOnly.sourceSender,
      oneSignatureOnly.recipient,
      oneSignatureOnly.amount,
      oneSignatureOnly.deadline,
      singleSignature,
    ),
  );

  const mismatchedPayloadSignatures = await signatures(
    attestors.slice(0, 2),
    releaseTypes,
    oneSignatureOnly,
    reserveAddress,
  );
  await assert.rejects(
    reserve.release(
      oneSignatureOnly.entryId,
      oneSignatureOnly.sourceDepositId,
      oneSignatureOnly.sourceTxHash,
      oneSignatureOnly.logIndex,
      oneSignatureOnly.sourceBlockHash,
      oneSignatureOnly.sourceSender,
      oneSignatureOnly.recipient,
      2_000_000n * 10n ** 18n,
      oneSignatureOnly.deadline,
      mismatchedPayloadSignatures,
    ),
  );
});

test("genesis builder merges the locked reserve without changing validators", async () => {
  const candidate = JSON.parse(
    await readFile(new URL("./genesis.candidate.json", import.meta.url), "utf8"),
  );
  const attestors = sortedWallets([
    new Wallet(`0x${"81".repeat(32)}`),
    new Wallet(`0x${"82".repeat(32)}`),
    new Wallet(`0x${"83".repeat(32)}`),
  ]);
  const beforeExtraData = candidate.extraData;
  const merged = await mergeBridgeReserveIntoGenesis(candidate, {
    attestors: attestors.map((wallet) => wallet.address),
    threshold: 2,
  });
  assert.equal(merged.config.chainId, 7_777_002);
  assert.equal(merged.extraData, beforeExtraData);
  assert.deepEqual(Object.keys(merged.alloc), [BRIDGE_RESERVE_ADDRESS]);
  assert.equal(BigInt(merged.alloc[BRIDGE_RESERVE_ADDRESS].balance), reserveAmount);
  assert.deepEqual(candidate.alloc, {});
  await assert.rejects(
    mergeBridgeReserveIntoGenesis(merged, {
      attestors: attestors.map((wallet) => wallet.address),
      threshold: 2,
    }),
  );
});

test("production allocation builder funds the EOA pool and locks team vesting", async (t) => {
  const candidate = JSON.parse(
    await readFile(new URL("./genesis.candidate.json", import.meta.url), "utf8"),
  );
  const attestors = sortedWallets([
    new Wallet(`0x${"91".repeat(32)}`),
    new Wallet(`0x${"92".repeat(32)}`),
    new Wallet(`0x${"93".repeat(32)}`),
  ]);
  const ecosystemAddress = "0x0000000000000000000000000000000000001011";
  const teamBeneficiary = "0x0000000000000000000000000000000000001012";
  const genesisTimestamp = 1_800_000_000n;
  const genesis = await mergeProductionAllocationsIntoGenesis(candidate, {
    attestors: attestors.map((wallet) => wallet.address),
    threshold: 2,
    ecosystemAddress,
    teamBeneficiary,
    genesisTimestamp: genesisTimestamp.toString(),
  });
  assert.equal(genesis.timestamp, toBeHex(genesisTimestamp));
  assert.equal(BigInt(genesis.alloc[ecosystemAddress].balance), ECOSYSTEM_ALLOCATION_WEI);
  assert.equal(BigInt(genesis.alloc[TEAM_VESTING_ADDRESS].balance), TEAM_ALLOCATION_WEI);
  assert.notEqual(genesis.alloc[TEAM_VESTING_ADDRESS].code, "0x");

  const teamVesting = await buildTeamVestingAccount({
    beneficiary: teamBeneficiary,
    startTimestamp: genesisTimestamp,
  });
  const provider = ganache.provider({
    chain: { chainId, hardfork: "london" },
    logging: { quiet: true },
  });
  t.after(() => provider.disconnect());
  const rpc = new BrowserProvider(provider, undefined, { cacheTimeout: -1 });
  await rpc.send("evm_setAccountCode", [TEAM_VESTING_ADDRESS, teamVesting.account.code]);
  for (const [slot, value] of Object.entries(teamVesting.account.storage)) {
    await rpc.send("evm_setAccountStorageAt", [TEAM_VESTING_ADDRESS, slot, value]);
  }
  await rpc.send("evm_setAccountBalance", [TEAM_VESTING_ADDRESS, teamVesting.account.balance]);
  const vesting = new Contract(TEAM_VESTING_ADDRESS, teamVesting.abi, rpc);
  assert.equal((await vesting.beneficiary()).toLowerCase(), teamBeneficiary.toLowerCase());
  assert.equal(await vesting.startTimestamp(), genesisTimestamp);
  assert.equal(await vesting.vestedAmount(genesisTimestamp + 365n * 24n * 60n * 60n - 1n), 0n);
  assert.equal(
    await vesting.vestedAmount(genesisTimestamp + 365n * 24n * 60n * 60n),
    12_500_000n * 10n ** 18n,
  );
  assert.equal(
    await vesting.vestedAmount(genesisTimestamp + 4n * 365n * 24n * 60n * 60n),
    TEAM_ALLOCATION_WEI,
  );
});

test("verified source deposits and return locks settle across two local chains", async (t) => {
  const compiledContracts = await compileBridgeContracts();
  const vaultArtifact = compiledContracts["RobinhoodBridgeVault.sol"].RobinhoodBridgeVault;
  const testTokenArtifact = compiledContracts["TestArithm.sol"].TestArithm;
  const reserveArtifact = compiledContracts["ArithmosBridgeReserve.sol"].ArithmosBridgeReserve;
  const sourceChainId = 4_663;
  const deployer = new Wallet(`0x${"61".repeat(32)}`);
  const attestors = sortedWallets([
    new Wallet(`0x${"21".repeat(32)}`),
    new Wallet(`0x${"22".repeat(32)}`),
    new Wallet(`0x${"23".repeat(32)}`),
  ]);
  const depositor = new Wallet(`0x${"71".repeat(32)}`);
  const destinationRecipient = new Wallet(`0x${"72".repeat(32)}`);
  const relayerWallet = new Wallet(`0x${"73".repeat(32)}`);
  const reserveGenesis = await buildBridgeReserveAccount({
    attestors: attestors.map((wallet) => wallet.address),
    threshold: 2,
  });
  const sourceGanache = ganache.provider({
    chain: { chainId: sourceChainId, hardfork: "london" },
    logging: { quiet: true },
    wallet: {
      accounts: [deployer, ...attestors, depositor, relayerWallet].map((wallet) => ({
        secretKey: wallet.privateKey,
        balance: `0x${(reserveAmount * 2n).toString(16)}`,
      })),
    },
  });
  const destinationGanache = ganache.provider({
    chain: { chainId, hardfork: "london" },
    logging: { quiet: true },
    wallet: {
      accounts: [deployer, ...attestors, destinationRecipient, relayerWallet].map((wallet) => ({
        secretKey: wallet.privateKey,
        balance: `0x${(reserveAmount * 2n).toString(16)}`,
      })),
    },
  });
  t.after(async () => {
    await Promise.all([sourceGanache.disconnect(), destinationGanache.disconnect()]);
  });

  const sourceProvider = new BrowserProvider(sourceGanache, undefined, { cacheTimeout: -1 });
  const destinationProvider = new BrowserProvider(destinationGanache, undefined, { cacheTimeout: -1 });
  const sourceDeployer = await sourceProvider.getSigner(deployer.address);
  const destinationDeployer = await destinationProvider.getSigner(deployer.address);
  const depositorSigner = await sourceProvider.getSigner(depositor.address);
  const recipientSigner = await destinationProvider.getSigner(destinationRecipient.address);
  const configHash = reserveGenesis.config.configHash;

  const vault = await new ContractFactory(
    vaultArtifact.abi,
    vaultArtifact.evm.bytecode.object,
    sourceDeployer,
  ).deploy(configHash);
  await vault.waitForDeployment();
  const vaultAddress = await vault.getAddress();
  await (await vault.initialize(attestors.map((wallet) => wallet.address), 2)).wait();
  const testToken = await new ContractFactory(
    testTokenArtifact.abi,
    testTokenArtifact.evm.bytecode.object,
    sourceDeployer,
  ).deploy();
  await testToken.waitForDeployment();
  const testTokenAddress = await testToken.getAddress();

  const reserveAddress = reserveGenesis.address;
  await destinationProvider.send("evm_setAccountCode", [
    reserveAddress,
    reserveGenesis.account.code,
  ]);
  for (const [slot, value] of Object.entries(reserveGenesis.account.storage)) {
    await destinationProvider.send("evm_setAccountStorageAt", [reserveAddress, slot, value]);
  }
  await destinationProvider.send("evm_setAccountBalance", [
    reserveAddress,
    reserveGenesis.account.balance,
  ]);
  const reserve = new Contract(reserveAddress, reserveArtifact.abi, destinationDeployer);

  const entryId = await vault.assetEntryId(testTokenAddress);
  const assetCap = 10_000n * 10n ** 18n;
  const sourceRegistration = {
    entryId,
    assetId: keccak256(toUtf8Bytes("ARITHM")),
    sourceChainId,
    vault: vaultAddress,
    token: testTokenAddress,
    sourceDecimals: 18,
    cap: assetCap,
    isTestAsset: true,
    nonce: 0,
  };
  const sourceRegistrationSignatures = await signatures(
    attestors.slice(0, 2),
    sourceRegisterAssetTypes,
    sourceRegistration,
    vaultAddress,
    "Robinhood ARITHM Bridge Vault",
    sourceChainId,
  );
  await (
    await vault.registerAsset(
      entryId,
      testTokenAddress,
      assetCap,
      true,
      sourceRegistrationSignatures,
    )
  ).wait();

  const destinationRegistration = {
    entryId,
    sourceChainId,
    sourceVault: vaultAddress,
    sourceToken: testTokenAddress,
    sourceDecimals: 18,
    cap: assetCap,
    isTestAsset: true,
    nonce: 0,
  };
  const destinationRegistrationSignatures = await signatures(
    attestors.slice(0, 2),
    registerAssetTypes,
    destinationRegistration,
    reserveAddress,
  );
  await (
    await reserve.registerAsset(
      entryId,
      sourceChainId,
      vaultAddress,
      testTokenAddress,
      18,
      assetCap,
      true,
      destinationRegistrationSignatures,
    )
  ).wait();

  const cursorDirectory = await mkdtemp(join(tmpdir(), "arithmos-bridge-relayer-"));
  t.after(() => rm(cursorDirectory, { recursive: true, force: true }));
  const attestorServices = attestors.map((_, index) => ({
    url: `http://attestor-${index + 1}.internal`,
    apiToken: `test-attestor-token-${index + 1}`.padEnd(40, "x"),
  }));
  const relayerConfig = {
    sourceChainId: BigInt(sourceChainId),
    destinationChainId: BigInt(chainId),
    sourceVaultAddress: vaultAddress,
    reserveAddress,
    confirmations: 1,
    sourceStartBlock: (await sourceProvider.getBlockNumber()) + 1,
    destinationStartBlock: (await destinationProvider.getBlockNumber()) + 1,
    cursorFile: join(cursorDirectory, "cursors.json"),
    attestors: attestorServices,
  };
  const fetchAttestation = async (service, route, transactionHash, logIndex) => {
    let proof;
    if (route === "/attest/deposit") {
      proof = await verifyDepositForRelease({
          sourceProvider,
          destinationProvider,
          sourceVaultAddress: vaultAddress,
          reserveAddress,
          transactionHash,
          logIndex,
          requiredConfirmations: 1,
        });
    } else if (route === "/attest/return") {
      proof = await verifyReturnForSourceRelease({
          destinationProvider,
          sourceProvider,
          reserveAddress,
          sourceVaultAddress: vaultAddress,
          transactionHash,
          logIndex,
          requiredConfirmations: 1,
        });
    } else if (route === "/attest/deposit-refund") {
      proof = await verifyDepositForRefund({
        sourceProvider,
        destinationProvider,
        sourceVaultAddress: vaultAddress,
        reserveAddress,
        transactionHash,
        logIndex,
        requiredConfirmations: 1,
      });
    } else {
      proof = await verifyReturnCancellation({
        destinationProvider,
        sourceProvider,
        reserveAddress,
        sourceVaultAddress: vaultAddress,
        transactionHash,
        logIndex,
        requiredConfirmations: 1,
      });
    }
    const signerIndex = Number(service.url.match(/attestor-(\d+)/)[1]) - 1;
    return {
      ...proof,
      attestor: attestors[signerIndex].address,
      signature: await signVerifiedAttestation(attestors[signerIndex], proof),
    };
  };
  const relayer = await createBridgeRelayer({
    config: relayerConfig,
    sourceProvider,
    destinationProvider,
    relayerWallet,
    fetchAttestation,
    logger: { info() {}, error() {} },
  });

  const amount = 1_000n * 10n ** 18n;
  await (await testToken.connect(depositorSigner).claim(amount)).wait();
  await (await testToken.connect(depositorSigner).approve(vaultAddress, amount)).wait();
  await (
    await vault.connect(depositorSigner).deposit(entryId, amount, destinationRecipient.address)
  ).wait();
  const recipientBefore = await destinationProvider.getBalance(destinationRecipient.address);
  await relayer.pollOnce();
  assert.equal(
    (await destinationProvider.getBalance(destinationRecipient.address)) - recipientBefore,
    amount,
  );

  const returnAmount = 400n * 10n ** 18n;
  await (
    await reserve.connect(recipientSigner).lockForReturn(entryId, depositor.address, {
      value: returnAmount,
    })
  ).wait();
  // ethers caches block-number reads for a moment; let the cache expire before polling.
  await new Promise((resolve) => setTimeout(resolve, 300));
  await relayer.pollOnce();
  assert.equal(await testToken.balanceOf(depositor.address), returnAmount);
  assert.equal((await vault.assets(entryId)).lockedBalance, amount - returnAmount);
  assert.equal(await reserve.totalOutstanding(), amount - returnAmount);

  const pendingReturnAmount = 100n * 10n ** 18n;
  const pendingReturnReceipt = await (
    await reserve.connect(recipientSigner).lockForReturn(entryId, depositor.address, {
      value: pendingReturnAmount,
    })
  ).wait();
  const pendingReturnLog = pendingReturnReceipt.logs.find(
    (log) =>
      log.address.toLowerCase() === reserveAddress.toLowerCase()
        && log.topics[0] === reserve.interface.getEvent("ReturnLocked").topicHash,
  );
  await destinationProvider.send("evm_increaseTime", [7 * 24 * 60 * 60 + 1]);
  await destinationProvider.send("evm_mine", []);
  await new Promise((resolve) => setTimeout(resolve, 300));
  await relayer.recoverReturnCancellation({
    transactionHash: pendingReturnReceipt.hash,
    logIndex: pendingReturnLog.index,
  });
  const pendingReturnEvent = reserve.interface.parseLog(pendingReturnLog);
  assert.equal((await reserve.returnLocks(pendingReturnEvent.args.returnId)).cancelled, true);
  assert.equal(await reserve.totalOutstanding(), amount - returnAmount);

  const refundAmount = 200n * 10n ** 18n;
  await (await testToken.connect(depositorSigner).approve(vaultAddress, refundAmount)).wait();
  const refundReceipt = await (
    await vault.connect(depositorSigner).deposit(entryId, refundAmount, destinationRecipient.address)
  ).wait();
  const refundLog = refundReceipt.logs.find(
    (log) =>
      log.address.toLowerCase() === vaultAddress.toLowerCase()
        && log.topics[0] === vault.interface.getEvent("Deposited").topicHash,
  );
  await sourceProvider.send("evm_increaseTime", [7 * 24 * 60 * 60 + 1]);
  await sourceProvider.send("evm_mine", []);
  await new Promise((resolve) => setTimeout(resolve, 300));
  await relayer.recoverDepositRefund({
    transactionHash: refundReceipt.hash,
    logIndex: refundLog.index,
  });
  assert.equal(await testToken.balanceOf(depositor.address), returnAmount);
  assert.equal(await vault.totalLockedBalance(), amount - returnAmount);
});

test("Robinhood vault locks testARITHM deposits and releases only attested returns", async (t) => {
  const compiledContracts = await compileBridgeContracts();
  const vaultArtifact =
    compiledContracts["RobinhoodBridgeVault.sol"].RobinhoodBridgeVault;
  const testTokenArtifact = compiledContracts["TestArithm.sol"].TestArithm;
  const sourceChainId = 4_663;
  const deployer = new Wallet(`0x${"61".repeat(32)}`);
  const attestors = sortedWallets([
    new Wallet(`0x${"21".repeat(32)}`),
    new Wallet(`0x${"22".repeat(32)}`),
    new Wallet(`0x${"23".repeat(32)}`),
  ]);
  const depositor = new Wallet(`0x${"71".repeat(32)}`);
  const destinationRecipient = new Wallet(`0x${"72".repeat(32)}`);
  const configHash = keccak256(
    AbiCoder.defaultAbiCoder().encode(
      ["address[]", "uint8"],
      [attestors.map((wallet) => wallet.address), 2],
    ),
  );
  const ganacheProvider = ganache.provider({
    chain: { chainId: sourceChainId, hardfork: "london" },
    logging: { quiet: true },
    wallet: {
      accounts: [deployer, ...attestors, depositor].map((wallet) => ({
        secretKey: wallet.privateKey,
        balance: "0x" + (reserveAmount * 2n).toString(16),
      })),
    },
  });
  t.after(() => ganacheProvider.disconnect());
  const provider = new BrowserProvider(ganacheProvider, undefined, { cacheTimeout: -1 });
  const deployerSigner = await provider.getSigner(deployer.address);
  const depositorSigner = await provider.getSigner(depositor.address);

  const vaultFactory = new ContractFactory(vaultArtifact.abi, vaultArtifact.evm.bytecode.object, deployerSigner);
  const vault = await vaultFactory.deploy(configHash);
  await vault.waitForDeployment();
  const vaultAddress = await vault.getAddress();
  await (await vault.initialize(attestors.map((wallet) => wallet.address), 2)).wait();

  const testTokenFactory = new ContractFactory(
    testTokenArtifact.abi,
    testTokenArtifact.evm.bytecode.object,
    deployerSigner,
  );
  const testToken = await testTokenFactory.deploy();
  await testToken.waitForDeployment();
  const testTokenAddress = await testToken.getAddress();
  assert.equal(await testToken.name(), "test Aritmos");
  assert.equal(await testToken.symbol(), "testARITHM");
  const depositAmount = 1_000n * 10n ** 18n;
  await (await testToken.connect(depositorSigner).claim(testCap)).wait();
  assert.equal(await testToken.totalSupply(), testCap);
  await assert.rejects(testToken.connect(depositorSigner).claim(1));
  await (await testToken.connect(depositorSigner).approve(vaultAddress, depositAmount)).wait();

  const entryId = await vault.assetEntryId(testTokenAddress);
  const registration = {
    entryId,
    assetId: keccak256(toUtf8Bytes("ARITHM")),
    sourceChainId,
    vault: vaultAddress,
    token: testTokenAddress,
    sourceDecimals: 18,
    cap: testCap,
    isTestAsset: true,
    nonce: 0,
  };
  const registrationSignatures = await signatures(
    attestors.slice(0, 2),
    sourceRegisterAssetTypes,
    registration,
    vaultAddress,
    "Robinhood ARITHM Bridge Vault",
    sourceChainId,
  );
  await (
    await vault.registerAsset(
      entryId,
      testTokenAddress,
      testCap,
      true,
      registrationSignatures,
    )
  ).wait();

  const depositReceipt = await (
    await vault.connect(depositorSigner).deposit(entryId, depositAmount, destinationRecipient.address)
  ).wait();
  const depositEvent = depositReceipt.logs
    .map((log) => {
      try {
        return vault.interface.parseLog(log);
      } catch {
        return null;
      }
    })
    .find((event) => event?.name === "Deposited");
  assert.equal(depositEvent.args.destinationRecipient, destinationRecipient.address);
  assert.equal(depositEvent.args.amount, depositAmount);
  const firstDepositId = depositEvent.args.depositId;
  assert.equal(await testToken.balanceOf(vaultAddress), depositAmount);
  assert.equal((await vault.assets(entryId)).lockedBalance, depositAmount);
  assert.equal(await vault.totalLockedBalance(), depositAmount);

  const returnAmount = 400n * 10n ** 18n;
  const returnProof = {
    entryId,
    returnId: keccak256(toUtf8Bytes("arithmos-return-1")),
    recipient: depositor.address,
    amount: returnAmount,
    arithmosTxHash: keccak256(toUtf8Bytes("arithmos-tx-1")),
    logIndex: 2,
    arithmosBlockHash: keccak256(toUtf8Bytes("arithmos-block-1")),
    deadline: BigInt((await provider.getBlock("latest")).timestamp) + 3600n,
  };
  const returnSignatures = await signatures(
    attestors.slice(0, 2),
    returnReleaseTypes,
    returnProof,
    vaultAddress,
    "Robinhood ARITHM Bridge Vault",
    sourceChainId,
  );
  await (
    await vault.releaseReturn(
      entryId,
      returnProof.returnId,
      returnProof.recipient,
      returnProof.amount,
      returnProof.arithmosTxHash,
      returnProof.logIndex,
      returnProof.arithmosBlockHash,
      returnProof.deadline,
      returnSignatures,
    )
  ).wait();
  assert.equal(await testToken.balanceOf(depositor.address), testCap - depositAmount + returnAmount);
  assert.equal(await testToken.balanceOf(vaultAddress), depositAmount - returnAmount);
  assert.equal((await vault.assets(entryId)).lockedBalance, depositAmount - returnAmount);
  assert.equal(await vault.totalLockedBalance(), depositAmount - returnAmount);
  await assert.rejects(
    vault.releaseReturn(
      entryId,
      returnProof.returnId,
      returnProof.recipient,
      returnProof.amount,
      returnProof.arithmosTxHash,
      returnProof.logIndex,
      returnProof.arithmosBlockHash,
      returnProof.deadline,
      returnSignatures,
    ),
  );
  assert.equal((await vault.deposits(firstDepositId)).refunded, false);

  const refundAmount = 500n * 10n ** 18n;
  await (await testToken.connect(depositorSigner).approve(vaultAddress, refundAmount)).wait();
  const secondDepositReceipt = await (
    await vault.connect(depositorSigner).deposit(
      entryId,
      refundAmount,
      destinationRecipient.address,
    )
  ).wait();
  const secondDepositEvent = secondDepositReceipt.logs
    .map((log) => {
      try {
        return vault.interface.parseLog(log);
      } catch {
        return null;
      }
    })
    .find((event) => event?.name === "Deposited");
  const secondDepositId = secondDepositEvent.args.depositId;
  await assert.rejects(
    vault.refundDeposit(
      secondDepositId,
      keccak256(toUtf8Bytes("source-deposit-2")),
      3,
      keccak256(toUtf8Bytes("source-block-2")),
      BigInt((await provider.getBlock("latest")).timestamp) + 3600n,
      [],
    ),
  );
  await provider.send("evm_increaseTime", [7 * 24 * 60 * 60 + 1]);
  await provider.send("evm_mine", []);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const refundProof = {
    depositId: secondDepositId,
    entryId,
    depositor: depositor.address,
    destinationRecipient: destinationRecipient.address,
    amount: refundAmount,
    sourceTxHash: keccak256(toUtf8Bytes("source-deposit-2")),
    logIndex: 3,
    sourceBlockHash: keccak256(toUtf8Bytes("source-block-2")),
    deadline: BigInt((await provider.getBlock("latest")).timestamp) + 3600n,
  };
  const refundSignatures = await signatures(
    attestors.slice(0, 2),
    refundDepositTypes,
    refundProof,
    vaultAddress,
    "Robinhood ARITHM Bridge Vault",
    sourceChainId,
  );
  await (
    await vault.refundDeposit(
      refundProof.depositId,
      refundProof.sourceTxHash,
      refundProof.logIndex,
      refundProof.sourceBlockHash,
      refundProof.deadline,
      refundSignatures,
    )
  ).wait();
  assert.equal((await vault.deposits(secondDepositId)).refunded, true);
  assert.equal(await testToken.balanceOf(depositor.address), testCap - depositAmount + returnAmount);
  assert.equal(await vault.totalLockedBalance(), depositAmount - returnAmount);
  await assert.rejects(
    vault.refundDeposit(
      refundProof.depositId,
      refundProof.sourceTxHash,
      refundProof.logIndex,
      refundProof.sourceBlockHash,
      refundProof.deadline,
      refundSignatures,
    ),
  );
});
