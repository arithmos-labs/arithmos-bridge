// System B market-registration verification, run independently by each
// attestor before it signs a RegisterMarket attestation for a source vault.
//
// Listing policy per chain (from system-b-chains.mjs):
//   allowlist (Robinhood Chain): reviewed Robinhood asset allowlist or an exact
//             PonsFamily launch, as before (any decimals now; no wrappers).
//   open      (every other supported chain): any ERC-20 with contract code,
//             readable name/symbol within Arithmos limits, decimals <= 36, and
//             not on the chain's rebasing blocklist.
//   native    the chain's native coin (NATIVE_TOKEN) is always listable.

import { AbiCoder, Contract, Interface, getAddress, keccak256, toUtf8Bytes } from "ethers";
import { NATIVE_TOKEN, chainById } from "./system-b-chains.mjs";
import {
  ROBINHOOD_ALLOWLIST_REGISTRATION_VERSION,
  arithmosMarketName,
  findRobinhoodAllowlistedAsset,
} from "./robinhood-asset-allowlist.mjs";
import { hashPonsListing, hashRobinhoodAllowlistListing } from "./market-registration-attestation.mjs";
import { domainVersions } from "./system-b-contract-version.mjs";

export const OPEN_LISTING_VERSION = 4;
export const NATIVE_LISTING_VERSION = 5;
export const OPEN_LISTING_DOMAIN = "ARITHMOS_SYSTEM_B_OPEN_LISTING_V1";
const MAX_DECIMALS = 36;
const ADDRESS_PATTERN = /^0x[a-fA-F0-9]{40}$/;
const HASH_PATTERN = /^0x[a-fA-F0-9]{64}$/;
const ZERO_HASH = `0x${"0".repeat(64)}`;
const PONS_LAUNCHES_URL = "https://ponsfamily.com/api/launches";
const PONS_FACTORIES = {
  v1: ["0xf4fc0cd27fc8ecf17e55ee4c3f7201897df3eb75", "0xa5aab3f0c6eeadf30ef1d3eb997108e976351feb", "0x0c37a24f5d23a486fa692d1500881d698b1f77a4"],
  v2: ["0x7ed598bcef8bd9edd8c97a195c6d13f40801ec7e", "0x7e1eabd52ae29598e6483f72dcf1a70b14284db8", "0xd3c2280f23d813be8f9a6b5452753efff7799fd7"],
};
// Pons V3 launches go through the same proxy factory contracts as V2; the V3 launch-event topic
// still tells the versions apart.
PONS_FACTORIES.v3 = PONS_FACTORIES.v2;
const LAUNCH_EVENT_TOPICS = {
  v1: "0xdb51ea9ad51ab453a65a4cb7e60c3cb378c9501bb002609f8f97778fb6c4235a",
  v2: "0x8d4aad4953d0ca700d468f3753aa14432d1b35b43ec6409f051fb6aa43a89607",
  v3: "0x842c5bda411a0e2bd89d5c6ff6127908991b5ace838b8ffea29341800846f331",
};

// Known rebasing tokens per chain. Rebasing balances break 1:1 custody, so
// they are never attested. Extend this list as needed (no contract change).
export const REBASING_BLOCKLIST = {
  1: [
    "0xae7ab96520DE3A18E5e111B5EaAb095312D7fE84", // stETH
    "0xD46bA6D942050d489DBd938a2C909A5d5039A161", // AMPL
    "0x04F2694C8fcee23e8Fd0dfEA1d4f5Bb8c352111F", // sOHM
  ],
};

const coder = AbiCoder.defaultAbiCoder();
const tokenInterface = new Interface([
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
]);
const vaultInterface = new Interface([
  "function attestationNonce() view returns (uint256)",
  "function marketIdByToken(address) view returns (bytes32)",
  "function SOURCE_CHAIN_ID() view returns (uint256)",
]);

