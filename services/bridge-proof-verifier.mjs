import {
  AbiCoder,
  Contract,
  Interface,
  getAddress,
  keccak256,
  toUtf8Bytes,
} from "ethers";

export const ARITHMOS_CHAIN_ID = 7_777_002n;
export const ARITHM_ASSET_ID = keccak256(toUtf8Bytes("ARITHM"));
export const MAX_ATTESTATION_WINDOW_SECONDS = 60 * 60;
export const RETURN_CANCEL_DELAY_SECONDS = 7 * 24 * 60 * 60;
export const DEPOSIT_REFUND_DELAY_SECONDS = 7 * 24 * 60 * 60;

const sourceVaultInterface = new Interface([
  "event Deposited(bytes32 indexed entryId,bytes32 indexed assetId,bytes32 indexed depositId,address sender,address destinationRecipient,uint256 amount,uint256 sourceChainId)",
  "event ReturnReleased(bytes32 indexed entryId,bytes32 indexed returnId,address indexed recipient,uint256 amount)",
  "function assets(bytes32) view returns (address token,uint256 cap,uint256 lockedBalance,uint8 decimals,bool isTestAsset,bool active)",
  "function deposits(bytes32) view returns (bytes32 entryId,address depositor,address destinationRecipient,uint256 amount,uint64 createdAt,bool refunded)",
  "function processedReturns(bytes32) view returns (bool)",
]);

const reserveInterface = new Interface([
  "event Released(bytes32 indexed entryId,bytes32 indexed proofId,address indexed recipient,uint256 amount,bytes32 sourceTxHash,uint256 logIndex)",
  "event ReturnLocked(bytes32 indexed entryId,bytes32 indexed returnId,address indexed sender,address sourceRecipient,uint256 amount)",
  "function assets(bytes32) view returns (uint256 sourceChainId,address sourceVault,address sourceToken,uint256 cap,uint256 outstanding,uint8 sourceDecimals,bool isTestAsset,bool active)",
  "function processedProofs(bytes32) view returns (bool)",
  "function returnLocks(bytes32) view returns (bytes32 entryId,address sender,address sourceRecipient,uint256 amount,uint64 createdAt,bool cancelled)",
]);

