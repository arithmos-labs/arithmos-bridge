import { Contract, Interface, getAddress } from "ethers";
import { domainVersions, marketsContractVersion } from "./system-b-contract-version.mjs";

export const ARITHMOS_MARKET_CHAIN_ID = 7_777_002n;
export const MARKET_ATTESTATION_WINDOW_SECONDS = 60 * 60;
export const MARKET_REFUND_DELAY_SECONDS = 7 * 24 * 60 * 60;
export const MARKET_RETURN_CANCEL_DELAY_SECONDS = 7 * 24 * 60 * 60;

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const sourceVaultInterface = new Interface([
  "event MarketDeposit(bytes32 indexed depositId,bytes32 indexed marketId,address indexed depositor,address destinationVault,uint256 amount,uint8 purpose,uint256 destinationChainId)",
  "event ReturnReleased(bytes32 indexed requestId,bytes32 indexed marketId,address indexed recipient,uint256 grossAmount,uint256 feeAmount,uint256 netAmount,uint8 returnKind)",
  "event FeeClaimed(bytes32 indexed claimId,bytes32 indexed marketId,address indexed claimant,address recipient,uint256 amount)",
  "event ReturnCancellationRecorded(bytes32 indexed requestId,bytes32 indexed marketId,address indexed owner,address recipient,uint256 grossAmount,uint256 feeAmount,uint8 returnKind)",
  "function markets(bytes32) view returns (address token,address creator,uint8 ponsVersion,uint8 decimals,bool active,uint256 lockedBalance,bytes32 listingHash)",
  "function deposits(bytes32) view returns (bytes32 marketId,address depositor,address destinationVault,uint256 amount,uint64 createdAt,uint8 purpose,bool completed,bool refunded)",
  "function marketIdByToken(address) view returns (bytes32)",
  "function backingShares(bytes32,address) view returns (uint256)",
  "function processedReturns(bytes32) view returns (bool)",
  "function cancelledReturns(bytes32) view returns (bool)",
  "function attestationNonce() view returns (uint256)",
  "function paused() view returns (bool)",
]);
const gatewayInterface = new Interface([
  "event SourceDepositCompleted(bytes32 indexed depositId,bytes32 indexed marketId,address indexed owner,address userVault,uint256 grossAmount,uint256 feeAmount,uint256 netAmount,uint8 purpose)",
  "event DepositCancelled(bytes32 indexed depositId,bytes32 indexed marketId,address indexed owner,address userVault,uint256 grossAmount,uint8 purpose)",
  "event ReturnRequested(bytes32 indexed requestId,bytes32 indexed marketId,address indexed owner,address sourceRecipient,uint256 grossAmount,uint256 feeAmount,uint256 netAmount,uint8 kind)",
  "event FeeClaimMirrorBurned(bytes32 indexed claimId,bytes32 indexed marketId,address indexed claimant,uint256 amount)",
  "function pendingReturns(bytes32) view returns (bytes32 marketId,bytes32 positionId,address token,address owner,address userVault,address sourceRecipient,uint128 grossAmount,uint128 feeAmount,uint128 netAmount,uint64 createdAt,uint8 kind,uint8 status)",
  "function processedDeposits(bytes32) view returns (bool)",
  "function cancelledDeposits(bytes32) view returns (bool)",
  "function processedFeeClaims(bytes32) view returns (bool)",
  "function sourceVaultByChain(uint256) view returns (address)",
  "function marketTokenFactory() view returns (address)",
  "function userVaultFactory() view returns (address)",
  "function attestationNonce() view returns (uint256)",
]);
const marketFactoryInterface = new Interface([
  "function marketIdForSource(uint256,address) view returns (bytes32)",
  "function marketTokenById(bytes32) view returns (address)",
  "function isMarketToken(address) view returns (bool)",
]);
const marketTokenInterface = new Interface([
  "function sourceToken() view returns (address)",
  "function marketId() view returns (bytes32)",
  "function decimals() view returns (uint8)",
  "function sourceChainId() view returns (uint256)",
]);
const userVaultFactoryInterface = new Interface([
  "function isUserVault(address) view returns (bool)",
  "function ownerOfVault(address) view returns (address)",
]);