export const REGISTER_MARKET_TYPES = {
  RegisterMarket: [
    { name: "token", type: "address" },
    { name: "creator", type: "address" },
    { name: "nameHash", type: "bytes32" },
    { name: "symbolHash", type: "bytes32" },
    { name: "ponsVersion", type: "uint8" },
    { name: "listingHash", type: "bytes32" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
};

function reject(message, statusCode = 422) {
  const error = new Error(message);
  error.statusCode = statusCode;
  throw error;
}

const hasCode = (code) => typeof code === "string" && /^0x[0-9a-f]+$/i.test(code) && !/^0x0*$/i.test(code);

/** Listing digest for open and native listings, bound to chain, token and metadata. */
export function hashOpenListing({ chainId, token, name, symbol, decimals }) {
  return keccak256(coder.encode(
    ["bytes32", "uint256", "address", "bytes32", "bytes32", "uint8"],
    [keccak256(toUtf8Bytes(OPEN_LISTING_DOMAIN)), BigInt(chainId), getAddress(token), keccak256(toUtf8Bytes(name)), keccak256(toUtf8Bytes(symbol)), decimals],
  ));
}

export function isRebasingBlocked(chainId, token) {
  return (REBASING_BLOCKLIST[Number(chainId)] || []).some((address) => address.toLowerCase() === String(token).toLowerCase());
}

function typedData({ chainId, sourceVaultAddress, token, creator, name, symbol, version, listingHash, nonce, deadline }) {
  const now = BigInt(Math.floor(Date.now() / 1000));
  const deadlineValue = BigInt(deadline);
  if (deadlineValue <= now || deadlineValue > now + 300n) reject("Market registration attestations expire within five minutes.");
  return {
    domain: { name: "Arithmos Source Market Vault", version: domainVersions().sourceVault, chainId: Number(chainId), verifyingContract: getAddress(sourceVaultAddress) },
    types: REGISTER_MARKET_TYPES,
    value: {
      token: getAddress(token),
      creator: getAddress(creator),
      nameHash: keccak256(toUtf8Bytes(name)),
      symbolHash: keccak256(toUtf8Bytes(symbol)),
      ponsVersion: version,
      listingHash,
      nonce,
      deadline: deadlineValue,
    },
  };
}

async function readVault(sourceProvider, sourceVaultAddress, chainId, token) {
  const vault = new Contract(sourceVaultAddress, vaultInterface, sourceProvider);
  const [vaultChainId, registeredMarketId, nonce] = await Promise.all([
    vault.SOURCE_CHAIN_ID(),
    vault.marketIdByToken(token),
    vault.attestationNonce(),
  ]);
  if (vaultChainId !== BigInt(chainId)) reject("The source vault belongs to a different chain.", 503);
  if (registeredMarketId !== ZERO_HASH) reject("This market is already registered.");
  return nonce;
}

async function readToken(sourceProvider, token) {
  if (!hasCode(await sourceProvider.getCode(token))) reject("The token has no contract code on this chain.");
  const contract = new Contract(token, tokenInterface, sourceProvider);
  const [name, symbol, decimals] = await Promise.all([
    contract.name().catch(() => null),
    contract.symbol().catch(() => null),
    contract.decimals().catch(() => null),
  ]);
  if (typeof name !== "string" || !name || typeof symbol !== "string" || !symbol || decimals === null) {
    reject("The token does not expose a readable name, symbol and decimals.");
  }
  if (Number(decimals) > MAX_DECIMALS) reject(`Tokens with more than ${MAX_DECIMALS} decimals are not supported.`);
  return { name, symbol, decimals: Number(decimals) };
}

async function verifyPonsLaunch({ sourceProvider, token, fetchImpl, requiredConfirmations }) {
  const response = await fetchImpl(`${PONS_LAUNCHES_URL}?q=${encodeURIComponent(token)}`, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) reject("PonsFamily listing service is unavailable.", 503);
  const payload = await response.json();
  if (!Array.isArray(payload?.items)) reject("PonsFamily returned an invalid listing response.", 503);
  const launch = payload.items.find((item) => typeof item?.address === "string" && item.address.toLowerCase() === token.toLowerCase());
  if (!launch) reject("This Robinhood token is not on the reviewed allowlist or PonsFamily.");
  const protocol = launch.protocol;
  const factory = String(launch.factory || "").toLowerCase();
  const launchBlock = Number(launch.launchedBlock ?? launch.deployedBlock);
  if (!PONS_FACTORIES[protocol]?.includes(factory) || !Number.isSafeInteger(launchBlock) || launchBlock <= 0) {
    reject("The PonsFamily listing is incomplete or uses an unsupported factory.");
  }
  const latest = await sourceProvider.getBlock("latest");
  if (!latest || latest.number - launchBlock < requiredConfirmations) reject("The PonsFamily launch does not have enough confirmations.");
  if (!hasCode(await sourceProvider.getCode(factory))) reject("The PonsFamily factory has no contract code.");
  const logs = await sourceProvider.getLogs({
    address: factory,
    fromBlock: launchBlock,
    toBlock: launchBlock,
    topics: [LAUNCH_EVENT_TOPICS[protocol], `0x${token.toLowerCase().slice(2).padStart(64, "0")}`],
  });
  if (!logs.length) reject("The token has no matching on-chain PonsFamily launch event.");
  return { launch, factory, version: Number(String(protocol).slice(1)), launchBlock };
}

/**
 * Independently verifies a System B registration request and returns the
 * typed data to sign. `sourceVaultAddress` must come from the hub registry
 * (gateway.sourceVaultByChain), never from the requester.
 */
export async function verifySystemBRegistrationRequest({
  sourceChainId,
  sourceProvider,
  sourceVaultAddress,
  token,
  creator,
  listingHash,
  deadline,
  requiredConfirmations = 12,
  fetchImpl = fetch,
} = {}) {
  if (!ADDRESS_PATTERN.test(token || "") || !ADDRESS_PATTERN.test(creator || "")
      || !HASH_PATTERN.test(listingHash || "") || !Number.isSafeInteger(Number(deadline))) {
    reject("Market registration fields are invalid.", 400);
  }
  const chain = chainById(sourceChainId);
  if (!chain || chain.status === "coming-soon") reject("This chain is not supported.", 400);
  const network = await sourceProvider.getNetwork();
  if (network.chainId !== BigInt(sourceChainId)) reject("The source RPC is on the wrong chain.", 503);
  const tokenAddress = getAddress(token);
  const nonce = await readVault(sourceProvider, sourceVaultAddress, sourceChainId, tokenAddress);
  const finish = (name, symbol, version, computedHash) => {
    if (computedHash.toLowerCase() !== listingHash.toLowerCase()) reject("The listing hash does not match independent verification.");
    if (!arithmosMarketName(name, symbol)) reject("The token name or symbol exceeds Arithmos market-token limits.");
    return typedData({ chainId: sourceChainId, sourceVaultAddress, token: tokenAddress, creator, name, symbol, version, listingHash: computedHash, nonce, deadline });
  };

  if (tokenAddress.toLowerCase() === NATIVE_TOKEN.toLowerCase()) {
    const { name, symbol } = chain.native;
    return finish(name, symbol, NATIVE_LISTING_VERSION, hashOpenListing({ chainId: sourceChainId, token: tokenAddress, name, symbol, decimals: 18 }));
  }
  if (isRebasingBlocked(sourceChainId, tokenAddress)) reject("Rebasing tokens are not supported.");
  const metadata = await readToken(sourceProvider, tokenAddress);

  if (chain.listing === "allowlist") {
    const asset = findRobinhoodAllowlistedAsset(tokenAddress);
    if (asset) {
      if (metadata.symbol !== asset.symbol) reject("On-chain token symbol does not match the Robinhood allowlist entry.");
      return finish(metadata.name, metadata.symbol, ROBINHOOD_ALLOWLIST_REGISTRATION_VERSION,
        hashRobinhoodAllowlistListing({ token: tokenAddress, ...metadata }));
    }
    const pons = await verifyPonsLaunch({ sourceProvider, token: tokenAddress, fetchImpl, requiredConfirmations });
    if (metadata.name !== pons.launch.name || metadata.symbol !== pons.launch.symbol || metadata.decimals !== Number(pons.launch.decimals)) {
      reject("On-chain token metadata does not match the exact PonsFamily listing.");
    }
    return finish(metadata.name, metadata.symbol, pons.version, hashPonsListing({
      token: tokenAddress, factory: pons.factory, version: pons.version, launchBlock: BigInt(pons.launchBlock), ...metadata,
    }));
  }

  return finish(metadata.name, metadata.symbol, OPEN_LISTING_VERSION, hashOpenListing({ chainId: sourceChainId, token: tokenAddress, ...metadata }));
}