export const RELEASE_TYPES = {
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

export const RETURN_RELEASE_TYPES = {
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

export const REFUND_DEPOSIT_TYPES = {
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

export const CANCEL_RETURN_TYPES = {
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

const abiCoder = AbiCoder.defaultAbiCoder();

function assertReceiptFinalized(receipt, latestBlock, requiredConfirmations) {
  if (!receipt || receipt.status !== 1 || !receipt.blockHash) {
    throw new Error("The source transaction is missing, failed, or not mined.");
  }
  if (!Number.isInteger(requiredConfirmations) || requiredConfirmations < 1) {
    throw new Error("At least one confirmation is required.");
  }
  const confirmations = latestBlock - BigInt(receipt.blockNumber) + 1n;
  if (confirmations < BigInt(requiredConfirmations)) {
    throw new Error(`Only ${confirmations} confirmations are available; ${requiredConfirmations} are required.`);
  }
}

async function getReceiptLog(provider, transactionHash, logIndex, contractAddress, requiredConfirmations) {
  const receipt = await provider.getTransactionReceipt(transactionHash);
  const latestBlock = await provider.getBlockNumber();
  assertReceiptFinalized(receipt, BigInt(latestBlock), requiredConfirmations);
  const block = await provider.getBlock(receipt.blockNumber);
  if (!block || block.hash?.toLowerCase() !== receipt.blockHash.toLowerCase()) {
    throw new Error("The transaction receipt block hash changed.");
  }
  const log = receipt.logs.find((candidate) => candidate.index === logIndex);
  if (!log || getAddress(log.address) !== getAddress(contractAddress)) {
    throw new Error("The selected log is not emitted by the configured bridge contract.");
  }
  return { receipt, log, block };
}

function makeDomain(name, chainId, verifyingContract) {
  return {
    name,
    version: "1",
    chainId: Number(chainId),
    verifyingContract: getAddress(verifyingContract),
  };
}

export async function verifyDepositForRelease({
  sourceProvider,
  destinationProvider,
  sourceVaultAddress,
  reserveAddress,
  transactionHash,
  logIndex,
  requiredConfirmations = 12,
}) {
  const sourceNetwork = await sourceProvider.getNetwork();
  const destinationNetwork = await destinationProvider.getNetwork();
  if (destinationNetwork.chainId !== ARITHMOS_CHAIN_ID) {
    throw new Error("Destination RPC is not Arithmos Chain ID 7777002.");
  }

  const { receipt, log } = await getReceiptLog(
    sourceProvider,
    transactionHash,
    logIndex,
    sourceVaultAddress,
    requiredConfirmations,
  );
  const parsed = sourceVaultInterface.parseLog(log);
  if (!parsed || parsed.name !== "Deposited") throw new Error("The selected log is not a bridge deposit.");
  const {
    entryId,
    assetId,
    depositId,
    sender,
    destinationRecipient,
    amount,
    sourceChainId,
  } = parsed.args;
  if (
    assetId.toLowerCase() !== ARITHM_ASSET_ID.toLowerCase()
      || BigInt(sourceChainId) !== sourceNetwork.chainId
      || destinationRecipient === "0x0000000000000000000000000000000000000000"
      || amount === 0n
  ) {
    throw new Error("The deposit event has invalid asset, chain, recipient, or amount fields.");
  }

  const sourceVault = new Contract(
    sourceVaultAddress,
    sourceVaultInterface,
    sourceProvider,
  );
  const reserve = new Contract(reserveAddress, reserveInterface, destinationProvider);
  const [sourceAsset, depositRecord, reserveAsset, latestDestinationBlock] = await Promise.all([
    sourceVault.assets(entryId),
    sourceVault.deposits(depositId),
    reserve.assets(entryId),
    destinationProvider.getBlock("latest"),
  ]);
  if (
    getAddress(sourceAsset.token) !== getAddress(reserveAsset.sourceToken)
      || getAddress(reserveAsset.sourceVault) !== getAddress(sourceVaultAddress)
      || BigInt(reserveAsset.sourceChainId) !== sourceNetwork.chainId
      || sourceAsset.decimals !== 18n
      || reserveAsset.sourceDecimals !== 18n
      || !sourceAsset.active
      || !reserveAsset.active
      || depositRecord.refunded
      || depositRecord.entryId.toLowerCase() !== entryId.toLowerCase()
      || depositRecord.depositor.toLowerCase() !== sender.toLowerCase()
      || depositRecord.destinationRecipient.toLowerCase() !== destinationRecipient.toLowerCase()
      || depositRecord.amount !== amount
      || !latestDestinationBlock
  ) {
    throw new Error("The source deposit does not match the active destination asset registry.");
  }

  const proofId = keccak256(
    abiCoder.encode(
      ["uint256", "address", "address", "bytes32", "uint256"],
      [reserveAsset.sourceChainId, reserveAsset.sourceVault, reserveAsset.sourceToken, transactionHash, logIndex],
    ),
  );
  if (await reserve.processedProofs(proofId)) throw new Error("This source log has already been released.");

  const deadline = BigInt(latestDestinationBlock.timestamp + MAX_ATTESTATION_WINDOW_SECONDS);
  return {
    domain: makeDomain("Arithmos Bridge Reserve", destinationNetwork.chainId, reserveAddress),
    types: RELEASE_TYPES,
    value: {
      entryId,
      sourceDepositId: depositId,
      sourceTxHash: transactionHash,
      logIndex: BigInt(logIndex),
      sourceBlockHash: receipt.blockHash,
      sourceSender: sender,
      recipient: destinationRecipient,
      amount,
      deadline,
    },
  };
}

export async function verifyReturnForSourceRelease({
  destinationProvider,
  sourceProvider,
  reserveAddress,
  sourceVaultAddress,
  transactionHash,
  logIndex,
  requiredConfirmations = 12,
}) {
  const destinationNetwork = await destinationProvider.getNetwork();
  const sourceNetwork = await sourceProvider.getNetwork();
  if (destinationNetwork.chainId !== ARITHMOS_CHAIN_ID) {
    throw new Error("Destination receipt is not from Arithmos Chain ID 7777002.");
  }

  const { receipt, log } = await getReceiptLog(
    destinationProvider,
    transactionHash,
    logIndex,
    reserveAddress,
    requiredConfirmations,
  );
  const parsed = reserveInterface.parseLog(log);
  if (!parsed || parsed.name !== "ReturnLocked") {
    throw new Error("The selected log is not an Arithmos return lock.");
  }
  const { entryId, returnId, sender, sourceRecipient, amount } = parsed.args;
  if (sourceRecipient === "0x0000000000000000000000000000000000000000" || amount === 0n) {
    throw new Error("The return lock has an invalid recipient or amount.");
  }

  const reserve = new Contract(reserveAddress, reserveInterface, destinationProvider);
  const sourceVault = new Contract(sourceVaultAddress, sourceVaultInterface, sourceProvider);
  const [reserveAsset, returnLock, sourceAsset, alreadyReleased, latestSourceBlock] = await Promise.all([
    reserve.assets(entryId),
    reserve.returnLocks(returnId),
    sourceVault.assets(entryId),
    sourceVault.processedReturns(returnId),
    sourceProvider.getBlock("latest"),
  ]);
  if (
    BigInt(reserveAsset.sourceChainId) !== sourceNetwork.chainId
      || getAddress(reserveAsset.sourceVault) !== getAddress(sourceVaultAddress)
      || getAddress(reserveAsset.sourceToken) !== getAddress(sourceAsset.token)
      || sourceAsset.decimals !== 18n
      || reserveAsset.sourceDecimals !== 18n
      || !reserveAsset.active
      || !sourceAsset.active
      || returnLock.cancelled
      || returnLock.entryId.toLowerCase() !== entryId.toLowerCase()
      || returnLock.sender.toLowerCase() !== sender.toLowerCase()
      || returnLock.sourceRecipient.toLowerCase() !== sourceRecipient.toLowerCase()
      || returnLock.amount !== amount
      || alreadyReleased
      || sourceAsset.lockedBalance < amount
      || !latestSourceBlock
  ) {
    throw new Error("The return lock does not match an active source-vault balance.");
  }

  const deadline = BigInt(latestSourceBlock.timestamp + MAX_ATTESTATION_WINDOW_SECONDS);
  return {
    domain: makeDomain("Robinhood ARITHM Bridge Vault", sourceNetwork.chainId, sourceVaultAddress),
    types: RETURN_RELEASE_TYPES,
    value: {
      entryId,
      returnId,
      recipient: sourceRecipient,
      amount,
      arithmosTxHash: transactionHash,
      logIndex: BigInt(logIndex),
      arithmosBlockHash: receipt.blockHash,
      deadline,
    },
  };
}

export async function verifyDepositForRefund({
  sourceProvider,
  destinationProvider,
  sourceVaultAddress,
  reserveAddress,
  transactionHash,
  logIndex,
  requiredConfirmations = 12,
}) {
  const sourceNetwork = await sourceProvider.getNetwork();
  const destinationNetwork = await destinationProvider.getNetwork();
  if (destinationNetwork.chainId !== ARITHMOS_CHAIN_ID) {
    throw new Error("Destination RPC is not Arithmos Chain ID 7777002.");
  }
  const { receipt, log, block } = await getReceiptLog(
    sourceProvider,
    transactionHash,
    logIndex,
    sourceVaultAddress,
    requiredConfirmations,
  );
  const parsed = sourceVaultInterface.parseLog(log);
  if (!parsed || parsed.name !== "Deposited") throw new Error("The selected log is not a bridge deposit.");
  const {
    entryId,
    assetId,
    depositId,
    sender,
    destinationRecipient,
    amount,
    sourceChainId,
  } = parsed.args;
  if (
    assetId.toLowerCase() !== ARITHM_ASSET_ID.toLowerCase()
      || BigInt(sourceChainId) !== sourceNetwork.chainId
      || amount === 0n
  ) {
    throw new Error("The source deposit event has invalid asset, chain, or amount fields.");
  }

  const sourceVault = new Contract(sourceVaultAddress, sourceVaultInterface, sourceProvider);
  const reserve = new Contract(reserveAddress, reserveInterface, destinationProvider);
  const [sourceAsset, depositRecord, reserveAsset, latestSourceBlock] = await Promise.all([
    sourceVault.assets(entryId),
    sourceVault.deposits(depositId),
    reserve.assets(entryId),
    sourceProvider.getBlock("latest"),
  ]);
  const proofId = keccak256(
    abiCoder.encode(
      ["uint256", "address", "address", "bytes32", "uint256"],
      [sourceChainId, sourceVaultAddress, sourceAsset.token, transactionHash, logIndex],
    ),
  );
  const alreadyReleased = await reserve.processedProofs(proofId);
  if (
    getAddress(sourceAsset.token) !== getAddress(reserveAsset.sourceToken)
      || getAddress(reserveAsset.sourceVault) !== getAddress(sourceVaultAddress)
      || BigInt(reserveAsset.sourceChainId) !== sourceNetwork.chainId
      || sourceAsset.decimals !== 18n
      || reserveAsset.sourceDecimals !== 18n
      || depositRecord.refunded
      || depositRecord.entryId.toLowerCase() !== entryId.toLowerCase()
      || depositRecord.depositor.toLowerCase() !== sender.toLowerCase()
      || depositRecord.destinationRecipient.toLowerCase() !== destinationRecipient.toLowerCase()
      || depositRecord.amount !== amount
      || sourceAsset.lockedBalance < amount
      || alreadyReleased
      || !latestSourceBlock
      || latestSourceBlock.timestamp < Number(depositRecord.createdAt) + DEPOSIT_REFUND_DELAY_SECONDS
      || block.hash?.toLowerCase() !== receipt.blockHash.toLowerCase()
  ) {
    throw new Error("The deposit is not eligible for refund: it is too new, already released, or mismatched.");
  }

  const deadline = BigInt(latestSourceBlock.timestamp + MAX_ATTESTATION_WINDOW_SECONDS);
  return {
    domain: makeDomain("Robinhood ARITHM Bridge Vault", sourceNetwork.chainId, sourceVaultAddress),
    types: REFUND_DEPOSIT_TYPES,
    value: {
      depositId,
      entryId,
      depositor: sender,
      destinationRecipient,
      amount,
      sourceTxHash: transactionHash,
      logIndex: BigInt(logIndex),
      sourceBlockHash: receipt.blockHash,
      deadline,
    },
  };
}

export async function verifyReturnCancellation({
  destinationProvider,
  sourceProvider,
  reserveAddress,
  sourceVaultAddress,
  transactionHash,
  logIndex,
  requiredConfirmations = 12,
}) {
  const destinationNetwork = await destinationProvider.getNetwork();
  const sourceNetwork = await sourceProvider.getNetwork();
  if (destinationNetwork.chainId !== ARITHMOS_CHAIN_ID) {
    throw new Error("Return lock is not from Arithmos Chain ID 7777002.");
  }
  const { receipt, log, block } = await getReceiptLog(
    destinationProvider,
    transactionHash,
    logIndex,
    reserveAddress,
    requiredConfirmations,
  );
  const parsed = reserveInterface.parseLog(log);
  if (!parsed || parsed.name !== "ReturnLocked") {
    throw new Error("The selected log is not an Arithmos return lock.");
  }
  const { entryId, returnId, sender, sourceRecipient, amount } = parsed.args;
  const reserve = new Contract(reserveAddress, reserveInterface, destinationProvider);
  const sourceVault = new Contract(sourceVaultAddress, sourceVaultInterface, sourceProvider);
  const [reserveAsset, returnLock, sourceAsset, alreadyReleased, latestDestinationBlock] = await Promise.all([
    reserve.assets(entryId),
    reserve.returnLocks(returnId),
    sourceVault.assets(entryId),
    sourceVault.processedReturns(returnId),
    destinationProvider.getBlock("latest"),
  ]);
  if (
    BigInt(reserveAsset.sourceChainId) !== sourceNetwork.chainId
      || getAddress(reserveAsset.sourceVault) !== getAddress(sourceVaultAddress)
      || getAddress(reserveAsset.sourceToken) !== getAddress(sourceAsset.token)
      || sourceAsset.decimals !== 18n
      || reserveAsset.sourceDecimals !== 18n
      || returnLock.cancelled
      || returnLock.entryId.toLowerCase() !== entryId.toLowerCase()
      || returnLock.sender.toLowerCase() !== sender.toLowerCase()
      || returnLock.sourceRecipient.toLowerCase() !== sourceRecipient.toLowerCase()
      || returnLock.amount !== amount
      || alreadyReleased
      || !latestDestinationBlock
      || latestDestinationBlock.timestamp
        < Number(returnLock.createdAt) + RETURN_CANCEL_DELAY_SECONDS
      || block.hash?.toLowerCase() !== receipt.blockHash.toLowerCase()
  ) {
    throw new Error("The return lock is not eligible for cancellation or does not match the source vault.");
  }

  const deadline = BigInt(latestDestinationBlock.timestamp + MAX_ATTESTATION_WINDOW_SECONDS);
  return {
    domain: makeDomain("Arithmos Bridge Reserve", destinationNetwork.chainId, reserveAddress),
    types: CANCEL_RETURN_TYPES,
    value: {
      returnId,
      entryId,
      sender,
      sourceRecipient,
      amount,
      arithmosTxHash: transactionHash,
      logIndex: BigInt(logIndex),
      arithmosBlockHash: receipt.blockHash,
      deadline,
    },
  };
}

export async function signVerifiedAttestation(attestorWallet, attestation) {
  if (!attestation?.domain || !attestation?.types || !attestation?.value) {
    throw new Error("A verified EIP-712 attestation is required.");
  }
  return attestorWallet.signTypedData(attestation.domain, attestation.types, attestation.value);
}