export const MARKET_COMPLETE_DEPOSIT_TYPES = {
  CompleteDeposit: [
    { name: "depositId", type: "bytes32" },
    { name: "marketId", type: "bytes32" },
    { name: "sourceToken", type: "address" },
    { name: "depositor", type: "address" },
    { name: "destinationVault", type: "address" },
    { name: "amount", type: "uint256" },
    { name: "purpose", type: "uint8" },
    { name: "sourceChainId", type: "uint256" },
    { name: "destinationChainId", type: "uint256" },
    { name: "sourceVault", type: "address" },
    { name: "sourceTxHash", type: "bytes32" },
    { name: "logIndex", type: "uint256" },
    { name: "sourceBlockHash", type: "bytes32" },
    { name: "deadline", type: "uint256" },
    { name: "nonce", type: "uint256" },
  ],
};
export const MARKET_CONFIRM_DEPOSIT_TYPES = {
  ConfirmDeposit: [
    { name: "depositId", type: "bytes32" },
    { name: "marketId", type: "bytes32" },
    { name: "depositor", type: "address" },
    { name: "destinationVault", type: "address" },
    { name: "amount", type: "uint256" },
    { name: "purpose", type: "uint8" },
    { name: "arithmosTxHash", type: "bytes32" },
    { name: "logIndex", type: "uint256" },
    { name: "arithmosBlockHash", type: "bytes32" },
    { name: "deadline", type: "uint256" },
    { name: "nonce", type: "uint256" },
  ],
};
export const MARKET_CANCEL_DEPOSIT_TYPES = {
  CancelDeposit: [
    { name: "depositId", type: "bytes32" },
    { name: "marketId", type: "bytes32" },
    { name: "sourceToken", type: "address" },
    { name: "depositor", type: "address" },
    { name: "destinationVault", type: "address" },
    { name: "amount", type: "uint256" },
    { name: "purpose", type: "uint8" },
    { name: "sourceChainId", type: "uint256" },
    { name: "destinationChainId", type: "uint256" },
    { name: "sourceVault", type: "address" },
    { name: "sourceTxHash", type: "bytes32" },
    { name: "logIndex", type: "uint256" },
    { name: "sourceBlockHash", type: "bytes32" },
    { name: "deadline", type: "uint256" },
    { name: "nonce", type: "uint256" },
  ],
};
export const MARKET_REFUND_DEPOSIT_TYPES = {
  RefundDeposit: [
    { name: "depositId", type: "bytes32" },
    { name: "marketId", type: "bytes32" },
    { name: "depositor", type: "address" },
    { name: "destinationVault", type: "address" },
    { name: "amount", type: "uint256" },
    { name: "purpose", type: "uint8" },
    { name: "arithmosTxHash", type: "bytes32" },
    { name: "logIndex", type: "uint256" },
    { name: "arithmosBlockHash", type: "bytes32" },
    { name: "deadline", type: "uint256" },
    { name: "nonce", type: "uint256" },
  ],
};
export const MARKET_RECORD_RETURN_CANCELLATION_TYPES = {
  RecordReturnCancellation: [
    { name: "requestId", type: "bytes32" },
    { name: "marketId", type: "bytes32" },
    { name: "owner", type: "address" },
    { name: "recipient", type: "address" },
    { name: "grossAmount", type: "uint256" },
    { name: "feeAmount", type: "uint256" },
    { name: "returnKind", type: "uint8" },
    { name: "arithmosTxHash", type: "bytes32" },
    { name: "logIndex", type: "uint256" },
    { name: "arithmosBlockHash", type: "bytes32" },
    { name: "deadline", type: "uint256" },
    { name: "nonce", type: "uint256" },
  ],
};
export const MARKET_CANCEL_RETURN_TYPES = {
  CancelReturn: [
    { name: "requestId", type: "bytes32" },
    { name: "marketId", type: "bytes32" },
    { name: "token", type: "address" },
    { name: "owner", type: "address" },
    { name: "sourceRecipient", type: "address" },
    { name: "grossAmount", type: "uint256" },
    { name: "feeAmount", type: "uint256" },
    { name: "netAmount", type: "uint256" },
    { name: "returnKind", type: "uint8" },
    { name: "sourceChainId", type: "uint256" },
    { name: "sourceVault", type: "address" },
    { name: "sourceTxHash", type: "bytes32" },
    { name: "logIndex", type: "uint256" },
    { name: "sourceBlockHash", type: "bytes32" },
    { name: "deadline", type: "uint256" },
    { name: "nonce", type: "uint256" },
  ],
};
export const MARKET_RETURN_RELEASE_TYPES = {
  ReturnRelease: [
    { name: "requestId", type: "bytes32" },
    { name: "marketId", type: "bytes32" },
    { name: "token", type: "address" },
    { name: "owner", type: "address" },
    { name: "recipient", type: "address" },
    { name: "grossAmount", type: "uint256" },
    { name: "feeAmount", type: "uint256" },
    { name: "returnKind", type: "uint8" },
    { name: "arithmosTxHash", type: "bytes32" },
    { name: "logIndex", type: "uint256" },
    { name: "arithmosBlockHash", type: "bytes32" },
    { name: "deadline", type: "uint256" },
    { name: "nonce", type: "uint256" },
  ],
};
export const MARKET_FINALIZE_RETURN_TYPES = {
  FinalizeReturn: [
    { name: "requestId", type: "bytes32" },
    { name: "marketId", type: "bytes32" },
    { name: "token", type: "address" },
    { name: "owner", type: "address" },
    { name: "sourceRecipient", type: "address" },
    { name: "grossAmount", type: "uint256" },
    { name: "feeAmount", type: "uint256" },
    { name: "netAmount", type: "uint256" },
    { name: "returnKind", type: "uint8" },
    { name: "sourceChainId", type: "uint256" },
    { name: "sourceVault", type: "address" },
    { name: "sourceTxHash", type: "bytes32" },
    { name: "logIndex", type: "uint256" },
    { name: "sourceBlockHash", type: "bytes32" },
    { name: "deadline", type: "uint256" },
    { name: "nonce", type: "uint256" },
  ],
};
export const MARKET_FEE_CLAIM_TYPES = {
  FeeClaimPaid: [
    { name: "claimId", type: "bytes32" },
    { name: "marketId", type: "bytes32" },
    { name: "token", type: "address" },
    { name: "claimant", type: "address" },
    { name: "amount", type: "uint256" },
    { name: "sourceChainId", type: "uint256" },
    { name: "sourceVault", type: "address" },
    { name: "sourceTxHash", type: "bytes32" },
    { name: "logIndex", type: "uint256" },
    { name: "sourceBlockHash", type: "bytes32" },
    { name: "deadline", type: "uint256" },
    { name: "nonce", type: "uint256" },
  ],
};

function makeDomain(name, chainId, verifyingContract) {
  const versions = domainVersions();
  return {
    name,
    version: name === "Arithmos Market Gateway" ? versions.gateway : versions.sourceVault,
    chainId: Number(chainId),
    verifyingContract: getAddress(verifyingContract),
  };
}

