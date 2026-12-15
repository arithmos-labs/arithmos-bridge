import assert from "node:assert/strict";
import { Wallet, verifyTypedData } from "ethers";
import test from "node:test";
import {
  createBridgeAttestorServer,
  readBridgeAttestorConfig,
} from "./bridge-attestor-service.mjs";
import { RELEASE_TYPES } from "./bridge-proof-verifier.mjs";

const reserveAddress = "0x0000000000000000000000000000000000000650";
const sourceVaultAddress = "0x0000000000000000000000000000000000000463";

function configEnv(overrides = {}) {
  return {
    ARITHMOS_ROBINHOOD_RPC_URL: "https://rpc.mainnet.chain.robinhood.com",
    ARITHMOS_RPC_URL: "https://rpc.arithmos.fun",
    ARITHMOS_ROBINHOOD_CHAIN_ID: "4663",
    ARITHMOS_CHAIN_ID: "7777002",
    ARITHMOS_BRIDGE_SOURCE_VAULT_ADDRESS: sourceVaultAddress,
    ARITHMOS_BRIDGE_RESERVE_ADDRESS: reserveAddress,
    ARITHMOS_BRIDGE_ATTESTOR_ADDRESS: "0x0000000000000000000000000000000000000001",
    ARITHMOS_BRIDGE_API_TOKEN: "t".repeat(40),
    ARITHMOS_BRIDGE_CONFIRMATIONS: "12",
    ...overrides,
  };
}

test("attestor config defaults to the keyless official Robinhood RPC and pins both chain IDs", () => {
  const config = readBridgeAttestorConfig(configEnv());
  assert.equal(config.sourceRpcUrl, "https://rpc.mainnet.chain.robinhood.com");
  assert.equal(config.sourceChainId, 4_663n);
  assert.equal(config.destinationChainId, 7_777_002n);
  assert.equal(config.confirmations, 12);
  assert.throws(
    () => readBridgeAttestorConfig(configEnv({
      ARITHMOS_ROBINHOOD_RPC_URL: "https://rpc.mainnet.chain.robinhood.com/?api_key=secret",
    })),
    /without credentials or query parameters/,
  );
  assert.throws(
    () => readBridgeAttestorConfig(configEnv({ ARITHMOS_CHAIN_ID: "4663" })),
    /must be Robinhood 4663 and Arithmos 7777002/,
  );
});

test("attestor API requires authorization and signs only a verified transaction reference", async (t) => {
  const signer = new Wallet(`0x${"99".repeat(32)}`);
  const token = "private-service-token-".padEnd(40, "x");
  const config = {
    port: 0,
    host: "127.0.0.1",
    apiToken: token,
    attestorAddress: signer.address,
    sourceChainId: 4_663n,
    destinationChainId: 7_777_002n,
    sourceVaultAddress,
    reserveAddress,
    confirmations: 12,
  };
  const value = {
    entryId: `0x${"11".repeat(32)}`,
    sourceDepositId: `0x${"22".repeat(32)}`,
    sourceTxHash: `0x${"33".repeat(32)}`,
    logIndex: 5n,
    sourceBlockHash: `0x${"44".repeat(32)}`,
    sourceSender: "0x0000000000000000000000000000000000000002",
    recipient: "0x0000000000000000000000000000000000000003",
    amount: 1_000n,
    deadline: 1_900_000_000n,
  };
  const proof = {
    domain: {
      name: "Arithmos Bridge Reserve",
      version: "1",
      chainId: 7_777_002,
      verifyingContract: reserveAddress,
    },
    types: RELEASE_TYPES,
    value,
  };
  let proofChecks = 0;
  const { server } = await createBridgeAttestorServer({
    config,
    sourceProvider: {},
    destinationProvider: {},
    signer,
    verifyChains: async () => {},
    verifySigner: async () => {},
    verifyDeposit: async (args) => {
      assert.equal(args.sourceVaultAddress, sourceVaultAddress);
      assert.equal(args.reserveAddress, reserveAddress);
      assert.equal(args.requiredConfirmations, 12);
      assert.equal(args.transactionHash, `0x${"aa".repeat(32)}`);
      assert.equal(args.logIndex, 2);
      proofChecks += 1;
      return proof;
    },
    verifyReturn: async () => {
      throw new Error("return route should not be invoked");
    },
    logger: { warn() {} },
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const endpoint = `http://127.0.0.1:${address.port}`;

  const health = await fetch(`${endpoint}/healthz`);
  assert.equal(health.status, 200);

  const requestBody = {
    transactionHash: `0x${"aa".repeat(32)}`,
    logIndex: 2,
    arbitraryPayload: { recipient: "attacker-controlled" },
  };
  const unauthorized = await fetch(`${endpoint}/attest/deposit`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(requestBody),
  });
  assert.equal(unauthorized.status, 401);
  assert.equal(proofChecks, 0);

  const response = await fetch(`${endpoint}/attest/deposit`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(requestBody),
  });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(proofChecks, 1);
  assert.equal(result.value.recipient, value.recipient);
  assert.equal(
    verifyTypedData(result.domain, result.types, result.value, result.signature).toLowerCase(),
    signer.address.toLowerCase(),
  );

  const invalid = await fetch(`${endpoint}/attest/deposit`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ transactionHash: "not-a-hash", logIndex: -1 }),
  });
  assert.equal(invalid.status, 400);
  assert.equal(proofChecks, 1);
});
