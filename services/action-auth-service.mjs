import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";
import {
  AbiCoder,
  Interface,
  Wallet,
  getAddress,
  isAddress,
  keccak256,
  verifyTypedData,
  zeroPadValue,
} from "ethers";
import {
  CryptoBytes,
  CryptoPublicKeyBytes,
  cryptoSignVerify,
  validatePublicKey,
} from "@theqrl/mldsa87";
import { createMarketRpcProvider } from "./market-rpc-provider.mjs";
import { domainVersions } from "./system-b-contract-version.mjs";

export const ARITHMOS_ACTION_CHAIN_ID = 7_777_002n;
export const ACTION_AUTH_DOMAIN_NAME = "Arithmos Action Verifier";
// "1" for the V2 contracts, "3" for V3 (ARITHMOS_MARKETS_CONTRACT_VERSION).
export const ACTION_AUTH_DOMAIN_VERSION = domainVersions().actionVerifier;
export const ACTION_AUTH_CONTEXT = new TextEncoder().encode("ARITHMOS_ACTION_V1");
export const ACTION_AUTH_TYPES = {
  ActionAuthorization: [
    { name: "account", type: "address" },
    { name: "actionHash", type: "bytes32" },
    { name: "publicKeyHash", type: "bytes32" },
    { name: "proofHash", type: "bytes32" },
    { name: "validUntil", type: "uint64" },
  ],
};
export const ACTION_AUTH_ABI = [
  "function registeredKeyHash(address account) view returns (bytes32)",
  "function keyNonces(address account) view returns (uint256)",
  "event PublicKeyRegistered(address indexed account, bytes32 indexed publicKeyHash, uint256 nonce)",
];

// A replaced ML-DSA key can be registered with a wallet signature alone, so a
// stolen wallet key could swap in an attacker's ML-DSA key. The service
// therefore refuses permits for this long after any key replacement.
export const DEFAULT_KEY_ROTATION_DELAY_SECONDS = 7 * 24 * 60 * 60;
const ARITHMOS_BLOCK_SECONDS = 2;
const KEY_HISTORY_LOG_RANGE = 4_000;
const KEY_HISTORY_CONCURRENCY = 6;

const MAX_BODY_BYTES = 24 * 1024;
const MAX_PERMIT_TTL_SECONDS = 90;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 8;
const registeredKeyInterface = new Interface(ACTION_AUTH_ABI);
const keyRegisteredTopic = registeredKeyInterface.getEvent("PublicKeyRegistered").topicHash;
const abiCoder = AbiCoder.defaultAbiCoder();

function fail(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

function normalizeHex(value, byteLength, label) {
  if (
    typeof value !== "string"
      || value.length !== 2 + byteLength * 2
      || !new RegExp(`^0x[0-9a-fA-F]{${byteLength * 2}}$`).test(value)
  ) throw fail(`${label} has an invalid format.`);
  return value;
}

function normalizeSignature(value, label) {
  return normalizeHex(value, 65, label);
}

function readTypedDataDomain(verifierAddress) {
  return {
    name: ACTION_AUTH_DOMAIN_NAME,
    version: ACTION_AUTH_DOMAIN_VERSION,
    chainId: Number(ARITHMOS_ACTION_CHAIN_ID),
    verifyingContract: verifierAddress,
  };
}

function readActionAuthorization(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw fail("Request must be a JSON object.");
  const allowedFields = new Set([
    "account",
    "actionHash",
    "publicKey",
    "mlDsaSignature",
    "walletSignature",
    "validUntil",
  ]);
  if (Object.keys(value).some(field => !allowedFields.has(field))) {
    throw fail("Only public proof data and signatures are accepted; secrets and extra fields are rejected.");
  }
  if (!isAddress(value.account)) throw fail("account must be a valid EVM address.");
  const account = getAddress(value.account);
  const actionHash = normalizeHex(value.actionHash, 32, "actionHash");
  const publicKey = normalizeHex(value.publicKey, CryptoPublicKeyBytes, "publicKey");
  const signature = normalizeHex(value.mlDsaSignature, CryptoBytes, "mlDsaSignature");
  const walletSignature = normalizeSignature(value.walletSignature, "walletSignature");
  const validUntil = Number(value.validUntil);
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(validUntil) || validUntil < now || validUntil > now + MAX_PERMIT_TTL_SECONDS) {
    throw fail("Authorization expiry is outside the allowed window.");
  }
  return { account, actionHash, publicKey, signature, walletSignature, validUntil };
}