async function getFinalizedLog(provider, transactionHash, logIndex, contractAddress, requiredConfirmations) {
  if (!Number.isInteger(requiredConfirmations) || requiredConfirmations < 1) {
    throw new Error("At least one confirmation is required.");
  }
  const receipt = await provider.getTransactionReceipt(transactionHash);
  // Raw call: ethers briefly caches getBlockNumber(), which can lag fresh blocks.
  const latestBlockNumber = Number(await provider.send("eth_blockNumber", []));
  if (!receipt || receipt.status !== 1 || !receipt.blockHash) {
    throw new Error("The transaction is missing, failed, or not mined.");
  }
  const confirmations = BigInt(latestBlockNumber) - BigInt(receipt.blockNumber) + 1n;
  if (confirmations < BigInt(requiredConfirmations)) {
    throw new Error(`Only ${confirmations} confirmations are available; ${requiredConfirmations} are required.`);
  }
  const block = await provider.getBlock(receipt.blockNumber);
  if (!block || block.hash?.toLowerCase() !== receipt.blockHash.toLowerCase()) {
    throw new Error("The transaction receipt block hash changed.");
  }
  const log = receipt.logs.find((item) => item.index === logIndex);
  if (!log || getAddress(log.address) !== getAddress(contractAddress)) {
    throw new Error("The selected log was not emitted by the configured contract.");
  }
  return { receipt, log, block };
}

function ensureChain(actual, expected, label) {
  if (BigInt(actual) !== expected) throw new Error(`${label} RPC is on the wrong chain.`);
}

function makeDeadline(block) {
  if (!block) throw new Error("Could not read the latest chain block.");
  return BigInt(block.timestamp + MARKET_ATTESTATION_WINDOW_SECONDS);
}

async function verifyArithmosMarketToken({ provider, factoryAddress, marketId, sourceToken, sourceChainId, sourceDecimals }) {
  const factory = new Contract(factoryAddress, marketFactoryInterface, provider);
  const marketToken = await factory.marketTokenById(marketId);
  if (getAddress(marketToken) === ZERO_ADDRESS || !(await factory.isMarketToken(marketToken))) {
    throw new Error("No registered Arithmos market token exists for this source market.");
  }
  const token = new Contract(marketToken, marketTokenInterface, provider);
  const [tokenSource, tokenMarketId, decimals, tokenChainId, mappedMarketId] = await Promise.all([
    token.sourceToken(),
    token.marketId(),
    token.decimals(),
    token.sourceChainId(),
    factory.marketIdForSource(BigInt(sourceChainId), sourceToken),
  ]);
  if (
    getAddress(tokenSource) !== getAddress(sourceToken)
      || tokenMarketId.toLowerCase() !== marketId.toLowerCase()
      || mappedMarketId.toLowerCase() !== marketId.toLowerCase()
      || tokenChainId !== BigInt(sourceChainId)
      || (sourceDecimals !== undefined && decimals !== BigInt(sourceDecimals))
  ) throw new Error("The Arithmos market token does not match the exact source-chain market.");
  return getAddress(marketToken);
}

export async function verifyMarketDepositForCredit({
  sourceChainId,
  sourceProvider,
  destinationProvider,
  sourceVaultAddress,
  marketTokenFactoryAddress,
  userVaultFactoryAddress,
  gatewayAddress,
  transactionHash,
  logIndex,
  requiredConfirmations = 12,
}) {
  const [sourceNetwork, destinationNetwork] = await Promise.all([
    sourceProvider.getNetwork(),
    destinationProvider.getNetwork(),
  ]);
  ensureChain(sourceNetwork.chainId, BigInt(sourceChainId), "Source chain");
  ensureChain(destinationNetwork.chainId, ARITHMOS_MARKET_CHAIN_ID, "Arithmos");
  const { receipt, log } = await getFinalizedLog(
    sourceProvider,
    transactionHash,
    logIndex,
    sourceVaultAddress,
    requiredConfirmations,
  );
  const event = sourceVaultInterface.parseLog(log);
  if (!event || event.name !== "MarketDeposit") throw new Error("The selected source log is not a market deposit.");
  const { depositId, marketId, depositor, destinationVault, amount, purpose, destinationChainId } = event.args;
  if (
    amount === 0n || (purpose !== 1n && purpose !== 2n)
      || destinationChainId !== ARITHMOS_MARKET_CHAIN_ID
  ) throw new Error("The source market deposit has invalid amount, purpose, or chain fields.");

  const sourceVault = new Contract(sourceVaultAddress, sourceVaultInterface, sourceProvider);
  const marketFactory = new Contract(marketTokenFactoryAddress, marketFactoryInterface, destinationProvider);
  const userVaultFactory = new Contract(userVaultFactoryAddress, userVaultFactoryInterface, destinationProvider);
  const gateway = new Contract(gatewayAddress, gatewayInterface, destinationProvider);
  const [
    depositRecord,
    sourceMarket,
    marketToken,
    isUserVault,
    vaultOwner,
    gatewaySource,
    alreadyProcessed,
    latestDestinationBlock,
    nonce,
  ] = await Promise.all([
    sourceVault.deposits(depositId),
    sourceVault.markets(marketId),
    marketFactory.marketTokenById(marketId),
    userVaultFactory.isUserVault(destinationVault),
    userVaultFactory.ownerOfVault(destinationVault),
    gateway.sourceVaultByChain(BigInt(sourceChainId)),
    gateway.processedDeposits(depositId),
    destinationProvider.getBlock("latest"),
    gateway.attestationNonce(),
  ]);
  if (getAddress(marketToken) === ZERO_ADDRESS) {
    throw new Error("No Arithmos market token is registered for the source CA.");
  }
  const verifiedMarketToken = await verifyArithmosMarketToken({
    provider: destinationProvider,
    factoryAddress: marketTokenFactoryAddress,
    marketId,
    sourceToken: sourceMarket.token,
    sourceChainId,
    sourceDecimals: sourceMarket.decimals,
  });
  if (
    getAddress(gatewaySource) !== getAddress(sourceVaultAddress)
      || getAddress(sourceMarket.token) === ZERO_ADDRESS
      || verifiedMarketToken !== getAddress(marketToken)
      || !isUserVault
      || getAddress(vaultOwner) !== getAddress(depositor)
      || alreadyProcessed
      || depositRecord.marketId.toLowerCase() !== marketId.toLowerCase()
      || getAddress(depositRecord.depositor) !== getAddress(depositor)
      || getAddress(depositRecord.destinationVault) !== getAddress(destinationVault)
      || depositRecord.amount !== amount
      || depositRecord.purpose !== purpose
      || depositRecord.completed
      || depositRecord.refunded
  ) throw new Error("The source deposit does not match the registered Arithmos market and recipient vault.");

  return {
    domain: makeDomain("Arithmos Market Gateway", destinationNetwork.chainId, gatewayAddress),
    types: MARKET_COMPLETE_DEPOSIT_TYPES,
    value: {
      depositId,
      marketId,
      sourceToken: sourceMarket.token,
      depositor,
      destinationVault,
      amount,
      purpose,
      sourceChainId: BigInt(sourceChainId),
      destinationChainId: ARITHMOS_MARKET_CHAIN_ID,
      sourceVault: getAddress(sourceVaultAddress),
      sourceTxHash: receipt.hash,
      logIndex: BigInt(logIndex),
      sourceBlockHash: receipt.blockHash,
      deadline: makeDeadline(latestDestinationBlock),
      nonce,
    },
  };
}

