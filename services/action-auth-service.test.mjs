import assert from "node:assert/strict";
import {
  AbiCoder,
  Wallet,
  keccak256,
  toUtf8Bytes,
} from "ethers";
import {
  CryptoBytes,
  CryptoPublicKeyBytes,
  CryptoSecretKeyBytes,
  cryptoSignKeypair,
  cryptoSignSignature,
} from "@theqrl/mldsa87";
import test from "node:test";
import {
  ACTION_AUTH_CONTEXT,
  ACTION_AUTH_DOMAIN_NAME,
  ACTION_AUTH_DOMAIN_VERSION,
  ACTION_AUTH_TYPES,
  createActionAuthIssuer,
  createActionAuthServer,
} from "./action-auth-service.mjs";

const chainId = 7_777_002;
const verifierAddress = "0x0000000000000000000000000000000000007777";
const apiToken = "a".repeat(40);
const owner = new Wallet(`0x${"3".repeat(64)}`);
const serviceSigner = new Wallet(`0x${"4".repeat(64)}`);
const context = {
  name: ACTION_AUTH_DOMAIN_NAME,
  version: ACTION_AUTH_DOMAIN_VERSION,
  chainId,
  verifyingContract: verifierAddress,
};

function makeMldsaCredential() {
  const publicKey = new Uint8Array(CryptoPublicKeyBytes);
  const secretKey = new Uint8Array(CryptoSecretKeyBytes);
  cryptoSignKeypair(new Uint8Array(32).fill(5), publicKey, secretKey);
  return { publicKey, secretKey };
}

function signAction(secretKey, actionHash) {
  const signature = new Uint8Array(CryptoBytes);
  const message = Uint8Array.from(
    actionHash.slice(2).match(/.{2}/g),
    byte => Number.parseInt(byte, 16),
  );
  cryptoSignSignature(signature, message, secretKey, true, ACTION_AUTH_CONTEXT);
  return signature;
}

async function makeValidRequest(t) {
  const credential = makeMldsaCredential();
  t.after(() => credential.secretKey.fill(0));
  const actionHash = keccak256(toUtf8Bytes("user-vault transfer action"));
  const publicKeyHash = keccak256(credential.publicKey);
  const signature = signAction(credential.secretKey, actionHash);
  const validUntil = Math.floor(Date.now() / 1000) + 60;
  const proofHash = keccak256(
    AbiCoder.defaultAbiCoder().encode(
      ["bytes32", "bytes32"],
      [publicKeyHash, keccak256(signature)],
    ),
  );
  const authorization = { account: owner.address, actionHash, publicKeyHash, proofHash, validUntil };
  const walletSignature = await owner.signTypedData(context, ACTION_AUTH_TYPES, authorization);
  const request = {
    account: owner.address,
    actionHash,
    publicKey: `0x${Buffer.from(credential.publicKey).toString("hex")}`,
    mlDsaSignature: `0x${Buffer.from(signature).toString("hex")}`,
    walletSignature,
    validUntil,
  };
  return { credential, request, publicKeyHash, proofHash, validUntil };
}

test("verifies ML-DSA and wallet signatures before issuing a chain-bound permit", async t => {
  const { request, publicKeyHash, proofHash, validUntil } = await makeValidRequest(t);
  const issuer = createActionAuthIssuer({
    verifierAddress,
    signer: serviceSigner,
    getRegisteredKeyHash: async () => publicKeyHash,
  });
  const result = await issuer(request);
  assert.equal(result.publicKeyHash, publicKeyHash);
  assert.equal(result.proofHash, proofHash);
  assert.equal(result.validUntil, validUntil);

  const decoded = AbiCoder.defaultAbiCoder().decode(
    ["bytes32", "bytes32", "uint64", "bytes", "bytes"],
    result.authorization,
  );
  assert.equal(decoded[0], publicKeyHash);
  assert.equal(decoded[1], proofHash);
  assert.equal(decoded[2], BigInt(validUntil));
  assert.equal(decoded[3], request.walletSignature);
  assert.notEqual(decoded[4], "0x");

  await assert.rejects(issuer({ ...request, password: "not allowed" }), /extra fields are rejected/);
  await assert.rejects(issuer({ ...request, actionHash: `0x${"00".repeat(32)}` }), /ML-DSA proof is invalid/);
  await assert.rejects(issuer({ ...request, walletSignature: `0x${"00".repeat(65)}` }), /wallet signature is invalid/);
  await assert.rejects(
    createActionAuthIssuer({
      verifierAddress,
      signer: serviceSigner,
      getRegisteredKeyHash: async () => `0x${"00".repeat(32)}`,
    })(request),
    /does not match the wallet's on-chain registration/,
  );
});

test("authorization endpoint requires an internal bearer token and rate-limits accounts", async t => {
  const server = createActionAuthServer({
    apiToken,
    issuer: async body => ({ issuedFor: body.account }),
  });
  t.after(() => server.close());
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const payload = { account: owner.address };

  const unauthorized = await fetch(`${baseUrl}/v1/authorize-action`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  assert.equal(unauthorized.status, 401);

  const health = await fetch(`${baseUrl}/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, chainId: "7777002" });

  for (let index = 0; index < 8; index += 1) {
    const response = await fetch(`${baseUrl}/v1/authorize-action`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    assert.equal(response.status, 200);
  }
  const limited = await fetch(`${baseUrl}/v1/authorize-action`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(payload),
  });
  assert.equal(limited.status, 429);
});
