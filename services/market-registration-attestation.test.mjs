import assert from "node:assert/strict";
import test from "node:test";
import { Interface } from "ethers";
import {
  hashPonsListing,
  verifyMarketRegistrationRequest,
} from "./market-registration-attestation.mjs";

const TOKEN = "0x00000000000000000000000000000000000000a1";
const CREATOR = "0x00000000000000000000000000000000000000b2";
const FACTORY = "0xf4fc0cd27fc8ecf17e55ee4c3f7201897df3eb75";
const SOURCE_VAULT = "0x00000000000000000000000000000000000000c3";
const tokenInterface = new Interface([
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
]);
const vaultInterface = new Interface([
  "function attestationNonce() view returns (uint256)",
  "function marketIdByToken(address) view returns (bytes32)",
]);
const listing = {
  address: TOKEN,
  factory: FACTORY,
  protocol: "v1",
  launchedBlock: 100,
  decimals: 18,
  name: "Test Market",
  symbol: "TST",
};

function createProvider({ registeredMarket = false, metadataName = listing.name } = {}) {
  return {
    async getNetwork() { return { chainId: 4_663n }; },
    async getBlock() { return { number: 500, timestamp: Math.floor(Date.now() / 1000) }; },
    async getCode() { return "0x60006000"; },
    async getLogs() { return [{ blockNumber: 100 }]; },
    async call({ to, data }) {
      const normalized = to.toLowerCase();
      const targetInterface = normalized === TOKEN.toLowerCase() ? tokenInterface : vaultInterface;
      const parsed = targetInterface.parseTransaction({ data });
      if (parsed.name === "name") return tokenInterface.encodeFunctionResult("name", [metadataName]);
      if (parsed.name === "symbol") return tokenInterface.encodeFunctionResult("symbol", [listing.symbol]);
      if (parsed.name === "decimals") return tokenInterface.encodeFunctionResult("decimals", [18]);
      if (parsed.name === "marketIdByToken") {
        return vaultInterface.encodeFunctionResult("marketIdByToken", [
          registeredMarket ? `0x${"1".repeat(64)}` : `0x${"0".repeat(64)}`,
        ]);
      }
      if (parsed.name === "attestationNonce") return vaultInterface.encodeFunctionResult("attestationNonce", [7n]);
      throw new Error(`Unexpected contract call: ${parsed.name}`);
    },
  };
}

function fetchListing(overrides = {}) {
  return async () => ({
    ok: true,
    json: async () => ({ items: [{ ...listing, ...overrides }] }),
  });
}

test("registration attestation binds the exact Pons listing and source-vault nonce", async () => {
  const listingHash = hashPonsListing({
    token: TOKEN,
    factory: FACTORY,
    version: 1,
    launchBlock: 100n,
    name: listing.name,
    symbol: listing.symbol,
    decimals: 18,
  });
  const result = await verifyMarketRegistrationRequest({
    sourceProvider: createProvider(),
    sourceVaultAddress: SOURCE_VAULT,
    token: TOKEN,
    creator: CREATOR,
    listingHash,
    deadline: Math.floor(Date.now() / 1000) + 240,
    fetchImpl: fetchListing(),
  });
  assert.equal(result.domain.chainId, 4663);
  assert.equal(result.domain.verifyingContract, SOURCE_VAULT);
  assert.equal(result.value.nonce, 7n);
  assert.equal(result.value.ponsVersion, 1);
  assert.equal(result.value.listingHash, listingHash);
});