function makeProofHash(publicKey, signature) {
  const publicKeyHash = keccak256(publicKey);
  const signatureHash = keccak256(signature);
  return keccak256(abiCoder.encode(["bytes32", "bytes32"], [publicKeyHash, signatureHash]));
}

function formatUtc(seconds) {
  return new Date(seconds * 1000).toISOString().replace(".000Z", "Z").replace("T", " ");
}

/**
 * Decides whether the currently registered key may be used. `status` comes
 * from readKeyRotationStatus: `rotations` is the number of key replacements
 * ever made (keyNonces - 1) and `lastRotationAt` the time of the most recent
 * replacement inside the delay window, or null when none falls inside it.
 */
export function evaluateKeyRotation(status, nowSeconds, delaySeconds = DEFAULT_KEY_ROTATION_DELAY_SECONDS) {
  if (!status || !Number.isSafeInteger(status.rotations) || status.rotations < 0) {
    throw fail("The Ledger key history could not be checked. Try again shortly.", 503);
  }
  if (status.rotations === 0 || status.lastRotationAt === null) return;
  const unlockAt = status.lastRotationAt + delaySeconds;
  if (nowSeconds < unlockAt) {
    throw fail(
      `This Ledger's ML-DSA key was replaced recently. For your safety, transfers and unshields are paused until ${formatUtc(unlockAt)} UTC.`,
      422,
    );
  }
}

export function createActionAuthIssuer({
  verifierAddress,
  signer,
  getRegisteredKeyHash,
  getKeyRotationStatus = null,
  keyRotationDelaySeconds = DEFAULT_KEY_ROTATION_DELAY_SECONDS,
  now = () => Math.floor(Date.now() / 1000),
}) {
  if (!isAddress(verifierAddress)) throw new Error("Action verifier address is invalid.");
  if (!signer || typeof signer.signTypedData !== "function") {
    throw new Error("Action authorization signer is not configured.");
  }
  if (typeof getRegisteredKeyHash !== "function") {
    throw new Error("Registered-key lookup is not configured.");
  }
  if (getKeyRotationStatus !== null && typeof getKeyRotationStatus !== "function") {
    throw new Error("Key-rotation lookup is invalid.");
  }
  if (!Number.isSafeInteger(keyRotationDelaySeconds) || keyRotationDelaySeconds < 0) {
    throw new Error("Key-rotation delay is invalid.");
  }
  const normalizedVerifierAddress = getAddress(verifierAddress);
  const domain = readTypedDataDomain(normalizedVerifierAddress);

  return async function issueActionAuthorization(rawRequest) {
    const request = readActionAuthorization(rawRequest);
    const publicKey = Buffer.from(request.publicKey.slice(2), "hex");
    const signature = Buffer.from(request.signature.slice(2), "hex");
    const keyValidation = validatePublicKey(publicKey);
    if (!keyValidation.ok) throw fail("The registered ML-DSA public key is invalid.", 401);

    const publicKeyHash = keccak256(publicKey);
    const registeredKeyHash = await getRegisteredKeyHash(request.account);
    if (registeredKeyHash.toLowerCase() !== publicKeyHash.toLowerCase()) {
      throw fail("The ML-DSA public key does not match the wallet's on-chain registration.", 401);
    }

    const validUntil = Number(request.validUntil);
    const currentTime = Number(now());
    if (
      !Number.isSafeInteger(currentTime)
        || validUntil < currentTime
        || validUntil > currentTime + MAX_PERMIT_TTL_SECONDS
    ) throw fail("Authorization expiry is outside the allowed window.");

    const actionBytes = Buffer.from(request.actionHash.slice(2), "hex");
    const signatureIsValid = cryptoSignVerify(
      signature,
      actionBytes,
      publicKey,
      ACTION_AUTH_CONTEXT,
    );
    if (!signatureIsValid) throw fail("The ML-DSA proof is invalid.", 401);

    const proofHash = makeProofHash(publicKey, signature);
    const authorization = {
      account: request.account,
      actionHash: request.actionHash,
      publicKeyHash,
      proofHash,
      validUntil,
    };
    let recovered;
    try {
      recovered = getAddress(verifyTypedData(
        domain,
        ACTION_AUTH_TYPES,
        authorization,
        request.walletSignature,
      ));
    } catch {
      throw fail("The wallet signature is invalid.", 401);
    }
    if (recovered !== request.account) throw fail("The wallet signature is invalid.", 401);

    // Checked last, after every signature, so invalid requests never trigger
    // the key-history lookup.
    if (getKeyRotationStatus) {
      let rotationStatus;
      try {
        rotationStatus = await getKeyRotationStatus(request.account);
      } catch {
        throw fail("The Ledger key history could not be checked. Try again shortly.", 503);
      }
      evaluateKeyRotation(rotationStatus, currentTime, keyRotationDelaySeconds);
    }

    const serviceSignature = await signer.signTypedData(domain, ACTION_AUTH_TYPES, authorization);
    const encodedAuthorization = abiCoder.encode(
      ["bytes32", "bytes32", "uint64", "bytes", "bytes"],
      [
        publicKeyHash,
        proofHash,
        validUntil,
        request.walletSignature,
        serviceSignature,
      ],
    );
    return {
      authorization: encodedAuthorization,
      publicKeyHash,
      proofHash,
      validUntil,
    };
  };
}

