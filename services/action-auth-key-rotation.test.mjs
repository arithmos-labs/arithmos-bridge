import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ganache from "ganache";
import solc from "solc";
import {
  AbiCoder,
  BrowserProvider,
  ContractFactory,
  Wallet,
  keccak256,
  parseEther,
  toUtf8Bytes,
} from "ethers";
import {
  CryptoBytes,
  CryptoPublicKeyBytes,
  CryptoSecretKeyBytes,
  cryptoSignKeypair,
  cryptoSignSignature,
} from "@theqrl/mldsa87";
import {
  ACTION_AUTH_CONTEXT,
  ACTION_AUTH_DOMAIN_NAME,
  ACTION_AUTH_DOMAIN_VERSION,
  ACTION_AUTH_TYPES,
  DEFAULT_KEY_ROTATION_DELAY_SECONDS,
  createActionAuthIssuer,
  createKeyRotationStatusReader,
  evaluateKeyRotation,
  readRegisteredKeyHash,
} from "./action-auth-service.mjs";

const chainId = 7_777_002;
const DAY = 86_400;
const DELAY = DEFAULT_KEY_ROTATION_DELAY_SECONDS;
const registrationTypes = {
  RegisterMLDSAKey: [
    { name: "account", type: "address" },
    { name: "publicKeyHash", type: "bytes32" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
};

function wallet(byte) {
  return new Wallet(`0x${byte.repeat(64)}`);
}

function makeCredential(seedByte) {
  const publicKey = new Uint8Array(CryptoPublicKeyBytes);
  const secretKey = new Uint8Array(CryptoSecretKeyBytes);
  cryptoSignKeypair(new Uint8Array(32).fill(seedByte), publicKey, secretKey);
  return { publicKey, secretKey, publicKeyHash: keccak256(publicKey) };
}

async function buildRequest({ owner, credential, verifierAddress, validUntil }) {
  const actionHash = keccak256(toUtf8Bytes(`action-${Math.random()}`));
  const message = Buffer.from(actionHash.slice(2), "hex");
  const signature = new Uint8Array(CryptoBytes);
  cryptoSignSignature(signature, message, credential.secretKey, true, ACTION_AUTH_CONTEXT);
  const proofHash = keccak256(AbiCoder.defaultAbiCoder().encode(
    ["bytes32", "bytes32"],
    [credential.publicKeyHash, keccak256(signature)],
  ));
  const domain = {
    name: ACTION_AUTH_DOMAIN_NAME,
    version: ACTION_AUTH_DOMAIN_VERSION,
    chainId,
    verifyingContract: verifierAddress,
  };
  const walletSignature = await owner.signTypedData(domain, ACTION_AUTH_TYPES, {
    account: owner.address,
    actionHash,
    publicKeyHash: credential.publicKeyHash,
    proofHash,
    validUntil,
  });
  return {
    account: owner.address,
    actionHash,
    publicKey: `0x${Buffer.from(credential.publicKey).toString("hex")}`,
    mlDsaSignature: `0x${Buffer.from(signature).toString("hex")}`,
    walletSignature,
    validUntil,
  };
}

test("rotation policy: first keys pass, recent replacements wait out the delay", () => {
  const now = 1_800_000_000;
  assert.doesNotThrow(() => evaluateKeyRotation({ rotations: 0, lastRotationAt: null }, now));
  assert.doesNotThrow(() => evaluateKeyRotation({ rotations: 2, lastRotationAt: null }, now));
  assert.doesNotThrow(() => evaluateKeyRotation({ rotations: 1, lastRotationAt: now - DELAY }, now));
  assert.throws(
    () => evaluateKeyRotation({ rotations: 1, lastRotationAt: now - DAY }, now),
    error => error.statusCode === 422 && /replaced recently/.test(error.message),
  );
  assert.throws(
    () => evaluateKeyRotation({ rotations: 1, lastRotationAt: now - DELAY + 1 }, now),
    error => error.statusCode === 422,
  );
  assert.throws(() => evaluateKeyRotation(null, now), error => error.statusCode === 503);
  assert.throws(() => evaluateKeyRotation({ rotations: -1, lastRotationAt: null }, now), error => error.statusCode === 503);
});

test("issuer checks key history only after every signature is valid", async t => {
  const owner = wallet("3");
  const serviceSigner = wallet("4");
  const verifierAddress = "0x0000000000000000000000000000000000007777";
  const credential = makeCredential(5);
  t.after(() => credential.secretKey.fill(0));
  const now = Math.floor(Date.now() / 1000);
  const request = await buildRequest({ owner, credential, verifierAddress, validUntil: now + 60 });
  let lookups = 0;
  const issuerWith = status => createActionAuthIssuer({
    verifierAddress,
    signer: serviceSigner,
    getRegisteredKeyHash: async () => credential.publicKeyHash,
    getKeyRotationStatus: async () => {
      lookups += 1;
      if (status instanceof Error) throw status;
      return status;
    },
  });

  const ok = await issuerWith({ rotations: 0, lastRotationAt: null })(request);
  assert.equal(ok.publicKeyHash, credential.publicKeyHash);
  assert.equal(lookups, 1);

  await assert.rejects(
    issuerWith({ rotations: 1, lastRotationAt: now - DAY })(request),
    error => error.statusCode === 422 && /paused until/.test(error.message),
  );
  await assert.rejects(
    issuerWith(new Error("rpc down"))(request),
    error => error.statusCode === 503,
  );
  const allowedAfterDelay = await issuerWith({ rotations: 1, lastRotationAt: now - DELAY - 10 })(request);
  assert.equal(allowedAfterDelay.publicKeyHash, credential.publicKeyHash);

  lookups = 0;
  await assert.rejects(
    issuerWith({ rotations: 0, lastRotationAt: null })({ ...request, walletSignature: `0x${"00".repeat(65)}` }),
    /wallet signature is invalid/,
  );
  await assert.rejects(
    issuerWith({ rotations: 0, lastRotationAt: null })({ ...request, actionHash: `0x${"11".repeat(32)}` }),
    /ML-DSA proof is invalid/,
  );
  assert.equal(lookups, 0, "invalid requests must not reach the key-history lookup");
});

async function compileVerifier() {
  const sourcePath = fileURLToPath(new URL("../contracts/ArithmosActionVerifier.sol", import.meta.url));
  const input = {
    language: "Solidity",
    sources: { "ArithmosActionVerifier.sol": { content: await readFile(sourcePath, "utf8") } },
    settings: {
      optimizer: { enabled: true, runs: 500 },
      viaIR: true,
      evmVersion: "london",
      outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } },
    },
  };
  const output = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (output.errors ?? []).filter(entry => entry.severity === "error");
  if (errors.length) throw new Error(errors.map(entry => entry.formattedMessage).join("\n"));
  return output.contracts["ArithmosActionVerifier.sol"].ArithmosActionVerifier;
}