test("registration attestor rejects mismatched listings, metadata, and duplicates", async () => {
  const listingHash = hashPonsListing({
    token: TOKEN,
    factory: FACTORY,
    version: 1,
    launchBlock: 100n,
    name: listing.name,
    symbol: listing.symbol,
    decimals: 18,
  });
  const common = {
    sourceVaultAddress: SOURCE_VAULT,
    token: TOKEN,
    creator: CREATOR,
    listingHash,
    deadline: Math.floor(Date.now() / 1000) + 240,
  };
  await assert.rejects(
    verifyMarketRegistrationRequest({
      ...common,
      sourceProvider: createProvider(),
      listingHash: `0x${"f".repeat(64)}`,
      fetchImpl: fetchListing(),
    }),
    /listing hash/i,
  );
  await assert.rejects(
    verifyMarketRegistrationRequest({
      ...common,
      sourceProvider: createProvider({ metadataName: "Different Name" }),
      fetchImpl: fetchListing(),
    }),
    /metadata/i,
  );
  await assert.rejects(
    verifyMarketRegistrationRequest({
      ...common,
      sourceProvider: createProvider({ registeredMarket: true }),
      fetchImpl: fetchListing(),
    }),
    /already registered/i,
  );
});

const AAPL = "0xaF3D76f1834A1d425780943C99Ea8A608f8a93f9";

function createAllowlistProvider({ symbol = "AAPL", decimals = 18, name = "Apple • Robinhood Token" } = {}) {
  return {
    async getNetwork() { return { chainId: 4_663n }; },
    async getCode() { return "0x60006000"; },
    async call({ to, data }) {
      const isToken = to.toLowerCase() === AAPL.toLowerCase();
      const parsed = (isToken ? tokenInterface : vaultInterface).parseTransaction({ data });
      if (parsed.name === "name") return tokenInterface.encodeFunctionResult("name", [name]);
      if (parsed.name === "symbol") return tokenInterface.encodeFunctionResult("symbol", [symbol]);
      if (parsed.name === "decimals") return tokenInterface.encodeFunctionResult("decimals", [decimals]);
      if (parsed.name === "marketIdByToken") return vaultInterface.encodeFunctionResult("marketIdByToken", [`0x${"0".repeat(64)}`]);
      if (parsed.name === "attestationNonce") return vaultInterface.encodeFunctionResult("attestationNonce", [3n]);
      throw new Error(`Unexpected contract call: ${parsed.name}`);
    },
  };
}

const noPonsFetch = async () => { throw new Error("Allowlisted assets must not query PonsFamily."); };

test("allowlisted Robinhood stock registers without a PonsFamily listing", async () => {
  const { hashRobinhoodAllowlistListing } = await import("./market-registration-attestation.mjs");
  const listingHash = hashRobinhoodAllowlistListing({ token: AAPL, name: "Apple • Robinhood Token", symbol: "AAPL", decimals: 18 });
  const result = await verifyMarketRegistrationRequest({
    sourceProvider: createAllowlistProvider(),
    sourceVaultAddress: SOURCE_VAULT,
    token: AAPL,
    creator: CREATOR,
    listingHash,
    deadline: Math.floor(Date.now() / 1000) + 240,
    fetchImpl: noPonsFetch,
  });
  assert.equal(result.value.ponsVersion, 1);
  assert.equal(result.value.listingHash, listingHash);
  assert.equal(result.value.nonce, 3n);
});

test("allowlisted asset is refused when on-chain symbol or decimals differ", async () => {
  const { hashRobinhoodAllowlistListing } = await import("./market-registration-attestation.mjs");
  const base = {
    sourceVaultAddress: SOURCE_VAULT,
    token: AAPL,
    creator: CREATOR,
    deadline: Math.floor(Date.now() / 1000) + 240,
    fetchImpl: noPonsFetch,
  };
  await assert.rejects(verifyMarketRegistrationRequest({
    ...base,
    sourceProvider: createAllowlistProvider({ symbol: "FAKE" }),
    listingHash: hashRobinhoodAllowlistListing({ token: AAPL, name: "Apple • Robinhood Token", symbol: "FAKE", decimals: 18 }),
  }), /symbol does not match/);
  await assert.rejects(verifyMarketRegistrationRequest({
    ...base,
    sourceProvider: createAllowlistProvider({ decimals: 6 }),
    listingHash: hashRobinhoodAllowlistListing({ token: AAPL, name: "Apple • Robinhood Token", symbol: "AAPL", decimals: 6 }),
  }), /18-decimal/);
});

const USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
const WRAPPER = "0x00000000000000000000000000000000000000d4";
const WRAPPER_FACTORY = "0x00000000000000000000000000000000000000e5";
const wrapperFactoryIface = new Interface([
  "function underlyingOf(address) view returns (address)",
  "function wrapperOf(address) view returns (address)",
]);
const wrapperIface = new Interface([
  "function underlying() view returns (address)",
  "function factory() view returns (address)",
  "function underlyingDecimals() view returns (uint8)",
  "function scale() view returns (uint256)",
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
]);

function createWrapperProvider({ underlying = USDG, registered = WRAPPER, scale = 10n ** 12n, wrapperName = "Arithmos USDG", wrapperSymbol = "arithmUSDG" } = {}) {
  return {
    async getNetwork() { return { chainId: 4_663n }; },
    async getCode() { return "0x60006000"; },
    async call({ to, data }) {
      const target = to.toLowerCase();
      if (target === WRAPPER_FACTORY.toLowerCase()) {
        const parsed = wrapperFactoryIface.parseTransaction({ data });
        if (parsed.name === "underlyingOf") {
          const known = parsed.args[0].toLowerCase() === WRAPPER.toLowerCase();
          return wrapperFactoryIface.encodeFunctionResult("underlyingOf", [known ? underlying : `0x${"0".repeat(40)}`]);
        }
        return wrapperFactoryIface.encodeFunctionResult("wrapperOf", [registered]);
      }
      if (target === WRAPPER.toLowerCase()) {
        const parsed = wrapperIface.parseTransaction({ data });
        const values = {
          underlying: [underlying],
          factory: [WRAPPER_FACTORY],
          underlyingDecimals: [6],
          scale: [scale],
          name: [wrapperName],
          symbol: [wrapperSymbol],
          decimals: [18],
        };
        return wrapperIface.encodeFunctionResult(parsed.name, values[parsed.name]);
      }
      const parsed = vaultInterface.parseTransaction({ data });
      if (parsed.name === "marketIdByToken") return vaultInterface.encodeFunctionResult("marketIdByToken", [`0x${"0".repeat(64)}`]);
      return vaultInterface.encodeFunctionResult("attestationNonce", [9n]);
    },
  };
}

test("factory-created wrapper of an allowlisted <18-decimal token registers as an allowlist market", async () => {
  const { hashRobinhoodAllowlistListing } = await import("./market-registration-attestation.mjs");
  const listingHash = hashRobinhoodAllowlistListing({ token: WRAPPER, name: "Arithmos USDG", symbol: "arithmUSDG", decimals: 18 });
  const base = {
    sourceVaultAddress: SOURCE_VAULT,
    token: WRAPPER,
    creator: CREATOR,
    listingHash,
    deadline: Math.floor(Date.now() / 1000) + 240,
    fetchImpl: noPonsFetch,
    wrapperFactoryAddress: WRAPPER_FACTORY,
  };
  const result = await verifyMarketRegistrationRequest({ ...base, sourceProvider: createWrapperProvider() });
  assert.equal(result.value.token, WRAPPER);
  assert.equal(result.value.ponsVersion, 1);
  assert.equal(result.value.nonce, 9n);

  await assert.rejects(verifyMarketRegistrationRequest({
    ...base,
    sourceProvider: createWrapperProvider({ underlying: "0x00000000000000000000000000000000000000f6" }),
  }), /not on the Robinhood allowlist/);
  await assert.rejects(verifyMarketRegistrationRequest({
    ...base,
    sourceProvider: createWrapperProvider({ registered: "0x00000000000000000000000000000000000000f7" }),
  }), /does not match its factory record/);
  await assert.rejects(verifyMarketRegistrationRequest({
    ...base,
    sourceProvider: createWrapperProvider({ scale: 10n ** 6n }),
  }), /does not match its factory record/);
  // A wrapper that copies the underlying name and symbol (the old, scam-looking style) is refused.
  await assert.rejects(verifyMarketRegistrationRequest({
    ...base,
    sourceProvider: createWrapperProvider({ wrapperName: "Global Dollar", wrapperSymbol: "USDG" }),
  }), /symbol does not match/);
});
