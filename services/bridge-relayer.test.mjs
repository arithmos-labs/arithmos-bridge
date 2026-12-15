import assert from "node:assert/strict";
import { Wallet, verifyTypedData } from "ethers";
import test from "node:test";
import {
  collectQuorum,
  readBridgeRelayerConfig,
} from "./bridge-relayer-service.mjs";
import { RELEASE_TYPES } from "./bridge-proof-verifier.mjs";

const reserveAddress = "0x0000000000000000000000000000000000000650";
const sourceVaultAddress = "0x0000000000000000000000000000000000000463";

function relayerEnv(overrides = {}) {
  const base = {
    ARITHMOS_ROBINHOOD_RPC_URL: "https://rpc.mainnet.chain.robinhood.com",
    ARITHMOS_RPC_URL: "https://rpc.arithmos.fun",
    ARITHMOS_ROBINHOOD_CHAIN_ID: "4663",
    ARITHMOS_CHAIN_ID: "7777002",
    ARITHMOS_BRIDGE_SOURCE_VAULT_ADDRESS: sourceVaultAddress,
    ARITHMOS_BRIDGE_RESERVE_ADDRESS: reserveAddress,
    ARITHMOS_BRIDGE_RELAYER_ADDRESS: "0x0000000000000000000000000000000000000004",
    ARITHMOS_BRIDGE_CONFIRMATIONS: "12",
    ARITHMOS_ROBINHOOD_VAULT_START_BLOCK: "100",
    ARITHMOS_RESERVE_START_BLOCK: "0",
  };
  for (let index = 1; index <= 3; index += 1) {
    base[`ARITHMOS_BRIDGE_ATTESTOR_${index}_URL`] = `http://attestor-${index}.internal`;
    base[`ARITHMOS_BRIDGE_ATTESTOR_${index}_API_TOKEN`] = `attestor-token-${index}`.padEnd(40, "x");
  }
  return { ...base, ...overrides };
}

function sortedWallets(wallets) {
  return [...wallets].sort((left, right) =>
    BigInt(left.address.toLowerCase()) < BigInt(right.address.toLowerCase()) ? -1 : 1,
  );
}

test("relayer config requires the public Robinhood RPC, three attestors, and scan start blocks", () => {
  const config = readBridgeRelayerConfig(relayerEnv());
  assert.equal(config.sourceRpcUrl, "https://rpc.mainnet.chain.robinhood.com");
  assert.equal(config.sourceChainId, 4_663n);
  assert.equal(config.destinationChainId, 7_777_002n);
  assert.equal(config.confirmations, 12);
  assert.equal(config.sourceStartBlock, 100);
  assert.equal(config.destinationStartBlock, 0);
  assert.equal(config.attestors.length, 3);

  assert.throws(
    () => readBridgeRelayerConfig(relayerEnv({
      ARITHMOS_ROBINHOOD_RPC_URL: "https://rpc.mainnet.chain.robinhood.com/?api-key=private",
    })),
    /without embedded credentials or query strings/,
  );
  assert.throws(
    () => readBridgeRelayerConfig(relayerEnv({
      ARITHMOS_BRIDGE_ATTESTOR_3_URL: "http://attestor-1.internal",
    })),
    /distinct URLs/,
  );
  assert.throws(
    () => readBridgeRelayerConfig(relayerEnv({ ARITHMOS_CHAIN_ID: "4663" })),
    /must be Robinhood 4663 and Arithmos 7777002/,
  );
});

test("relayer accepts only matching authorized signatures and sorts the quorum", async () => {
  const signers = sortedWallets([
    new Wallet(`0x${"21".repeat(32)}`),
    new Wallet(`0x${"22".repeat(32)}`),
    new Wallet(`0x${"23".repeat(32)}`),
  ]);
  const unauthorized = new Wallet(`0x${"24".repeat(32)}`);
  const domain = {
    name: "Arithmos Bridge Reserve",
    version: "1",
    chainId: 7_777_002,
    verifyingContract: reserveAddress,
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
  const proof = { domain, types: RELEASE_TYPES, value };
  const services = [1, 2, 3].map((index) => ({
    url: `https://attestor-${index}.internal`,
    apiToken: "not-used-in-this-test",
  }));
  const contract = {
    getAttestors: async () => signers.map((wallet) => wallet.address),
    threshold: async () => 2n,
  };
  const signatures = await collectQuorum(
    proof,
    services,
    "/attest/deposit",
    value.sourceTxHash,
    5,
    contract,
    async (service) => {
      const index = Number(service.url.match(/attestor-(\d+)/)[1]) - 1;
      const signer = index === 1 ? unauthorized : signers[index];
      return {
        domain,
        types: RELEASE_TYPES,
        value,
        signature: await signer.signTypedData(domain, RELEASE_TYPES, value),
      };
    },
  );
  const recovered = signatures.map((signature) =>
    verifyTypedData(domain, RELEASE_TYPES, value, signature).toLowerCase(),
  );
  assert.deepEqual(recovered, recovered.slice().sort((left, right) =>
    BigInt(left) < BigInt(right) ? -1 : 1,
  ));
  assert.equal(recovered.length, 2);
  assert.equal(recovered.includes(unauthorized.address.toLowerCase()), false);

  await assert.rejects(
    collectQuorum(
      proof,
      services,
      "/attest/deposit",
      value.sourceTxHash,
      5,
      contract,
      async (service) => {
        const index = Number(service.url.match(/attestor-(\d+)/)[1]) - 1;
        const signer = index === 0 ? signers[0] : unauthorized;
        return {
          domain,
          types: RELEASE_TYPES,
          value,
          signature: await signer.signTypedData(domain, RELEASE_TYPES, value),
        };
      },
    ),
    /quorum unavailable/,
  );
});
