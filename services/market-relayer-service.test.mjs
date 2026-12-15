import assert from "node:assert/strict";
import test from "node:test";
import { Interface, Wallet } from "ethers";
import { createMarketRelayer, readMarketRelayerConfig } from "./market-relayer-service.mjs";

const ADDRESS = "0x0000000000000000000000000000000000000001";

function env(overrides = {}) {
  return {
    ARITHMOS_MARKET_RELAYER_RECOVERY_TOKEN: "recovery-token-for-market-relayer-012345",
    ARITHMOS_MARKET_SOURCE_VAULT_ADDRESS: ADDRESS,
    ARITHMOS_MARKET_TOKEN_FACTORY_ADDRESS: ADDRESS,
    ARITHMOS_USER_VAULT_FACTORY_ADDRESS: ADDRESS,
    ARITHMOS_BACKING_VAULT_ADDRESS: ADDRESS,
    ARITHMOS_ACTION_VERIFIER_ADDRESS: ADDRESS,
    ARITHMOS_MARKET_GATEWAY_ADDRESS: ADDRESS,
    ARITHMOS_MARKET_RELAYER_ADDRESS: ADDRESS,
    ARITHMOS_MARKET_SOURCE_START_BLOCK: "100",
    ARITHMOS_MARKET_DESTINATION_START_BLOCK: "200",
    ARITHMOS_MARKET_ATTESTOR_1_URL: "https://attestor-1.example",
    ARITHMOS_MARKET_ATTESTOR_1_API_TOKEN: "attestor-one-token-that-is-long-enough",
    ARITHMOS_MARKET_ATTESTOR_2_URL: "https://attestor-2.example",
    ARITHMOS_MARKET_ATTESTOR_2_API_TOKEN: "attestor-two-token-that-is-long-enough",
    ARITHMOS_MARKET_ATTESTOR_3_URL: "https://attestor-3.example",
    ARITHMOS_MARKET_ATTESTOR_3_API_TOKEN: "attestor-three-token-that-is-long-enough",
    ...overrides,
  };
}

test("market relayer pins chain IDs and requires separate attestor endpoints plus persistent state paths", () => {
  const config = readMarketRelayerConfig(env());
  assert.equal(config.sourceChainId, 4_663n);
  assert.equal(config.destinationChainId, 7_777_002n);
  assert.equal(config.sourceStartBlock, 100);
  assert.equal(config.destinationStartBlock, 200);
  assert.equal(config.attestors.length, 3);
  assert.equal(config.userLedgerWritesEnabled, false);
  assert.equal(config.marketRegistrationEnabled, false);
  assert.throws(
    () => readMarketRelayerConfig(env({ ARITHMOS_CHAIN_ID: "1" })),
    /chain IDs must be Robinhood 4663 and Arithmos 7777002/i,
  );
  assert.throws(
    () => readMarketRelayerConfig(env({ ARITHMOS_MARKET_ATTESTOR_3_URL: "https://attestor-2.example" })),
    /distinct service URLs/i,
  );
  assert.throws(
    () => readMarketRelayerConfig(env({ ARITHMOS_MARKET_RELAYER_CURSOR_FILE: "/tmp/cursors.json" })),
    /persistent volume/i,
  );
});

test("market relayer enables User Ledger and faucet routes only with explicit gates and credentials", () => {
  const config = readMarketRelayerConfig(env({
    ARITHMOS_MARKET_USER_API_TOKEN: "test-only-market-user-api-token-with-32-characters",
    ARITHMOS_MARKET_USER_LEDGER_WRITES_ENABLED: "true",
    ARITHMOS_NATIVE_FAUCET_ADDRESS: ADDRESS,
  }));
  assert.equal(config.userLedgerWritesEnabled, true);
  assert.equal(config.userActionToken, "test-only-market-user-api-token-with-32-characters");
  assert.equal(config.nativeFaucetAddress, ADDRESS);
  assert.throws(
    () => readMarketRelayerConfig(env({ ARITHMOS_MARKET_USER_API_TOKEN: "short" })),
    /at least 32 characters/i,
  );
});

test("market relayer returns only two matching source-vault registration attestations", async (t) => {
  const attestors = [
    new Wallet(`0x${"11".repeat(32)}`),
    new Wallet(`0x${"22".repeat(32)}`),
    new Wallet(`0x${"33".repeat(32)}`),
  ];
  const apiToken = "market-registration-test-token-with-32-characters";
  const config = readMarketRelayerConfig(env({
    ARITHMOS_MARKET_USER_API_TOKEN: apiToken,
    ARITHMOS_MARKET_REGISTRATION_ENABLED: "true",
  }));
  config.port = 0;
  const sourceInterface = new Interface([
    "function threshold() view returns (uint8)",
    "function getAttestors() view returns (address[])",
  ]);
  const sourceProvider = {
    async getNetwork() { return { chainId: 4_663n }; },
    async call({ data }) {
      const parsed = sourceInterface.parseTransaction({ data });
      return parsed.name === "threshold"
        ? sourceInterface.encodeFunctionResult("threshold", [2])
        : sourceInterface.encodeFunctionResult("getAttestors", [attestors.map(item => item.address)]);
    },
    destroy() {},
  };
  const destinationProvider = {
    async getNetwork() { return { chainId: 7_777_002n }; },
    destroy() {},
  };
  const domain = {
    name: "Arithmos Robinhood Market Vault",
    version: "1",
    chainId: 4_663,
    verifyingContract: ADDRESS,
  };
  const types = {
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
  let requestBody;
  const fetchImpl = async (_url, options) => {
    requestBody = JSON.parse(options.body);
    const value = {
      token: requestBody.token,
      creator: requestBody.creator,
      nameHash: `0x${"aa".repeat(32)}`,
      symbolHash: `0x${"bb".repeat(32)}`,
      ponsVersion: 1,
      listingHash: requestBody.listingHash,
      nonce: "7",
      deadline: String(requestBody.deadline),
    };
    const signerIndex = _url.includes("attestor-3") ? 2 : _url.includes("attestor-2") ? 1 : 0;
    const signature = await attestors[signerIndex].signTypedData(domain, types, value);
    return {
      ok: true,
      arrayBuffer: async () => Buffer.from(JSON.stringify({
        proofType: "market-registration",
        domain,
        types,
        value,
        signature,
      })),
    };
  };
  const service = await createMarketRelayer({
    config,
    sourceProvider,
    destinationProvider,
    wallet: { connect() { return this; } },
    skipVolumeCheck: true,
    loadState: async () => ({
      sourceNextBlock: 100,
      destinationNextBlock: 200,
      sourceEvents: [],
      destinationEvents: [],
      recoveryEvents: [],
    }),
    saveState: async () => {},
    fetchImpl,
  });
  t.after(() => service.close());
  await new Promise(resolve => service.server.listen(0, "127.0.0.1", resolve));
  const body = {
    token: "0x00000000000000000000000000000000000000a1",
    creator: "0x00000000000000000000000000000000000000b2",
    listingHash: `0x${"cc".repeat(32)}`,
    deadline: Math.floor(Date.now() / 1000) + 240,
  };
  const response = await fetch(`http://127.0.0.1:${service.address().port}/transactions/market-registration-attestations`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  assert.equal(result.status, "attested");
  assert.equal(result.signatures.length, 2);
  assert.equal(result.nonce, "7");
  assert.equal(requestBody.token.toLowerCase(), body.token.toLowerCase());
  assert.deepEqual(result.signers, attestors.slice(0, 2).map(item => item.address).sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())));
});