export async function readRegisteredKeyHash(provider, verifierAddress, account) {
  const callData = registeredKeyInterface.encodeFunctionData("registeredKeyHash", [account]);
  const raw = await provider.call({ to: verifierAddress, data: callData });
  const [keyHash] = registeredKeyInterface.decodeFunctionResult("registeredKeyHash", raw);
  return keyHash;
}

export async function readKeyNonce(provider, verifierAddress, account, blockTag = "latest") {
  const callData = registeredKeyInterface.encodeFunctionData("keyNonces", [account]);
  const raw = await provider.call({ to: verifierAddress, data: callData, blockTag });
  const [nonce] = registeredKeyInterface.decodeFunctionResult("keyNonces", raw);
  return nonce;
}

/**
 * Returns `{ rotations, lastRotationAt }` for `account`.
 *
 * A wallet that registered its key once (keyNonces = 1) needs a single
 * eth_call. Only after a replacement does the lookup scan PublicKeyRegistered
 * logs, and only over the delay window, in ranges small enough for the public
 * RPC. Results are cached per account and extended incrementally.
 */
export function createKeyRotationStatusReader({
  provider,
  verifierAddress,
  delaySeconds = DEFAULT_KEY_ROTATION_DELAY_SECONDS,
  logRange = KEY_HISTORY_LOG_RANGE,
  concurrency = KEY_HISTORY_CONCURRENCY,
  blockSeconds = ARITHMOS_BLOCK_SECONDS,
}) {
  const verifier = getAddress(verifierAddress);
  const cache = new Map();
  const blockTimes = new Map();

  async function blockTimestamp(blockNumber) {
    if (blockTimes.has(blockNumber)) return blockTimes.get(blockNumber);
    const block = await provider.getBlock(blockNumber);
    if (!block) throw new Error(`Block ${blockNumber} is unavailable.`);
    if (blockTimes.size > 5_000) blockTimes.clear();
    blockTimes.set(blockNumber, block.timestamp);
    return block.timestamp;
  }

  async function scan(account, fromBlock, toBlock) {
    const ranges = [];
    for (let start = fromBlock; start <= toBlock; start += logRange) {
      ranges.push([start, Math.min(start + logRange - 1, toBlock)]);
    }
    const accountTopic = zeroPadValue(account, 32);
    const found = [];
    for (let index = 0; index < ranges.length; index += concurrency) {
      const batch = ranges.slice(index, index + concurrency);
      const results = await Promise.all(batch.map(([start, end]) => provider.getLogs({
        address: verifier,
        topics: [keyRegisteredTopic, accountTopic],
        fromBlock: start,
        toBlock: end,
      })));
      for (const logs of results) found.push(...logs);
    }
    let latest = null;
    for (const log of found) {
      const parsed = registeredKeyInterface.parseLog(log);
      // nonce 0 is the first registration, not a replacement.
      if (!parsed || parsed.args.nonce === 0n) continue;
      if (!latest || log.blockNumber > latest.blockNumber) latest = log;
    }
    return latest ? await blockTimestamp(latest.blockNumber) : null;
  }

  return async function readKeyRotationStatus(account) {
    const owner = getAddress(account);
    // One snapshot block for the nonce and the logs. eth_blockNumber is sent
    // directly because ethers caches getBlockNumber(), and a stale head could
    // miss a replacement mined a moment ago.
    const latestBlock = Number(await provider.send("eth_blockNumber", []));
    if (!Number.isSafeInteger(latestBlock) || latestBlock < 0) throw new Error("Invalid head block.");
    const nonce = await readKeyNonce(provider, verifier, owner, latestBlock);
    if (nonce <= 1n) return { rotations: 0, lastRotationAt: null };

    const windowBlocks = Math.ceil((delaySeconds / blockSeconds) * 1.25);
    const windowStart = Math.max(0, latestBlock - windowBlocks);
    const cached = cache.get(owner);
    const reuse = cached && cached.nonce === nonce && cached.scannedTo >= windowStart;
    const fromBlock = reuse ? cached.scannedTo + 1 : windowStart;
    let lastRotationAt = reuse ? cached.lastRotationAt : null;
    if (fromBlock <= latestBlock) {
      const found = await scan(owner, fromBlock, latestBlock);
      if (found !== null && (lastRotationAt === null || found > lastRotationAt)) lastRotationAt = found;
    }
    if (cache.size > 10_000) cache.clear();
    cache.set(owner, { nonce, scannedTo: latestBlock, lastRotationAt });
    return { rotations: Number(nonce - 1n), lastRotationAt };
  };
}