export async function verifyMarketDepositConfirmation({
  sourceChainId,
  destinationProvider,
  sourceProvider,
  sourceVaultAddress,
  gatewayAddress,
  transactionHash,
  logIndex,
  requiredConfirmations = 12,
}) {
  const [destinationNetwork, sourceNetwork] = await Promise.all([
    destinationProvider.getNetwork(),
    sourceProvider.getNetwork(),
  ]);
  ensureChain(destinationNetwork.chainId, ARITHMOS_MARKET_CHAIN_ID, "Arithmos");
  ensureChain(sourceNetwork.chainId, BigInt(sourceChainId), "Source chain");
  const { receipt, log } = await getFinalizedLog(
    destinationProvider,
    transactionHash,
    logIndex,
    gatewayAddress,
    requiredConfirmations,
  );
  const event = gatewayInterface.parseLog(log);
  if (!event || event.name !== "SourceDepositCompleted") {
    throw new Error("The selected destination log is not a completed market deposit.");
  }
  const {
    depositId,
    marketId,
    owner,
    userVault,
    grossAmount,
    feeAmount,
    netAmount,
    purpose,
  } = event.args;
  const sourceVault = new Contract(sourceVaultAddress, sourceVaultInterface, sourceProvider);
  const gateway = new Contract(gatewayAddress, gatewayInterface, destinationProvider);
  const [record, processed, gatewaySource, latestSourceBlock, nonce] = await Promise.all([
    sourceVault.deposits(depositId),
    gateway.processedDeposits(depositId),
    gateway.sourceVaultByChain(BigInt(sourceChainId)),
    sourceProvider.getBlock("latest"),
    sourceVault.attestationNonce(),
  ]);
  if (
    getAddress(gatewaySource) !== getAddress(sourceVaultAddress)
      || !processed
      || record.marketId.toLowerCase() !== marketId.toLowerCase()
      || getAddress(record.depositor) !== getAddress(owner)
      || getAddress(record.destinationVault) !== getAddress(userVault)
      || record.amount !== grossAmount
      || record.purpose !== purpose
      || feeAmount !== grossAmount / 100n
      || netAmount !== grossAmount - feeAmount
      || record.completed
      || record.refunded
  ) throw new Error("The destination mint does not match a pending Robinhood source deposit.");

  return {
    domain: makeDomain("Arithmos Source Market Vault", sourceNetwork.chainId, sourceVaultAddress),
    types: MARKET_CONFIRM_DEPOSIT_TYPES,
    value: {
      depositId,
      marketId,
      depositor: owner,
      destinationVault: userVault,
      amount: grossAmount,
      purpose,
      arithmosTxHash: receipt.hash,
      logIndex: BigInt(logIndex),
      arithmosBlockHash: receipt.blockHash,
      deadline: makeDeadline(latestSourceBlock),
      nonce,
    },
  };
}

