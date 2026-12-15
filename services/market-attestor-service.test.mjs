import assert from "node:assert/strict";
import test from "node:test";
import { Interface } from "ethers";
import {
  createMarketAttestorServer,
  readMarketAttestorConfig,
} from "./market-attestor-service.mjs";
import { hashPonsListing } from "./market-registration-attestation.mjs";

const API_TOKEN = "market-attestor-test-token-0123456789";
const ADDRESS = "0x0000000000000000000000000000000000000001";

function env(overrides = {}) {
  return {
    ARITHMOS_MARKET_ATTESTOR_API_TOKEN: API_TOKEN,
    ARITHMOS_MARKET_SOURCE_VAULT_ADDRESS: ADDRESS,
    ARITHMOS_MARKET_TOKEN_FACTORY_ADDRESS: ADDRESS,
    ARITHMOS_USER_VAULT_FACTORY_ADDRESS: ADDRESS,
    ARITHMOS_MARKET_GATEWAY_ADDRESS: ADDRESS,
    ARITHMOS_MARKET_ATTESTOR_ADDRESS: ADDRESS,
    ARITHMOS_ACTION: "run",
    HOST: "127.0.0.1",
    PORT: "0",
    ...overrides,
  };
}

test("market attestor configuration pins both public chain IDs and requires a private API token", () => {
  const config = readMarketAttestorConfig(env());
  assert.equal(config.sourceChainId, 4_663n);
  assert.equal(config.destinationChainId, 7_777_002n);
  assert.throws(
    () => readMarketAttestorConfig(env({ ARITHMOS_CHAIN_ID: "1" })),
    /chain IDs must be Robinhood 4663 and Arithmos 7777002/i,
  );
  assert.throws(
    () => readMarketAttestorConfig(env({ ARITHMOS_MARKET_ATTESTOR_API_TOKEN: "short" })),
    /private service token/i,
  );
});

test("market attestor accepts a typed signature request only with service authorization", async (t) => {
  let verificationCalls = 0;
  const config = readMarketAttestorConfig(env());
  const service = await createMarketAttestorServer({
    config,
    sourceProvider: {},
    destinationProvider: {},
    signer: {
      address: ADDRESS,
      signTypedData: async () => "0xattestation",
    },
    skipVolumeCheck: true,
    verifyConfiguration: async () => {},
    verifiers: {
      "deposit-credit": async ({ transactionHash, logIndex }) => {
        verificationCalls += 1;
        assert.equal(transactionHash, `0x${"ab".repeat(32)}`);
        assert.equal(logIndex, 3);
        return {
          domain: { name: "Arithmos Market Bridge Gateway", version: "1", chainId: 7_777_002, verifyingContract: ADDRESS },
          types: { CompleteDeposit: [{ name: "depositId", type: "bytes32" }] },
          value: { depositId: `0x${"cd".repeat(32)}` },
        };
      },
    },
    logger: { warn() {} },
  });
  t.after(() => service.close());
  await service.listen();
  const address = service.address();
  const url = `http://127.0.0.1:${address.port}/attest/deposit-credit`;
  const body = JSON.stringify({ transactionHash: `0x${"ab".repeat(32)}`, logIndex: 3 });

  const unauthorized = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
  assert.equal(unauthorized.status, 401);
  assert.equal(verificationCalls, 0);

  const authorized = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${API_TOKEN}`,
      "content-type": "application/json",
    },
    body,
  });
  assert.equal(authorized.status, 200);
  const payload = await authorized.json();
  assert.equal(payload.proofType, "deposit-credit");
  assert.equal(payload.attestor, ADDRESS);
  assert.equal(payload.signature, "0xattestation");
  assert.equal(verificationCalls, 1);
});

test("market attestor independently verifies and signs exact Pons market registration data", async (t) => {
  const token = "0x00000000000000000000000000000000000000a1";
  const creator = "0x00000000000000000000000000000000000000b2";
  const factory = "0xf4fc0cd27fc8ecf17e55ee4c3f7201897df3eb75";
  const listing = {
    address: token,
    factory,
    protocol: "v1",
    launchedBlock: 100,
    decimals: 18,
    name: "Test Market",
    symbol: "TST",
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
  const sourceProvider = {
    async getNetwork() { return { chainId: 4_663n }; },
    async getBlock() { return { number: 500, timestamp: Math.floor(Date.now() / 1000) }; },
    async getCode() { return "0x60006000"; },
    async getLogs() { return [{ blockNumber: 100 }]; },
    async call({ to, data }) {
      const iface = to.toLowerCase() === token.toLowerCase() ? tokenInterface : vaultInterface;
      const parsed = iface.parseTransaction({ data });
      if (parsed.name === "name") return tokenInterface.encodeFunctionResult("name", [listing.name]);
      if (parsed.name === "symbol") return tokenInterface.encodeFunctionResult("symbol", [listing.symbol]);
      if (parsed.name === "decimals") return tokenInterface.encodeFunctionResult("decimals", [18]);
      if (parsed.name === "attestationNonce") return vaultInterface.encodeFunctionResult("attestationNonce", [7n]);
      if (parsed.name === "marketIdByToken") {
        return vaultInterface.encodeFunctionResult("marketIdByToken", [`0x${"0".repeat(64)}`]);
      }
      throw new Error(`Unexpected call: ${parsed.name}`);
    },
  };
  const listingHash = hashPonsListing({
    token,
    factory,
    version: 1,
    launchBlock: 100n,
    name: listing.name,
    symbol: listing.symbol,
    decimals: 18,
  });
  const service = await createMarketAttestorServer({
    config: readMarketAttestorConfig(env()),
    sourceProvider,
    destinationProvider: {},
    signer: {
      address: ADDRESS,
      signTypedData: async (domain, types, value) => {
        assert.equal(domain.name, "Arithmos Robinhood Market Vault");
        assert.equal(value.listingHash, listingHash);
        assert.equal(value.nonce, 7n);
        assert.equal(types.RegisterMarket.length, 8);
        return "0xmarket-signature";
      },
    },
    skipVolumeCheck: true,
    verifyConfiguration: async () => {},
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ items: [listing] }),
    }),
    logger: { warn() {} },
  });
  t.after(() => service.close());
  await service.listen();
  const deadline = Math.floor(Date.now() / 1000) + 240;
  const response = await fetch(`http://127.0.0.1:${service.address().port}/attest/market-registration`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${API_TOKEN}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ token, creator, listingHash, deadline }),
  });
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.proofType, "market-registration");
  assert.equal(payload.value.token, token);
  assert.equal(payload.value.creator, creator);
  assert.equal(payload.signature, "0xmarket-signature");
});