export function readActionAuthConfig(env = process.env) {
  const privateKey = env.ARITHMOS_ACTION_AUTH_SIGNER_PRIVATE_KEY || "";
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(privateKey)) {
    throw new Error("ARITHMOS_ACTION_AUTH_SIGNER_PRIVATE_KEY must contain a 32-byte signing key.");
  }
  const apiToken = env.ARITHMOS_ACTION_AUTH_API_TOKEN || "";
  if (!/^[\x21-\x7e]{32,}$/.test(apiToken)) {
    throw new Error("ARITHMOS_ACTION_AUTH_API_TOKEN must be at least 32 printable characters.");
  }
  const verifierAddress = env.ARITHMOS_ACTION_VERIFIER_ADDRESS || "";
  if (!isAddress(verifierAddress)) {
    throw new Error("ARITHMOS_ACTION_VERIFIER_ADDRESS must be a valid deployed contract address.");
  }
  const chainId = BigInt(env.ARITHMOS_CHAIN_ID || ARITHMOS_ACTION_CHAIN_ID);
  if (chainId !== ARITHMOS_ACTION_CHAIN_ID) {
    throw new Error("Action authorization must use Arithmos Chain ID 7777002.");
  }
  const rpcUrl = env.ARITHMOS_RPC_URL || "https://rpc.arithmos.fun";
  let parsedRpc;
  try {
    parsedRpc = new URL(rpcUrl);
  } catch {
    throw new Error("ARITHMOS_RPC_URL must be a valid HTTPS endpoint.");
  }
  if (
    parsedRpc.protocol !== "https:"
      || parsedRpc.username
      || parsedRpc.password
      || parsedRpc.search
      || parsedRpc.hash
  ) throw new Error("ARITHMOS_RPC_URL must be an HTTPS endpoint without credentials or query parameters.");
  const port = Number(env.PORT || 8080);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new Error("PORT must be an integer from 1 to 65535.");
  }
  const keyRotationDelaySeconds = Number(
    env.ARITHMOS_ACTION_KEY_ROTATION_DELAY_SECONDS || DEFAULT_KEY_ROTATION_DELAY_SECONDS,
  );
  if (
    !Number.isSafeInteger(keyRotationDelaySeconds)
      || keyRotationDelaySeconds < 86_400
      || keyRotationDelaySeconds > 30 * 86_400
  ) throw new Error("ARITHMOS_ACTION_KEY_ROTATION_DELAY_SECONDS must be between 1 and 30 days.");
  return {
    action: env.ARITHMOS_ACTION || "run",
    keyRotationDelaySeconds,
    host: env.HOST || "0.0.0.0",
    port,
    rpcUrl: parsedRpc.toString(),
    chainId,
    verifierAddress: getAddress(verifierAddress),
    privateKey: privateKey.startsWith("0x") ? privateKey : `0x${privateKey}`,
    apiToken,
  };
}