export async function verifyMarketReturnForSourceRelease({
  sourceChainId,
  destinationProvider,
  sourceProvider,
  sourceVaultAddress,
  marketTokenFactoryAddress,
  gatewayAddress,
  transactionHash,
  logIndex,
  requiredConfirmations = 12,
}) {
  const [destinationNetwork, sourceNetwork] = await Promise.all([
    destinationProvider.getNetwork(),
    sourceProvider.getNetwork(),
  ]);
  ensureChain(destinationNetwork.chainId, ARITHMOS_MARKET_CHAIN_ID, "Arithmos");
  ensureChain(sourceNetwork.chainId, BigInt(sourceChainId), "Source chain");
  const { receipt, log } = await getFinalizedLog(
    destinationProvider,
    transactionHash,
    logIndex,
    gatewayAddress,
    requiredConfirmations,
  );
  const event = gatewayInterface.parseLog(log);
  if (!event || event.name !== "ReturnRequested") throw new Error("The selected log is not a market return request.");
  const { requestId, marketId, owner, sourceRecipient, grossAmount, feeAmount, netAmount, kind } = event.args;
  const sourceVault = new Contract(sourceVaultAddress, sourceVaultInterface, sourceProvider);
  const gateway = new Contract(gatewayAddress, gatewayInterface, destinationProvider);
  const sourceMarket = await sourceVault.markets(marketId);
  const marketTokenAddress = await verifyArithmosMarketToken({
    provider: destinationProvider,
    factoryAddress: marketTokenFactoryAddress,
    marketId,
    sourceToken: sourceMarket.token,
    sourceChainId,
    sourceDecimals: sourceMarket.decimals,
  });
  const [
    pending,
    alreadyReleased,
    gatewaySource,
    paused,
    latestSourceBlock,
    nonce,
  ] = await Promise.all([
    gateway.pendingReturns(requestId),
    sourceVault.processedReturns(requestId),
    gateway.sourceVaultByChain(BigInt(sourceChainId)),
    // V3 vaults cannot be paused and have no paused() view.
    marketsContractVersion() === 3 ? false : sourceVault.paused(),
    sourceProvider.getBlock("latest"),
    sourceVault.attestationNonce(),
  ]);
  if (
    getAddress(gatewaySource) !== getAddress(sourceVaultAddress)
      || getAddress(pending.token) !== marketTokenAddress
      || getAddress(pending.owner) !== getAddress(owner)
      || getAddress(pending.sourceRecipient) !== getAddress(sourceRecipient)
      || pending.marketId.toLowerCase() !== marketId.toLowerCase()
      || pending.grossAmount !== grossAmount
      || pending.feeAmount !== feeAmount
      || pending.netAmount !== netAmount
      || pending.kind !== kind
      || pending.status !== 1n
      || alreadyReleased
      || paused
      || feeAmount !== grossAmount / 100n
      || netAmount !== grossAmount - feeAmount
      || netAmount > sourceMarket.lockedBalance
      || (kind === 2n && (await sourceVault.backingShares(marketId, owner)) < grossAmount)
  ) throw new Error("The return request is not pending or does not match available source custody.");

  return {
    domain: makeDomain("Arithmos Source Market Vault", sourceNetwork.chainId, sourceVaultAddress),
    types: MARKET_RETURN_RELEASE_TYPES,
    value: {
      requestId,
      marketId,
      token: sourceMarket.token,
      owner,
      recipient: sourceRecipient,
      grossAmount,
      feeAmount,
      returnKind: kind,
      arithmosTxHash: receipt.hash,
      logIndex: BigInt(logIndex),
      arithmosBlockHash: receipt.blockHash,
      deadline: makeDeadline(latestSourceBlock),
      nonce,
    },
  };
}

export async function verifyMarketReturnFinalization({
  sourceChainId,
  sourceProvider,
  destinationProvider,
  sourceVaultAddress,
  marketTokenFactoryAddress,
  gatewayAddress,
  transactionHash,
  logIndex,
  requiredConfirmations = 12,
}) {
  const [sourceNetwork, destinationNetwork] = await Promise.all([
    sourceProvider.getNetwork(),
    destinationProvider.getNetwork(),
  ]);
  ensureChain(sourceNetwork.chainId, BigInt(sourceChainId), "Source chain");
  ensureChain(destinationNetwork.chainId, ARITHMOS_MARKET_CHAIN_ID, "Arithmos");
  const { receipt, log } = await getFinalizedLog(
    sourceProvider,
    transactionHash,
    logIndex,
    sourceVaultAddress,
    requiredConfirmations,
  );
  const event = sourceVaultInterface.parseLog(log);
  if (!event || event.name !== "ReturnReleased") throw new Error("The selected source log is not a released return.");
  const { requestId, marketId, recipient, grossAmount, feeAmount, netAmount, returnKind } = event.args;
  const gateway = new Contract(gatewayAddress, gatewayInterface, destinationProvider);
  const [pending, gatewaySource, latestDestinationBlock, nonce] = await Promise.all([
    gateway.pendingReturns(requestId),
    gateway.sourceVaultByChain(BigInt(sourceChainId)),
    destinationProvider.getBlock("latest"),
    gateway.attestationNonce(),
  ]);
  const sourceMarket = await new Contract(sourceVaultAddress, sourceVaultInterface, sourceProvider).markets(marketId);
  const marketTokenAddress = await verifyArithmosMarketToken({
    provider: destinationProvider,
    factoryAddress: marketTokenFactoryAddress,
    marketId,
    sourceToken: sourceMarket.token,
    sourceChainId,
    sourceDecimals: sourceMarket.decimals,
  });
  if (
    getAddress(gatewaySource) !== getAddress(sourceVaultAddress)
      || pending.status !== 1n
      || pending.marketId.toLowerCase() !== marketId.toLowerCase()
      || getAddress(pending.token) !== marketTokenAddress
      || getAddress(pending.sourceRecipient) !== getAddress(recipient)
      || pending.grossAmount !== grossAmount
      || pending.feeAmount !== feeAmount
      || pending.netAmount !== netAmount
      || pending.kind !== returnKind
      || feeAmount !== grossAmount / 100n
      || netAmount !== grossAmount - feeAmount
  ) throw new Error("The Robinhood release does not match the pending Arithmos return.");

  return {
    domain: makeDomain("Arithmos Market Gateway", destinationNetwork.chainId, gatewayAddress),
    types: MARKET_FINALIZE_RETURN_TYPES,
    value: {
      requestId,
      marketId,
      token: marketTokenAddress,
      owner: pending.owner,
      sourceRecipient: recipient,
      grossAmount,
      feeAmount,
      netAmount,
      returnKind,
      sourceChainId: BigInt(sourceChainId),
      sourceVault: getAddress(sourceVaultAddress),
      sourceTxHash: receipt.hash,
      logIndex: BigInt(logIndex),
      sourceBlockHash: receipt.blockHash,
      deadline: makeDeadline(latestDestinationBlock),
      nonce,
    },
  };
}