test("live verifier: a replaced ML-DSA key is refused for the delay, then accepted", async t => {
  const admin = wallet("1");
  const serviceSigner = wallet("2");
  const user = wallet("3");
  const chain = ganache.provider({
    chain: { chainId, hardfork: "london" },
    logging: { quiet: true },
    wallet: {
      accounts: [admin, user].map(account => ({
        secretKey: account.privateKey,
        balance: `0x${parseEther("100").toString(16)}`,
      })),
    },
  });
  t.after(() => chain.disconnect());
  const provider = new BrowserProvider(chain, chainId);
  const deployer = await provider.getSigner(admin.address);
  const artifact = await compileVerifier();
  const verifier = await new ContractFactory(artifact.abi, artifact.evm.bytecode.object, deployer)
    .deploy(admin.address, serviceSigner.address);
  await verifier.waitForDeployment();
  const verifierAddress = await verifier.getAddress();
  const domain = { name: ACTION_AUTH_DOMAIN_NAME, version: ACTION_AUTH_DOMAIN_VERSION, chainId, verifyingContract: verifierAddress };

  // Read the head block straight from the node: ethers briefly caches "latest".
  async function chainNow() {
    const block = await chain.request({ method: "eth_getBlockByNumber", params: ["latest", false] });
    return Number(block.timestamp);
  }
  async function register(credential) {
    const nonce = await verifier.keyNonces(user.address);
    const deadline = (await chainNow()) + 200;
    const signature = await user.signTypedData(domain, registrationTypes, {
      account: user.address,
      publicKeyHash: credential.publicKeyHash,
      nonce,
      deadline,
    });
    await (await verifier.registerPublicKey(user.address, credential.publicKeyHash, deadline, signature)).wait();
  }
  async function advance(seconds) {
    await chain.request({ method: "evm_increaseTime", params: [seconds] });
    await chain.request({ method: "evm_mine", params: [] });
  }

  let logCalls = 0;
  const countingProvider = new Proxy(provider, {
    get(target, property) {
      if (property === "getLogs") return filter => { logCalls += 1; return target.getLogs(filter); };
      const value = target[property];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  // A tiny log range forces several ranges, as the public RPC's 4096-block limit would.
  const readStatus = createKeyRotationStatusReader({ provider: countingProvider, verifierAddress, logRange: 2, concurrency: 2 });
  let issuerNow = 0;
  const issuer = createActionAuthIssuer({
    verifierAddress,
    signer: serviceSigner,
    getRegisteredKeyHash: account => readRegisteredKeyHash(provider, verifierAddress, account),
    getKeyRotationStatus: readStatus,
    now: () => issuerNow,
  });
  async function requestWith(credential) {
    issuerNow = await chainNow();
    return buildRequest({ owner: user, credential, verifierAddress, validUntil: issuerNow + 60 });
  }

  const original = makeCredential(7);
  const replacement = makeCredential(8);
  t.after(() => { original.secretKey.fill(0); replacement.secretKey.fill(0); });

  // 1. First registration: an ordinary user. One eth_call, no log scan, and the
  //    permit verifies on-chain exactly as before.
  await register(original);
  assert.deepEqual(await readStatus(user.address), { rotations: 0, lastRotationAt: null });
  assert.equal(logCalls, 0);
  const firstRequest = await requestWith(original);
  const firstPermit = await issuer(firstRequest);
  assert.equal(await verifier.verifyAction(user.address, firstRequest.actionHash, firstPermit.authorization), true);
  assert.equal(logCalls, 0, "an ordinary user never triggers a log scan");

  // 2. Wallet-only replacement (the attack path), then an immediate request:
  //    the replacement is seen at once and the permit is refused.
  await register(replacement);
  const rotatedAt = await chainNow();
  await assert.rejects(issuer(await requestWith(replacement)), error => error.statusCode === 422);
  const status = await readStatus(user.address);
  assert.equal(status.rotations, 1);
  assert.equal(status.lastRotationAt, rotatedAt);
  assert.ok(logCalls > 1, "the scan must cover several log ranges");
  // The old key no longer matches the on-chain registration either.
  await assert.rejects(issuer(await requestWith(original)), /does not match/);

  // 3. A cached account rescans only the blocks mined since its last check.
  await chain.request({ method: "evm_mine", params: [] });
  const callsBefore = logCalls;
  await readStatus(user.address);
  assert.ok(logCalls - callsBefore <= 1, "a cached account rescans only the new blocks");

  // 4. Once the delay has passed, the replacement key's permit verifies on-chain.
  //    A 3-second delay stands in for 7 days so the request clock stays real.
  const shortDelay = 3;
  const shortIssuer = createActionAuthIssuer({
    verifierAddress,
    signer: serviceSigner,
    getRegisteredKeyHash: account => readRegisteredKeyHash(provider, verifierAddress, account),
    getKeyRotationStatus: createKeyRotationStatusReader({ provider, verifierAddress, delaySeconds: shortDelay }),
    keyRotationDelaySeconds: shortDelay,
    now: () => issuerNow,
  });
  await assert.rejects(shortIssuer(await requestWith(replacement)), error => error.statusCode === 422);
  await new Promise(resolve => setTimeout(resolve, (shortDelay + 1) * 1000));
  await chain.request({ method: "evm_mine", params: [] });
  const unlockedRequest = await requestWith(replacement);
  const permit = await shortIssuer(unlockedRequest);
  assert.equal(await verifier.verifyAction(user.address, unlockedRequest.actionHash, permit.authorization), true);

  // 5. The 7-day rule against chain time: locked an hour before, open after.
  await advance(DELAY - 3_600);
  assert.throws(() => evaluateKeyRotation(status, rotatedAt + DELAY - 3_600), error => error.statusCode === 422);
  const later = await readStatus(user.address);
  assert.equal(later.lastRotationAt, rotatedAt, "the replacement is still inside the scanned window");
  const headTime = await chainNow();
  assert.throws(() => evaluateKeyRotation(later, headTime), error => error.statusCode === 422);
  await advance(3_601);
  assert.doesNotThrow(() => evaluateKeyRotation(later, rotatedAt + DELAY));
});

test("service config defaults to a 7-day rotation delay and rejects unsafe values", async () => {
  const { readActionAuthConfig } = await import("./action-auth-service.mjs");
  const base = {
    ARITHMOS_ACTION_AUTH_SIGNER_PRIVATE_KEY: "4".repeat(64),
    ARITHMOS_ACTION_AUTH_API_TOKEN: "a".repeat(40),
    ARITHMOS_ACTION_VERIFIER_ADDRESS: "0x0000000000000000000000000000000000007777",
  };
  assert.equal(readActionAuthConfig(base).keyRotationDelaySeconds, 7 * DAY);
  assert.equal(readActionAuthConfig({ ...base, ARITHMOS_ACTION_KEY_ROTATION_DELAY_SECONDS: String(14 * DAY) }).keyRotationDelaySeconds, 14 * DAY);
  for (const unsafe of ["0", "3600", String(31 * DAY), "abc"]) {
    assert.throws(() => readActionAuthConfig({ ...base, ARITHMOS_ACTION_KEY_ROTATION_DELAY_SECONDS: unsafe }), /between 1 and 30 days/);
  }
});