async function readJsonBody(request) {
  if (!request.headers["content-type"]?.toLowerCase().startsWith("application/json")) {
    throw fail("Content-Type must be application/json.", 415);
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > MAX_BODY_BYTES) throw fail("Request body is too large.", 413);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw fail("Request body must be valid JSON.");
  }
}

function hasValidApiToken(request, expectedToken) {
  const match = /^Bearer ([\x21-\x7e]+)$/.exec(request.headers.authorization || "");
  if (!match) return false;
  const presented = Buffer.from(match[1]);
  const expected = Buffer.from(expectedToken);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

function sendJson(response, statusCode, value) {
  response.writeHead(statusCode, {
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
    "x-content-type-options": "nosniff",
  });
  response.end(JSON.stringify(value));
}

function makeRateLimiter() {
  const windows = new Map();
  return function check(account) {
    const nowMs = Date.now();
    let bucket = windows.get(account);
    if (!bucket || nowMs - bucket.startedAt >= RATE_LIMIT_WINDOW_MS) {
      bucket = { startedAt: nowMs, count: 0 };
      windows.set(account, bucket);
    }
    bucket.count += 1;
    if (windows.size > 10_000) {
      for (const [key, entry] of windows) {
        if (nowMs - entry.startedAt >= RATE_LIMIT_WINDOW_MS) windows.delete(key);
      }
    }
    return bucket.count <= RATE_LIMIT_MAX;
  };
}

export function createActionAuthServer({ apiToken, issuer }) {
  if (typeof apiToken !== "string" || apiToken.length < 32) {
    throw new Error("Action authorization API token is not configured.");
  }
  if (typeof issuer !== "function") throw new Error("Action authorization issuer is not configured.");
  const checkRateLimit = makeRateLimiter();
  return createServer(async (request, response) => {
    try {
      const url = new URL(request.url || "/", "http://localhost");
      if (request.method === "GET" && url.pathname === "/health") {
        return sendJson(response, 200, { ok: true, chainId: ARITHMOS_ACTION_CHAIN_ID.toString() });
      }
      if (request.method !== "POST" || url.pathname !== "/v1/authorize-action") {
        return sendJson(response, 404, { error: "Not found." });
      }
      if (!hasValidApiToken(request, apiToken)) {
        return sendJson(response, 401, { error: "Unauthorized." });
      }
      const body = await readJsonBody(request);
      const account = isAddress(body?.account) ? getAddress(body.account) : "";
      if (!account) return sendJson(response, 400, { error: "account must be a valid EVM address." });
      if (!checkRateLimit(account)) return sendJson(response, 429, { error: "Rate limit exceeded." });
      const result = await issuer(body);
      return sendJson(response, 200, result);
    } catch (error) {
      const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 400;
      return sendJson(response, statusCode, { error: error?.message || "Authorization failed." });
    }
  });
}

async function startActionAuthService() {
  const config = readActionAuthConfig();
  const provider = createMarketRpcProvider(config.rpcUrl, config.chainId);
  const network = await provider.getNetwork();
  if (network.chainId !== config.chainId) {
    throw new Error("Configured RPC returned the wrong Arithmos chain ID.");
  }
  const verifierCode = await provider.getCode(config.verifierAddress);
  if (verifierCode === "0x") throw new Error("No action verifier contract is deployed at the configured address.");
  const signer = new Wallet(config.privateKey);
  const issuer = createActionAuthIssuer({
    verifierAddress: config.verifierAddress,
    signer,
    getRegisteredKeyHash: account => readRegisteredKeyHash(provider, config.verifierAddress, account),
    getKeyRotationStatus: createKeyRotationStatusReader({
      provider,
      verifierAddress: config.verifierAddress,
      delaySeconds: config.keyRotationDelaySeconds,
    }),
    keyRotationDelaySeconds: config.keyRotationDelaySeconds,
  });
  const server = createActionAuthServer({ apiToken: config.apiToken, issuer });
  server.listen(config.port, config.host, () => {
    console.log(`Arithmos action authorization service listening on ${config.host}:${config.port}.`);
  });
  const stop = () => {
    server.close(() => {
      provider.destroy();
      process.exit(0);
    });
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startActionAuthService().catch(error => {
    console.error(`Action authorization service failed to start: ${error.message}`);
    process.exitCode = 1;
  });
}