export async function verifyMarketFeeClaim({
  sourceChainId,
  sourceProvider,
  destinationProvider,
  sourceVaultAddress,
  marketTokenFactoryAddress,
  gatewayAddress,
  transactionHash,
  logIndex,
  requiredConfirmations = 12,
}) {
  const [sourceNetwork, destinationNetwork] = await Promise.all([
    sourceProvider.getNetwork(),
    destinationProvider.getNetwork(),
  ]);
  ensureChain(sourceNetwork.chainId, BigInt(sourceChainId), "Source chain");
  ensureChain(destinationNetwork.chainId, ARITHMOS_MARKET_CHAIN_ID, "Arithmos");
  const { receipt, log } = await getFinalizedLog(
    sourceProvider,
    transactionHash,
    logIndex,
    sourceVaultAddress,
    requiredConfirmations,
  );
  const event = sourceVaultInterface.parseLog(log);
  if (!event || event.name !== "FeeClaimed") throw new Error("The selected source log is not a paid fee claim.");
  const { claimId, marketId, claimant, amount } = event.args;
  if (amount === 0n) throw new Error("The source fee claim amount is zero.");
  const sourceVault = new Contract(sourceVaultAddress, sourceVaultInterface, sourceProvider);
  const gateway = new Contract(gatewayAddress, gatewayInterface, destinationProvider);
  const market = await sourceVault.markets(marketId);
  const marketTokenAddress = await verifyArithmosMarketToken({
    provider: destinationProvider,
    factoryAddress: marketTokenFactoryAddress,
    marketId,
    sourceToken: market.token,
    sourceChainId,
    sourceDecimals: market.decimals,
  });
  const [gatewaySource, alreadyProcessed, latestDestinationBlock, nonce] = await Promise.all([
    gateway.sourceVaultByChain(BigInt(sourceChainId)),
    gateway.processedFeeClaims(claimId),
    destinationProvider.getBlock("latest"),
    gateway.attestationNonce(),
  ]);
  if (
    getAddress(gatewaySource) !== getAddress(sourceVaultAddress)
      || alreadyProcessed
  ) throw new Error("The fee claim is already processed or does not belong to the configured source vault.");
  return {
    domain: makeDomain("Arithmos Market Gateway", destinationNetwork.chainId, gatewayAddress),
    types: MARKET_FEE_CLAIM_TYPES,
    value: {
      claimId,
      marketId,
      token: marketTokenAddress,
      claimant,
      amount,
      sourceChainId: BigInt(sourceChainId),
      sourceVault: getAddress(sourceVaultAddress),
      sourceTxHash: receipt.hash,
      logIndex: BigInt(logIndex),
      sourceBlockHash: receipt.blockHash,
      deadline: makeDeadline(latestDestinationBlock),
      nonce,
    },
  };
}

export async function verifyMarketDepositCancellation({
  sourceChainId,
  sourceProvider,
  destinationProvider,
  sourceVaultAddress,
  marketTokenFactoryAddress,
  userVaultFactoryAddress,
  gatewayAddress,
  transactionHash,
  logIndex,
  requiredConfirmations = 12,
}) {
  const [sourceNetwork, destinationNetwork] = await Promise.all([
    sourceProvider.getNetwork(),
    destinationProvider.getNetwork(),
  ]);
  ensureChain(sourceNetwork.chainId, BigInt(sourceChainId), "Source chain");
  ensureChain(destinationNetwork.chainId, ARITHMOS_MARKET_CHAIN_ID, "Arithmos");
  const { receipt, log, block } = await getFinalizedLog(
    sourceProvider,
    transactionHash,
    logIndex,
    sourceVaultAddress,
    requiredConfirmations,
  );
  const event = sourceVaultInterface.parseLog(log);
  if (!event || event.name !== "MarketDeposit") throw new Error("The selected log is not a market deposit.");
  const { depositId, marketId, depositor, destinationVault, amount, purpose, destinationChainId } = event.args;
  const sourceVault = new Contract(sourceVaultAddress, sourceVaultInterface, sourceProvider);
  const gateway = new Contract(gatewayAddress, gatewayInterface, destinationProvider);
  const marketFactory = new Contract(marketTokenFactoryAddress, marketFactoryInterface, destinationProvider);
  const userVaultFactory = new Contract(userVaultFactoryAddress, userVaultFactoryInterface, destinationProvider);
  const [record, processed, cancelled, gatewaySource, isUserVault, vaultOwner, latestSourceBlock, latestDestinationBlock, nonce] = await Promise.all([
    sourceVault.deposits(depositId),
    gateway.processedDeposits(depositId),
    gateway.cancelledDeposits(depositId),
    gateway.sourceVaultByChain(BigInt(sourceChainId)),
    userVaultFactory.isUserVault(destinationVault),
    userVaultFactory.ownerOfVault(destinationVault),
    sourceProvider.getBlock("latest"),
    destinationProvider.getBlock("latest"),
    gateway.attestationNonce(),
  ]);
  if (
    record.marketId.toLowerCase() !== marketId.toLowerCase()
      || getAddress(record.depositor) !== getAddress(depositor)
      || getAddress(record.destinationVault) !== getAddress(destinationVault)
      || record.amount !== amount
      || record.purpose !== purpose
      || destinationChainId !== ARITHMOS_MARKET_CHAIN_ID
      || record.completed
      || record.refunded
      || processed
      || cancelled
      || getAddress(gatewaySource) !== getAddress(sourceVaultAddress)
      || !isUserVault
      || getAddress(vaultOwner) !== getAddress(depositor)
      || !latestDestinationBlock
      || !latestDestinationBlock.hash
      || !latestSourceBlock
      || !latestSourceBlock.hash
      || latestSourceBlock.timestamp < Number(record.createdAt) + MARKET_REFUND_DELAY_SECONDS
      || !block.hash
  ) throw new Error("The source deposit is not eligible for a no-credit refund.");
  const sourceMarket = await sourceVault.markets(marketId);
  await verifyArithmosMarketToken({
    provider: destinationProvider,
    factoryAddress: marketTokenFactoryAddress,
    marketId,
    sourceToken: sourceMarket.token,
    sourceChainId,
    sourceDecimals: sourceMarket.decimals,
  });
  return {
    domain: makeDomain("Arithmos Market Gateway", destinationNetwork.chainId, gatewayAddress),
    types: MARKET_CANCEL_DEPOSIT_TYPES,
    value: {
      depositId,
      marketId,
      sourceToken: sourceMarket.token,
      depositor,
      destinationVault,
      amount,
      purpose,
      sourceChainId: BigInt(sourceChainId),
      destinationChainId: ARITHMOS_MARKET_CHAIN_ID,
      sourceVault: getAddress(sourceVaultAddress),
      sourceTxHash: receipt.hash,
      logIndex: BigInt(logIndex),
      sourceBlockHash: receipt.blockHash,
      deadline: makeDeadline(latestDestinationBlock),
      nonce,
    },
  };
}

