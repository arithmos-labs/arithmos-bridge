import { Contract, getAddress, verifyTypedData } from "ethers";
import { ARITHMOS_MARKET_CHAIN_ID } from "./market-bridge-proof-verifier.mjs";
import { domainVersions } from "./system-b-contract-version.mjs";

const FACTORY_ABI = [
  "function vaultOf(address) view returns (address)",
  "function nonces(address) view returns (uint256)",
  "function createVault(address account,address relayer,uint256 deadline,bytes signature) returns (address vault)",
];
const VERIFIER_ABI = [
  "function registeredKeyHash(address) view returns (bytes32)",
  "function keyNonces(address) view returns (uint256)",
  "function registerPublicKey(address account,bytes32 publicKeyHash,uint256 deadline,bytes signature)",
];
const CREATE_TYPES = {
  CreateVault: [
    { name: "owner", type: "address" },
    { name: "relayer", type: "address" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
};
const REGISTER_TYPES = {
  RegisterMLDSAKey: [
    { name: "account", type: "address" },
    { name: "publicKeyHash", type: "bytes32" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
};
const SIGNATURE_PATTERN = /^0x[0-9a-fA-F]{130}$/;
const HASH_PATTERN = /^0x[0-9a-fA-F]{64}$/;
const MAX_SIGNATURE_TTL_SECONDS = 300;

export class PartialUserLedgerRelayError extends Error {
  constructor(message, transactions, vaultAddress = null) {
    super(message);
    this.name = "PartialUserLedgerRelayError";
    this.transactions = transactions;
    this.vaultAddress = vaultAddress;
  }
}

function checkedAddress(value, label) {
  try {
    return getAddress(value);
  } catch {
    throw new Error(`${label} must be a valid EVM address.`);
  }
}

function checkedDeadline(value, now, label) {
  if (!Number.isSafeInteger(value) || value < now || value > now + MAX_SIGNATURE_TTL_SECONDS) {
    throw new Error(`${label} must expire within five minutes.`);
  }
  return BigInt(value);
}

function checkedSignature(value, label) {
  if (typeof value !== "string" || !SIGNATURE_PATTERN.test(value)) {
    throw new Error(`${label} must be a 65-byte wallet signature.`);
  }
  return value;
}

function ensureSigner(signature, domain, types, value, account, label) {
  let recovered;
  try {
    recovered = verifyTypedData(domain, types, value, signature);
  } catch {
    throw new Error(`${label} is invalid for this network or contract.`);
  }
  if (recovered.toLowerCase() !== account.toLowerCase()) {
    throw new Error(`${label} does not match the connected wallet.`);
  }
}

async function waitForConfirmedTransaction(transaction, step, transactions, vaultAddress) {
  transactions.push({ step, hash: transaction.hash, status: "pending" });
  try {
    const receipt = await transaction.wait(1);
    if (!receipt || receipt.status !== 1) throw new Error("Transaction did not confirm successfully.");
    transactions[transactions.length - 1] = {
      step,
      hash: receipt.hash,
      status: "confirmed",
      blockNumber: receipt.blockNumber,
    };
    return receipt;
  } catch (error) {
    transactions[transactions.length - 1] = {
      ...transactions[transactions.length - 1],
      status: "failed",
    };
    throw new PartialUserLedgerRelayError(
      error?.shortMessage || error?.message || `${step} transaction failed.`,
      transactions,
      vaultAddress,
    );
  }
}

/// Relays the two owner-signed Arithmos onboarding transactions. The browser
/// sends only signatures and a public-key hash; password and private keys never
/// enter this service.
export async function relayUserLedgerSetup({
  provider,
  wallet,
  factoryAddress,
  verifierAddress,
  relayerAddress,
  body,
  nowSeconds,
}) {
  const chain = await provider.getNetwork();
  if (chain.chainId !== ARITHMOS_MARKET_CHAIN_ID) {
    throw new Error("The transaction service is not connected to Arithmos Chain ID 7777002.");
  }

  const account = checkedAddress(body?.account, "account");
  const configuredRelayer = checkedAddress(relayerAddress, "relayer");
  if (wallet.address.toLowerCase() !== configuredRelayer.toLowerCase()) {
    throw new Error("The market relayer key does not match its configured address.");
  }
  if ((await provider.getCode(account)) !== "0x") {
    throw new Error("User Ledger onboarding supports connected EOA wallets only.");
  }

  const factory = new Contract(checkedAddress(factoryAddress, "UserVault factory"), FACTORY_ABI, wallet);
  const verifier = new Contract(checkedAddress(verifierAddress, "Action verifier"), VERIFIER_ABI, wallet);
  const timestamp = nowSeconds ?? Number((await provider.getBlock("latest")).timestamp);
  const keyHash = body?.publicKeyHash;
  if (typeof keyHash !== "string" || !HASH_PATTERN.test(keyHash) || /^0x0{64}$/i.test(keyHash)) {
    throw new Error("publicKeyHash must be a non-zero 32-byte hash.");
  }
  const publicKeyHash = keyHash.toLowerCase();
  const createDeadline = checkedDeadline(body?.createDeadline, timestamp, "createDeadline");
  const registerDeadline = checkedDeadline(body?.registerDeadline, timestamp, "registerDeadline");
  const createSignature = checkedSignature(body?.createSignature, "createSignature");
  const registerSignature = checkedSignature(body?.registerSignature, "registerSignature");
  const factoryDomain = {
    name: "Arithmos User Vault Factory",
    version: domainVersions().userVaultFactory,
    chainId: Number(ARITHMOS_MARKET_CHAIN_ID),
    verifyingContract: await factory.getAddress(),
  };
  const verifierDomain = {
    name: "Arithmos Action Verifier",
    version: domainVersions().actionVerifier,
    chainId: Number(ARITHMOS_MARKET_CHAIN_ID),
    verifyingContract: await verifier.getAddress(),
  };

  let vaultAddress = await factory.vaultOf(account);
  const transactions = [];
  if (vaultAddress === "0x0000000000000000000000000000000000000000") {
    const nonce = await factory.nonces(account);
    ensureSigner(
      createSignature,
      factoryDomain,
      CREATE_TYPES,
      { owner: account, relayer: configuredRelayer, nonce, deadline: createDeadline },
      account,
      "Create User Ledger signature",
    );
  }

  const currentKeyHash = await verifier.registeredKeyHash(account);
  if (currentKeyHash.toLowerCase() !== publicKeyHash) {
    const nonce = await verifier.keyNonces(account);
    ensureSigner(
      registerSignature,
      verifierDomain,
      REGISTER_TYPES,
      { account, publicKeyHash, nonce, deadline: registerDeadline },
      account,
      "ML-DSA key registration signature",
    );
  }

  if (vaultAddress === "0x0000000000000000000000000000000000000000") {
    try {
      const transaction = await factory.createVault(
        account,
        configuredRelayer,
        createDeadline,
        createSignature,
      );
      await waitForConfirmedTransaction(transaction, "create-user-ledger", transactions, null);
      vaultAddress = await factory.vaultOf(account);
    } catch (error) {
      if (error instanceof PartialUserLedgerRelayError) throw error;
      const createdAddress = await factory.vaultOf(account).catch(() => "0x0000000000000000000000000000000000000000");
      if (createdAddress === "0x0000000000000000000000000000000000000000") throw error;
      vaultAddress = createdAddress;
    }
  }

  if (currentKeyHash.toLowerCase() !== publicKeyHash) {
    try {
      const transaction = await verifier.registerPublicKey(
        account,
        publicKeyHash,
        registerDeadline,
        registerSignature,
      );
      await waitForConfirmedTransaction(transaction, "register-ml-dsa-key", transactions, vaultAddress);
    } catch (error) {
      if (error instanceof PartialUserLedgerRelayError) throw error;
      const registeredHash = await verifier.registeredKeyHash(account).catch(() => "0x");
      if (registeredHash.toLowerCase() !== publicKeyHash) {
        throw new PartialUserLedgerRelayError(
          error?.shortMessage || error?.message || "ML-DSA key registration failed.",
          transactions,
          vaultAddress,
        );
      }
    }
  }

  return {
    status: transactions.length ? "confirmed" : "already-configured",
    account,
    vaultAddress,
    publicKeyHash,
    transactions,
  };
}
