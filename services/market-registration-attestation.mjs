import { AbiCoder, Contract, Interface, keccak256, toUtf8Bytes } from "ethers";
import {
  ROBINHOOD_ALLOWLIST_LISTING_DOMAIN,
  ROBINHOOD_ALLOWLIST_REGISTRATION_VERSION,
  arithmosMarketName,
  findRobinhoodAllowlistedAsset, decimalWrapperName, decimalWrapperSymbol } from "./robinhood-asset-allowlist.mjs";

const wrapperFactoryInterface = new Interface([
  "function underlyingOf(address) view returns (address)",
  "function wrapperOf(address) view returns (address)",
]);
const wrapperInterface = new Interface([
  "function underlying() view returns (address)",
  "function factory() view returns (address)",
  "function underlyingDecimals() view returns (uint8)",
  "function scale() view returns (uint256)",
]);

const ROBINHOOD_CHAIN_ID = 4_663n;
const PONS_LAUNCHES_URL = "https://ponsfamily.com/api/launches";
const ADDRESS_PATTERN = /^0x[a-fA-F0-9]{40}$/;
const HASH_PATTERN = /^0x[a-fA-F0-9]{64}$/;
const PONS_FACTORIES = {
  v1: new Set([
    "0xf4fc0cd27fc8ecf17e55ee4c3f7201897df3eb75",
    "0xa5aab3f0c6eeadf30ef1d3eb997108e976351feb",
    "0x0c37a24f5d23a486fa692d1500881d698b1f77a4",
  ]),
  v2: new Set([
    "0x7ed598bcef8bd9edd8c97a195c6d13f40801ec7e",
    "0x7e1eabd52ae29598e6483f72dcf1a70b14284db8",
    "0xd3c2280f23d813be8f9a6b5452753efff7799fd7",
  ]),
  // Pons V3 launches go through the same proxy factory contracts as V2.
  get v3() { return this.v2; },
};
const LAUNCH_EVENT_TOPICS = {
  v1: "0xdb51ea9ad51ab453a65a4cb7e60c3cb378c9501bb002609f8f97778fb6c4235a",
  v2: "0x8d4aad4953d0ca700d468f3753aa14432d1b35b43ec6409f051fb6aa43a89607",
  v3: "0x842c5bda411a0e2bd89d5c6ff6127908991b5ace838b8ffea29341800846f331",
};
const tokenInterface = new Interface([
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
]);
const vaultInterface = new Interface([
    "function attestationNonce() view returns (uint256)",
    "function marketIdByToken(address) view returns (bytes32)",
]);
const coder = AbiCoder.defaultAbiCoder();
const REGISTER_MARKET_TYPES = {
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

function hasCode(code) {
  return typeof code === "string" && /^0x[0-9a-f]+$/i.test(code) && !/^0x0*$/i.test(code);
}

function hashPonsListing({ token, factory, version, launchBlock, name, symbol, decimals }) {
  return keccak256(coder.encode(
    ["address", "address", "uint8", "uint256", "bytes32", "bytes32", "uint8"],
    [
      token,
      factory,
      version,
      launchBlock,
      keccak256(toUtf8Bytes(name)),
      keccak256(toUtf8Bytes(symbol)),
      decimals,
    ],
  ));
}

function hashRobinhoodAllowlistListing({ token, name, symbol, decimals }) {
  return keccak256(coder.encode(
    ["bytes32", "address", "bytes32", "bytes32", "uint8"],
    [
      keccak256(toUtf8Bytes(ROBINHOOD_ALLOWLIST_LISTING_DOMAIN)),
      token,
      keccak256(toUtf8Bytes(name)),
      keccak256(toUtf8Bytes(symbol)),
      decimals,
    ],
  ));
}

function registrationTypedData({ sourceVaultAddress, token, creator, name, symbol, version, listingHash, nonce, deadline }) {
  const nowSeconds = BigInt(Math.floor(Date.now() / 1000));
  const deadlineValue = BigInt(deadline);
  if (deadlineValue <= nowSeconds || deadlineValue > nowSeconds + 300n) {
    reject("Market registration attestations expire within five minutes.");
  }
  return {
    domain: {
      name: "Arithmos Robinhood Market Vault",
      version: "1",
      chainId: Number(ROBINHOOD_CHAIN_ID),
      verifyingContract: sourceVaultAddress,
    },
    types: REGISTER_MARKET_TYPES,
    value: {
      token,
      creator,
      nameHash: keccak256(toUtf8Bytes(name)),
      symbolHash: keccak256(toUtf8Bytes(symbol)),
      ponsVersion: version,
      listingHash,
      nonce,
      deadline: deadlineValue,
    },
  };
}

/// Returns the allowlist entry of a wrapper's underlying when `token` is an ArithmosDecimalWrapper that the
/// configured factory created for an allowlisted underlying; otherwise null (falls through to PonsFamily).
async function resolveAllowlistedWrapper({ sourceProvider, wrapperFactoryAddress, token }) {
  const factory = new Contract(wrapperFactoryAddress, wrapperFactoryInterface, sourceProvider);
  let underlying;
  try {
    underlying = await factory.underlyingOf(token);
  } catch {
    reject("The decimal-wrapper factory could not be read.", 503);
  }
  if (!underlying || /^0x0{40}$/i.test(underlying)) return null;
  const asset = findRobinhoodAllowlistedAsset(underlying);
  if (!asset) reject("The wrapped token's underlying asset is not on the Robinhood allowlist.");
  const wrapper = new Contract(token, wrapperInterface, sourceProvider);
  const [registered, wrapperUnderlying, wrapperFactory, underlyingDecimals, scale] = await Promise.all([
    factory.wrapperOf(underlying),
    wrapper.underlying(),
    wrapper.factory(),
    wrapper.underlyingDecimals(),
    wrapper.scale(),
  ]);
  if (
    registered.toLowerCase() !== token.toLowerCase()
      || wrapperUnderlying.toLowerCase() !== underlying.toLowerCase()
      || wrapperFactory.toLowerCase() !== wrapperFactoryAddress.toLowerCase()
      || Number(underlyingDecimals) >= 18
      || scale !== 10n ** BigInt(18 - Number(underlyingDecimals))
  ) reject("The decimal wrapper does not match its factory record.");
  return asset;
}

async function verifyAllowlistedRegistration({ asset, sourceProvider, sourceVaultAddress, token, creator, listingHash, deadline, wrapped = false }) {
  const network = await sourceProvider.getNetwork();
  if (network.chainId !== ROBINHOOD_CHAIN_ID) reject("The configured source RPC is not Robinhood Chain.", 503);
  const tokenCode = await sourceProvider.getCode(token);
  if (!hasCode(tokenCode)) reject("The allowlisted token has no Robinhood contract code.");
  const sourceToken = new Contract(token, tokenInterface, sourceProvider);
  const vault = new Contract(sourceVaultAddress, vaultInterface, sourceProvider);
  const [name, symbol, decimals, registeredMarketId, nonce] = await Promise.all([
    sourceToken.name(),
    sourceToken.symbol(),
    sourceToken.decimals(),
    vault.marketIdByToken(token),
    vault.attestationNonce(),
  ]);
  // A decimal wrapper carries its own distinct name and symbol ("Arithmos USDG" / "arithmUSDG").
  const expectedSymbol = wrapped ? decimalWrapperSymbol(asset.symbol) : asset.symbol;
  if (symbol !== expectedSymbol) reject("On-chain token symbol does not match the Robinhood allowlist entry.");
  if (wrapped && name !== decimalWrapperName(asset.symbol)) reject("The decimal wrapper name does not match its underlying asset.");
  if (Number(decimals) !== 18) reject("Only 18-decimal tokens can use the current 1:1 Arithmos market design.");
  if (!arithmosMarketName(name, symbol)) reject("The token name or symbol exceeds Arithmos market-token limits.");
  if (registeredMarketId !== `0x${"0".repeat(64)}`) reject("The Robinhood market is already registered.");
  const computedListingHash = hashRobinhoodAllowlistListing({ token, name, symbol, decimals: Number(decimals) });
  if (computedListingHash.toLowerCase() !== listingHash.toLowerCase()) {
    reject("The submitted Robinhood allowlist hash does not match independent verification.");
  }
  return registrationTypedData({
    sourceVaultAddress,
    token,
    creator,
    name,
    symbol,
    version: ROBINHOOD_ALLOWLIST_REGISTRATION_VERSION,
    listingHash: computedListingHash,
    nonce,
    deadline,
  });
}

async function fetchJson(fetchImpl, url) {
  const response = await fetchImpl(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) reject("PonsFamily listing service is unavailable.", 503);
  return response.json();
}

export async function verifyMarketRegistrationRequest({
  sourceProvider,
  sourceVaultAddress,
  token,
  creator,
  listingHash,
  deadline,
  requiredConfirmations = 12,
  fetchImpl = fetch,
  wrapperFactoryAddress = "",
} = {}) {
  if (!ADDRESS_PATTERN.test(token || "") || !ADDRESS_PATTERN.test(creator || "")
      || !HASH_PATTERN.test(listingHash || "") || !Number.isSafeInteger(Number(deadline))) {
    reject("Market registration fields are invalid.", 400);
  }
  const allowlisted = findRobinhoodAllowlistedAsset(token);
  if (allowlisted) {
    return verifyAllowlistedRegistration({ asset: allowlisted, sourceProvider, sourceVaultAddress, token, creator, listingHash, deadline });
  }
  if (ADDRESS_PATTERN.test(wrapperFactoryAddress || "")) {
    const wrapped = await resolveAllowlistedWrapper({ sourceProvider, wrapperFactoryAddress, token });
    if (wrapped) {
      return verifyAllowlistedRegistration({ asset: wrapped, sourceProvider, sourceVaultAddress, token, creator, listingHash, deadline, wrapped: true });
    }
  }
  const normalizedToken = token.toLowerCase();
  const payload = await fetchJson(fetchImpl, `${PONS_LAUNCHES_URL}?q=${encodeURIComponent(token)}`);
  if (!Array.isArray(payload?.items)) reject("PonsFamily returned an invalid listing response.", 503);
  const launch = payload.items.find(item =>
    typeof item?.address === "string" && item.address.toLowerCase() === normalizedToken,
  );
  if (!launch) reject("The exact token address is not listed by PonsFamily.");
  const protocol = launch.protocol;
  const version = Number(String(protocol).slice(1));
  const factory = String(launch.factory || "").toLowerCase();
  const launchBlock = Number(launch.launchedBlock ?? launch.deployedBlock);
  const listingDecimals = Number(launch.decimals);
  if (
    !["v1", "v2", "v3"].includes(protocol)
      || !PONS_FACTORIES[protocol]?.has(factory)
      || !Number.isSafeInteger(launchBlock)
      || launchBlock <= 0
      || listingDecimals !== 18
      || typeof launch.name !== "string"
      || !launch.name
      || typeof launch.symbol !== "string"
      || !launch.symbol
  ) reject("The PonsFamily listing is incomplete or uses an unsupported factory.");

  const network = await sourceProvider.getNetwork();
  if (network.chainId !== ROBINHOOD_CHAIN_ID) reject("The configured source RPC is not Robinhood Chain.", 503);
  const latestBlock = await sourceProvider.getBlock("latest");
  if (!latestBlock || latestBlock.number - launchBlock < requiredConfirmations) reject("The PonsFamily launch does not have enough Robinhood confirmations.");
  const sourceFactoryCode = await sourceProvider.getCode(factory);
  const tokenCode = await sourceProvider.getCode(token);
  if (!hasCode(sourceFactoryCode) || !hasCode(tokenCode)) reject("The token or PonsFamily factory has no Robinhood contract code.");
  const launchLogs = await sourceProvider.getLogs({
    address: factory,
    fromBlock: launchBlock,
    toBlock: launchBlock,
    topics: [LAUNCH_EVENT_TOPICS[protocol], `0x${normalizedToken.slice(2).padStart(64, "0")}`],
  });
  if (!launchLogs.length) reject("The token has no matching on-chain PonsFamily launch event.");
  const sourceToken = new Contract(token, tokenInterface, sourceProvider);
  const vault = new Contract(sourceVaultAddress, vaultInterface, sourceProvider);
  const [name, symbol, decimals, registeredMarketId, nonce] = await Promise.all([
    sourceToken.name(),
    sourceToken.symbol(),
    sourceToken.decimals(),
    vault.marketIdByToken(token),
    vault.attestationNonce(),
  ]);
  if (name !== launch.name || symbol !== launch.symbol || Number(decimals) !== listingDecimals) {
    reject("On-chain token metadata does not match the exact PonsFamily listing.");
  }
  if (!arithmosMarketName(name, symbol)) reject("The token name or symbol exceeds Arithmos market-token limits.");
  if (registeredMarketId !== `0x${"0".repeat(64)}`) reject("The Robinhood market is already registered.");
  const computedListingHash = hashPonsListing({
    token,
    factory,
    version,
    launchBlock: BigInt(launchBlock),
    name,
    symbol,
    decimals: Number(decimals),
  });
  if (computedListingHash.toLowerCase() !== listingHash.toLowerCase()) {
    reject("The submitted PonsFamily listing hash does not match independent verification.");
  }
  return registrationTypedData({
    sourceVaultAddress,
    token,
    creator,
    name,
    symbol,
    version,
    listingHash: computedListingHash,
    nonce,
    deadline,
  });
}

export { hashPonsListing, hashRobinhoodAllowlistListing };