export async function verifyMarketDepositRefund({
  sourceChainId,
  destinationProvider,
  sourceProvider,
  sourceVaultAddress,
  gatewayAddress,
  transactionHash,
  logIndex,
  requiredConfirmations = 12,
}) {
  const [destinationNetwork, sourceNetwork] = await Promise.all([
    destinationProvider.getNetwork(),
    sourceProvider.getNetwork(),
  ]);
  ensureChain(destinationNetwork.chainId, ARITHMOS_MARKET_CHAIN_ID, "Arithmos");
  ensureChain(sourceNetwork.chainId, BigInt(sourceChainId), "Source chain");
  const { receipt, log } = await getFinalizedLog(
    destinationProvider,
    transactionHash,
    logIndex,
    gatewayAddress,
    requiredConfirmations,
  );
  const event = gatewayInterface.parseLog(log);
  if (!event || event.name !== "DepositCancelled") throw new Error("The selected destination log is not a canceled deposit.");
  const { depositId, marketId, owner, userVault, grossAmount, purpose } = event.args;
  const sourceVault = new Contract(sourceVaultAddress, sourceVaultInterface, sourceProvider);
  const gateway = new Contract(gatewayAddress, gatewayInterface, destinationProvider);
  const [record, processed, cancelled, gatewaySource, latestSourceBlock, nonce] = await Promise.all([
    sourceVault.deposits(depositId),
    gateway.processedDeposits(depositId),
    gateway.cancelledDeposits(depositId),
    gateway.sourceVaultByChain(BigInt(sourceChainId)),
    sourceProvider.getBlock("latest"),
    sourceVault.attestationNonce(),
  ]);
  if (
    getAddress(gatewaySource) !== getAddress(sourceVaultAddress)
      || !cancelled
      || processed
      || record.marketId.toLowerCase() !== marketId.toLowerCase()
      || getAddress(record.depositor) !== getAddress(owner)
      || getAddress(record.destinationVault) !== getAddress(userVault)
      || record.amount !== grossAmount
      || record.purpose !== purpose
      || record.completed
      || record.refunded
      || !latestSourceBlock
      || !latestSourceBlock.hash
  ) throw new Error("The source deposit does not match a finalized destination cancellation.");
  return {
    domain: makeDomain("Arithmos Source Market Vault", sourceNetwork.chainId, sourceVaultAddress),
    types: MARKET_REFUND_DEPOSIT_TYPES,
    value: {
      depositId,
      marketId,
      depositor: owner,
      destinationVault: userVault,
      amount: grossAmount,
      purpose,
      arithmosTxHash: receipt.hash,
      logIndex: BigInt(logIndex),
      arithmosBlockHash: receipt.blockHash,
      deadline: makeDeadline(latestSourceBlock),
      nonce,
    },
  };
}

