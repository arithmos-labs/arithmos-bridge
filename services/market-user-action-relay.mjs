import { Contract, getAddress, isAddress } from "ethers";

const factoryAbi = [
  "function vaultOf(address owner) view returns (address)",
  "function ownerOfVault(address vault) view returns (address)",
  "function isUserVault(address vault) view returns (bool)",
  "function marketTokenFactory() view returns (address)",
];
const tokenFactoryAbi = [
  "function isMarketToken(address token) view returns (bool)",
  "function marketTokenById(bytes32 marketId) view returns (address)",
];
const userVaultAbi = [
  "function transferMarketToken(address token,address recipientVault,uint256 amount,uint256 deadline,bytes authorization)",
  "function requestUnshield(address token,uint256 grossAmount,address sourceRecipient,uint256 deadline,bytes authorization) returns (bytes32 requestId)",
];
const backingVaultAbi = [
  "function positions(bytes32 positionId) view returns (bytes32 marketId,address owner,address userVault,uint128 amount,uint64 unlockAt)",
  "function requestExit(bytes32 positionId,uint256 grossAmount,address sourceRecipient,uint256 deadline,bytes authorization) returns (bytes32 requestId)",
];
const ARITHMOS_CHAIN_ID = 7_777_002n;

function reject(message) {
  throw new Error(message);
}

function validAddress(value) {
  return typeof value === "string" && isAddress(value);
}

function positiveUint(value, name) {
  if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) reject(`${name} must be a positive integer.`);
  const parsed = BigInt(value);
  if (parsed > (1n << 128n) - 1n) reject(`${name} is outside the supported range.`);
  return parsed;
}

export async function relayUserAction({
  provider,
  wallet,
  userVaultFactoryAddress,
  backingVaultAddress,
  relayerAddress,
  body,
  now = () => Math.floor(Date.now() / 1000),
} = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) reject("User action request must be an object.");
  const { action, account, vault, token, amount, deadline, authorization } = body;
  if (!["transfer", "unshield", "backing-exit"].includes(action)) reject("User action type is not supported.");
  if (![account, vault].every(validAddress)) reject("Owner and UserVault addresses are invalid.");
  if (typeof authorization !== "string" || !/^0x(?:[0-9a-fA-F]{2}){416,}$/.test(authorization)) {
    reject("User action authorization is invalid.");
  }
  const expiresAt = Number(deadline);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= now() || expiresAt > now() + 300) {
    reject("User action deadline must expire within five minutes.");
  }
  const amountValue = positiveUint(amount, "Amount");
  if (!provider || typeof provider.getNetwork !== "function") {
    reject("Configured Arithmos provider is unavailable. No transaction was sent.");
  }
  let network;
  try {
    network = await provider.getNetwork();
  } catch {
    reject("Could not verify the Arithmos provider. No transaction was sent.");
  }
  if (network.chainId !== ARITHMOS_CHAIN_ID) {
    reject("Configured Arithmos provider must report Chain ID 7777002. No transaction was sent.");
  }
  if (
    !wallet
      || typeof wallet.connect !== "function"
      || getAddress(wallet.address) !== getAddress(relayerAddress)
  ) reject("Configured relayer wallet is invalid. No transaction was sent.");
  const actionSigner = wallet.connect(provider);
  if (!actionSigner.provider) {
    reject("Configured relayer wallet is not connected to the Arithmos provider. No transaction was sent.");
  }
  const factory = new Contract(userVaultFactoryAddress, factoryAbi, provider);
  const [mappedVault, vaultOwner, isVault, tokenFactoryAddress] = await Promise.all([
    factory.vaultOf(account),
    factory.ownerOfVault(vault),
    factory.isUserVault(vault),
    factory.marketTokenFactory(),
  ]);
  if (
    !isVault
      || getAddress(mappedVault) !== getAddress(vault)
      || getAddress(vaultOwner) !== getAddress(account)
  ) reject("The submitted UserVault is not registered to this wallet.");

  if (action === "backing-exit") {
    const positionId = body.positionId;
    if (typeof positionId !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(positionId)) {
      reject("Backing position ID is invalid.");
    }
    const backingVault = new Contract(backingVaultAddress, backingVaultAbi, actionSigner);
    const position = await backingVault.positions(positionId);
    if (
      getAddress(position.owner) !== getAddress(account)
        || getAddress(position.userVault) !== getAddress(vault)
        || amountValue > BigInt(position.amount)
    ) reject("Backing position does not belong to this UserVault or lacks sufficient balance.");
    const sourceRecipient = body.sourceRecipient;
    if (!validAddress(sourceRecipient) || getAddress(sourceRecipient) !== getAddress(account)) {
      reject("Backing exits must return to the connected Robinhood wallet.");
    }
    const transaction = await backingVault.requestExit(
      positionId,
      amountValue,
      sourceRecipient,
      expiresAt,
      authorization,
    );
    const receipt = await transaction.wait(1);
    if (!receipt || receipt.status !== 1) reject("Backing exit transaction failed on Arithmos.");
    return {
      status: "confirmed",
      transactionHash: receipt.hash,
      blockNumber: receipt.blockNumber,
      action,
    };
  }

  if (!validAddress(token)) reject("Market token address is invalid.");
  const tokenFactory = new Contract(tokenFactoryAddress, tokenFactoryAbi, provider);
  if (!await tokenFactory.isMarketToken(token)) reject("Token is not registered by the Arithmos market factory.");
  const userVaultContract = new Contract(vault, userVaultAbi, actionSigner);
  let transaction;
  if (action === "transfer") {
    const recipientVault = body.recipientVault;
    if (!validAddress(recipientVault) || getAddress(recipientVault) === getAddress(vault)) {
      reject("Recipient must be another registered UserVault.");
    }
    if (!await factory.isUserVault(recipientVault)) reject("Recipient UserVault is not registered.");
    transaction = await userVaultContract.transferMarketToken(
      token,
      recipientVault,
      amountValue,
      expiresAt,
      authorization,
    );
  } else {
    const sourceRecipient = body.sourceRecipient;
    if (!validAddress(sourceRecipient) || getAddress(sourceRecipient) !== getAddress(account)) {
      reject("Unshield must return to the connected Robinhood wallet.");
    }
    transaction = await userVaultContract.requestUnshield(
      token,
      amountValue,
      sourceRecipient,
      expiresAt,
      authorization,
    );
  }
  const receipt = await transaction.wait(1);
  if (!receipt || receipt.status !== 1) reject("UserVault transaction failed on Arithmos.");
  return {
    status: "confirmed",
    transactionHash: receipt.hash,
    blockNumber: receipt.blockNumber,
    action,
  };
}