export async function verifyMarketReturnCancellationMarker({
  sourceChainId,
  destinationProvider,
  sourceProvider,
  sourceVaultAddress,
  marketTokenFactoryAddress,
  gatewayAddress,
  transactionHash,
  logIndex,
  requiredConfirmations = 12,
}) {
  const [destinationNetwork, sourceNetwork] = await Promise.all([
    destinationProvider.getNetwork(),
    sourceProvider.getNetwork(),
  ]);
  ensureChain(destinationNetwork.chainId, ARITHMOS_MARKET_CHAIN_ID, "Arithmos");
  ensureChain(sourceNetwork.chainId, BigInt(sourceChainId), "Source chain");
  const { receipt, log } = await getFinalizedLog(
    destinationProvider,
    transactionHash,
    logIndex,
    gatewayAddress,
    requiredConfirmations,
  );
  const event = gatewayInterface.parseLog(log);
  if (!event || event.name !== "ReturnRequested") throw new Error("The selected destination log is not a return request.");
  const { requestId, marketId, owner, sourceRecipient, grossAmount, feeAmount, netAmount, kind } = event.args;
  const sourceVault = new Contract(sourceVaultAddress, sourceVaultInterface, sourceProvider);
  const gateway = new Contract(gatewayAddress, gatewayInterface, destinationProvider);
  const sourceMarket = await sourceVault.markets(marketId);
  const marketToken = await verifyArithmosMarketToken({
    provider: destinationProvider,
    factoryAddress: marketTokenFactoryAddress,
    marketId,
    sourceToken: sourceMarket.token,
    sourceChainId,
    sourceDecimals: sourceMarket.decimals,
  });
  const [pending, released, cancellationRecorded, gatewaySource, latestSourceBlock, latestDestinationBlock, nonce] = await Promise.all([
    gateway.pendingReturns(requestId),
    sourceVault.processedReturns(requestId),
    sourceVault.cancelledReturns(requestId),
    gateway.sourceVaultByChain(BigInt(sourceChainId)),
    sourceProvider.getBlock("latest"),
    destinationProvider.getBlock("latest"),
    sourceVault.attestationNonce(),
  ]);
  if (
    getAddress(gatewaySource) !== getAddress(sourceVaultAddress)
      || pending.status !== 1n
      || pending.marketId.toLowerCase() !== marketId.toLowerCase()
      || getAddress(pending.token) !== marketToken
      || getAddress(pending.owner) !== getAddress(owner)
      || getAddress(pending.sourceRecipient) !== getAddress(sourceRecipient)
      || pending.grossAmount !== grossAmount
      || pending.feeAmount !== feeAmount
      || pending.netAmount !== netAmount
      || pending.kind !== kind
      || feeAmount !== grossAmount / 100n
      || netAmount !== grossAmount - feeAmount
      || released
      || cancellationRecorded
      || !latestSourceBlock
      || !latestDestinationBlock
      || latestDestinationBlock.timestamp < Number(pending.createdAt) + MARKET_RETURN_CANCEL_DELAY_SECONDS
  ) throw new Error("The return request is not eligible for a permanent source cancellation marker.");
  return {
    domain: makeDomain("Arithmos Source Market Vault", sourceNetwork.chainId, sourceVaultAddress),
    types: MARKET_RECORD_RETURN_CANCELLATION_TYPES,
    value: {
      requestId,
      marketId,
      owner,
      recipient: sourceRecipient,
      grossAmount,
      feeAmount,
      returnKind: kind,
      arithmosTxHash: receipt.hash,
      logIndex: BigInt(logIndex),
      arithmosBlockHash: receipt.blockHash,
      deadline: makeDeadline(latestSourceBlock),
      nonce,
    },
  };
}

export async function verifyMarketReturnCancellation({
  sourceChainId,
  destinationProvider,
  sourceProvider,
  sourceVaultAddress,
  gatewayAddress,
  transactionHash,
  logIndex,
  requiredConfirmations = 12,
}) {
  const [sourceNetwork, destinationNetwork] = await Promise.all([
    sourceProvider.getNetwork(),
    destinationProvider.getNetwork(),
  ]);
  ensureChain(sourceNetwork.chainId, BigInt(sourceChainId), "Source chain");
  ensureChain(destinationNetwork.chainId, ARITHMOS_MARKET_CHAIN_ID, "Arithmos");
  const { receipt, log } = await getFinalizedLog(
    sourceProvider,
    transactionHash,
    logIndex,
    sourceVaultAddress,
    requiredConfirmations,
  );
  const event = sourceVaultInterface.parseLog(log);
  if (!event || event.name !== "ReturnCancellationRecorded") {
    throw new Error("The selected source log is not a permanent return cancellation marker.");
  }
  const { requestId, marketId, owner, recipient, grossAmount, feeAmount, returnKind } = event.args;
  const sourceVault = new Contract(sourceVaultAddress, sourceVaultInterface, sourceProvider);
  const gateway = new Contract(gatewayAddress, gatewayInterface, destinationProvider);
  const [pending, alreadyReleased, cancelled, gatewaySource, latestDestinationBlock, nonce] = await Promise.all([
    gateway.pendingReturns(requestId),
    sourceVault.processedReturns(requestId),
    sourceVault.cancelledReturns(requestId),
    gateway.sourceVaultByChain(BigInt(sourceChainId)),
    destinationProvider.getBlock("latest"),
    gateway.attestationNonce(),
  ]);
  if (
    getAddress(gatewaySource) !== getAddress(sourceVaultAddress)
      || !cancelled
      || alreadyReleased
      || pending.status !== 1n
      || pending.marketId.toLowerCase() !== marketId.toLowerCase()
      || getAddress(pending.owner) !== getAddress(owner)
      || getAddress(pending.sourceRecipient) !== getAddress(recipient)
      || pending.grossAmount !== grossAmount
      || pending.feeAmount !== feeAmount
      || pending.netAmount !== grossAmount - feeAmount
      || pending.kind !== returnKind
      || feeAmount !== grossAmount / 100n
      || !latestDestinationBlock
      || latestDestinationBlock.timestamp < Number(pending.createdAt) + MARKET_RETURN_CANCEL_DELAY_SECONDS
  ) throw new Error("The Robinhood marker does not match an expired Arithmos return request.");
  return {
    domain: makeDomain("Arithmos Market Gateway", destinationNetwork.chainId, gatewayAddress),
    types: MARKET_CANCEL_RETURN_TYPES,
    value: {
      requestId,
      marketId,
      token: pending.token,
      owner,
      sourceRecipient: recipient,
      grossAmount,
      feeAmount,
      netAmount: pending.netAmount,
      returnKind,
      sourceChainId: BigInt(sourceChainId),
      sourceVault: getAddress(sourceVaultAddress),
      sourceTxHash: receipt.hash,
      logIndex: BigInt(logIndex),
      sourceBlockHash: receipt.blockHash,
      deadline: makeDeadline(latestDestinationBlock),
      nonce,
    },
  };
}
