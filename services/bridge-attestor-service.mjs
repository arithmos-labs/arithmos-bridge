import { createServer } from "node:http";
import { readFile, stat, writeFile } from "node:fs/promises";
import { timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";
import { Contract, JsonRpcProvider, Wallet, getAddress, isAddress } from "ethers";
import {
  ARITHMOS_CHAIN_ID,
  signVerifiedAttestation,
  verifyDepositForRelease,
  verifyDepositForRefund,
  verifyReturnCancellation,
  verifyReturnForSourceRelease,
} from "./bridge-proof-verifier.mjs";

const DEFAULT_ROBINHOOD_RPC = "https://rpc.mainnet.chain.robinhood.com";
const DEFAULT_ARITHMOS_RPC = "https://rpc.arithmos.fun";
const DEFAULT_RESERVE_ADDRESS = "0x0000000000000000000000000000000000000650";
const MAX_BODY_BYTES = 16 * 1024;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 30;
const MAX_IN_FLIGHT = 4;

function requiredAddress(env, key, fallback) {
  const value = env[key] || fallback;
  if (!isAddress(value)) throw new Error(`${key} must be a valid EVM address.`);
  return getAddress(value);
}

function requiredHttpsUrl(env, key, fallback, officialHostname) {
  const value = env[key] || fallback;
  const url = new URL(value);
  if (
    url.protocol !== "https:"
      || url.username
      || url.password
      || url.search
      || url.hash
      || (officialHostname && url.hostname !== officialHostname)
  ) {
    throw new Error(`${key} must be an HTTPS public RPC URL without credentials or query parameters.`);
  }
  return url.toString().replace(/\/$/, "");
}

function requiredPositiveInteger(env, key, fallback, max) {
  const value = Number(env[key] || fallback);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new Error(`${key} must be a whole number from 1 to ${max}.`);
  }
  return value;
}

function safeJson(value) {
  return JSON.stringify(value, (_key, entry) => (typeof entry === "bigint" ? entry.toString() : entry));
}

async function readJsonBody(request) {
  if (!request.headers["content-type"]?.toLowerCase().startsWith("application/json")) {
    throw Object.assign(new Error("Content-Type must be application/json."), { statusCode: 415 });
  }
  let bytes = 0;
  const chunks = [];
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > MAX_BODY_BYTES) {
      throw Object.assign(new Error("Request body is too large."), { statusCode: 413 });
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Object.assign(new Error("Request body must be valid JSON."), { statusCode: 400 });
  }
}

function validProofRequest(body) {
  return (
    body
      && typeof body.transactionHash === "string"
      && /^0x[0-9a-fA-F]{64}$/.test(body.transactionHash)
      && Number.isSafeInteger(body.logIndex)
      && body.logIndex >= 0
  );
}

function authorized(request, token) {
  const authorization = request.headers.authorization || "";
  const match = /^Bearer ([\x21-\x7e]+)$/.exec(authorization);
  if (!match) return false;
  const presented = Buffer.from(match[1]);
  const expected = Buffer.from(token);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

async function loadSigner(keyFile, expectedAddress) {
  const fileInfo = await stat(keyFile);
  if (!fileInfo.isFile() || (fileInfo.mode & 0o077) !== 0) {
    throw new Error("Bridge signer key must be a private regular file with mode 0600.");
  }
  const privateKey = (await readFile(keyFile, "utf8")).trim();
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(privateKey)) {
    throw new Error("Bridge signer key file has an invalid format.");
  }
  const wallet = new Wallet(privateKey);
  if (wallet.address.toLowerCase() !== expectedAddress.toLowerCase()) {
    throw new Error("Bridge signer key does not match ARITHMOS_BRIDGE_ATTESTOR_ADDRESS.");
  }
  return wallet;
}

export function readBridgeAttestorConfig(env = process.env) {
  const sourceRpcUrl = requiredHttpsUrl(
    env,
    "ARITHMOS_ROBINHOOD_RPC_URL",
    DEFAULT_ROBINHOOD_RPC,
    "rpc.mainnet.chain.robinhood.com",
  );
  const destinationRpcUrl = requiredHttpsUrl(
    env,
    "ARITHMOS_RPC_URL",
    DEFAULT_ARITHMOS_RPC,
  );
  const sourceVaultAddress = requiredAddress(env, "ARITHMOS_BRIDGE_SOURCE_VAULT_ADDRESS");
  const reserveAddress = requiredAddress(
    env,
    "ARITHMOS_BRIDGE_RESERVE_ADDRESS",
    DEFAULT_RESERVE_ADDRESS,
  );
  const attestorAddress = requiredAddress(env, "ARITHMOS_BRIDGE_ATTESTOR_ADDRESS");
  const sourceChainId = BigInt(env.ARITHMOS_ROBINHOOD_CHAIN_ID || 4663);
  const destinationChainId = BigInt(env.ARITHMOS_CHAIN_ID || ARITHMOS_CHAIN_ID);
  if (sourceChainId !== 4_663n || destinationChainId !== ARITHMOS_CHAIN_ID) {
    throw new Error("Bridge attestor chain IDs must be Robinhood 4663 and Arithmos 7777002.");
  }
  const apiToken = env.ARITHMOS_BRIDGE_API_TOKEN || "";
  if (apiToken.length < 32 || !/^[\x21-\x7e]+$/.test(apiToken)) {
    throw new Error("ARITHMOS_BRIDGE_API_TOKEN must be a 32-character-or-longer private service token.");
  }
  return {
    action: env.ARITHMOS_ACTION || "run",
    host: env.HOST || "0.0.0.0",
    port: Number(env.PORT || 8080),
    keyFile: env.ARITHMOS_BRIDGE_KEY_FILE || "/var/lib/arithmos/bridge-key",
    sourceRpcUrl,
    destinationRpcUrl,
    sourceVaultAddress,
    reserveAddress,
    attestorAddress,
    sourceChainId,
    destinationChainId,
    confirmations: requiredPositiveInteger(env, "ARITHMOS_BRIDGE_CONFIRMATIONS", 12, 100_000),
    apiToken,
  };
}

async function ensurePersistentVolume(volumeDir, procMountsPath) {
  const mountTable = await readFile(procMountsPath, "utf8");
  const mountExists = mountTable
    .split("\n")
    .some((line) => line.split(/\s+/)[1] === volumeDir);
  if (!mountExists) throw new Error(`${volumeDir} is not mounted as a persistent volume.`);
}

async function generatePersistentSigner(keyFile) {
  try {
    await stat(keyFile);
    throw new Error("Bridge key already exists; refusing to overwrite it.");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const wallet = Wallet.createRandom();
  await writeFile(keyFile, wallet.privateKey.slice(2), { mode: 0o600, flag: "wx" });
  return wallet;
}

async function verifyConfiguredChains(config, sourceProvider, destinationProvider) {
  const [sourceNetwork, destinationNetwork] = await Promise.all([
    sourceProvider.getNetwork(),
    destinationProvider.getNetwork(),
  ]);
  if (sourceNetwork.chainId !== config.sourceChainId) {
    throw new Error(`Robinhood RPC chain ID mismatch: expected ${config.sourceChainId}.`);
  }
  if (destinationNetwork.chainId !== config.destinationChainId || destinationNetwork.chainId !== ARITHMOS_CHAIN_ID) {
    throw new Error(`Arithmos RPC chain ID mismatch: expected ${ARITHMOS_CHAIN_ID}.`);
  }
}

async function verifySignerMembership(config, sourceProvider, destinationProvider, wallet) {
  const sourceVault = new Contract(
    config.sourceVaultAddress,
    ["function isAttestor(address) view returns (bool)"],
    sourceProvider,
  );
  const reserve = new Contract(
    config.reserveAddress,
    ["function isAttestor(address) view returns (bool)"],
    destinationProvider,
  );
  const [sourceAuthorized, destinationAuthorized] = await Promise.all([
    sourceVault.isAttestor(wallet.address),
    reserve.isAttestor(wallet.address),
  ]);
  if (!sourceAuthorized || !destinationAuthorized) {
    throw new Error("This signer is not active in both deployed bridge contracts.");
  }
}

function createRateLimiter() {
  const clients = new Map();
  return (ip) => {
    const now = Date.now();
    const state = clients.get(ip);
    if (!state || now >= state.resetAt) {
      clients.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
      return true;
    }
    if (state.count >= RATE_LIMIT_MAX) return false;
    state.count += 1;
    return true;
  };
}

export async function createBridgeAttestorServer(options = {}) {
  const config = options.config || readBridgeAttestorConfig();
  const sourceProvider = options.sourceProvider
    || new JsonRpcProvider(config.sourceRpcUrl, Number(config.sourceChainId));
  const destinationProvider = options.destinationProvider
    || new JsonRpcProvider(config.destinationRpcUrl, Number(config.destinationChainId));
  const signer = options.signer || await loadSigner(config.keyFile, config.attestorAddress);
  const verifyDeposit = options.verifyDeposit || verifyDepositForRelease;
  const verifyRefund = options.verifyRefund || verifyDepositForRefund;
  const verifyReturn = options.verifyReturn || verifyReturnForSourceRelease;
  const verifyReturnCancel = options.verifyReturnCancel || verifyReturnCancellation;
  const verifyChains = options.verifyChains || verifyConfiguredChains;
  const verifySigner = options.verifySigner || verifySignerMembership;
  const logger = options.logger || console;
  if (!Number.isSafeInteger(config.port) || config.port < 0 || config.port > 65535) {
    throw new Error("PORT must be between 0 and 65535.");
  }
  if (signer.address.toLowerCase() !== config.attestorAddress.toLowerCase()) {
    throw new Error("Configured signer address does not match the attestor key.");
  }
  await verifyChains(config, sourceProvider, destinationProvider);
  await verifySigner(config, sourceProvider, destinationProvider, signer);

  const allowRequest = createRateLimiter();
  let activeAttestations = 0;
  const server = createServer(async (request, response) => {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Cache-Control", "no-store");
    if (request.method === "GET" && request.url === "/healthz") {
      try {
        await verifyChains(config, sourceProvider, destinationProvider);
        await verifySigner(config, sourceProvider, destinationProvider, signer);
        response.writeHead(200, { "content-type": "application/json" });
        response.end(safeJson({
          ok: true,
          sourceChainId: config.sourceChainId,
          destinationChainId: config.destinationChainId,
          attestorAddress: signer.address,
        }));
      } catch {
        response.writeHead(503, { "content-type": "application/json" });
        response.end('{"ok":false}');
      }
      return;
    }
    if (
      request.method !== "POST"
        || ![
          "/attest/deposit",
          "/attest/return",
          "/attest/deposit-refund",
          "/attest/return-cancel",
        ].includes(request.url)
    ) {
      response.writeHead(404, { "content-type": "application/json" });
      response.end('{"error":"Not found."}');
      return;
    }
    if (!authorized(request, config.apiToken)) {
      response.writeHead(401, { "content-type": "application/json" });
      response.end('{"error":"Unauthorized."}');
      return;
    }
    if (!allowRequest(request.socket.remoteAddress || "unknown")) {
      response.writeHead(429, { "content-type": "application/json", "retry-after": "60" });
      response.end('{"error":"Rate limit exceeded."}');
      return;
    }
    if (activeAttestations >= MAX_IN_FLIGHT) {
      response.writeHead(503, { "content-type": "application/json", "retry-after": "5" });
      response.end('{"error":"Attestor is busy."}');
      return;
    }
    activeAttestations += 1;
    try {
      const body = await readJsonBody(request);
      if (!validProofRequest(body)) {
        response.writeHead(400, { "content-type": "application/json" });
        response.end('{"error":"Provide a transactionHash and non-negative integer logIndex."}');
        return;
      }
      let proof;
      if (request.url === "/attest/deposit") {
        proof = await verifyDeposit({
            sourceProvider,
            destinationProvider,
            sourceVaultAddress: config.sourceVaultAddress,
            reserveAddress: config.reserveAddress,
            transactionHash: body.transactionHash,
            logIndex: body.logIndex,
            requiredConfirmations: config.confirmations,
          });
      } else if (request.url === "/attest/return") {
        proof = await verifyReturn({
            destinationProvider,
            sourceProvider,
            reserveAddress: config.reserveAddress,
            sourceVaultAddress: config.sourceVaultAddress,
            transactionHash: body.transactionHash,
            logIndex: body.logIndex,
            requiredConfirmations: config.confirmations,
          });
      } else if (request.url === "/attest/deposit-refund") {
        proof = await verifyRefund({
          sourceProvider,
          destinationProvider,
          sourceVaultAddress: config.sourceVaultAddress,
          reserveAddress: config.reserveAddress,
          transactionHash: body.transactionHash,
          logIndex: body.logIndex,
          requiredConfirmations: config.confirmations,
        });
      } else {
        proof = await verifyReturnCancel({
          destinationProvider,
          sourceProvider,
          reserveAddress: config.reserveAddress,
          sourceVaultAddress: config.sourceVaultAddress,
          transactionHash: body.transactionHash,
          logIndex: body.logIndex,
          requiredConfirmations: config.confirmations,
        });
      }
      const signature = await signVerifiedAttestation(signer, proof);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(safeJson({
        attestor: signer.address,
        domain: proof.domain,
        types: proof.types,
        value: proof.value,
        signature,
      }));
    } catch (error) {
      const statusCode = Number.isInteger(error.statusCode)
        ? error.statusCode
        : error.message?.includes("confirmations") || error.message?.includes("not a bridge")
          ? 422
          : 503;
      logger.warn?.(`Bridge attestation rejected (${request.url}): ${error.message}`);
      response.writeHead(statusCode, { "content-type": "application/json" });
      response.end(safeJson({ error: statusCode === 503 ? "Attestation service unavailable." : error.message }));
    } finally {
      activeAttestations -= 1;
    }
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  return { server, sourceProvider, destinationProvider, signer };
}

async function start() {
  const action = process.env.ARITHMOS_ACTION || "run";
  const volumeDir = process.env.ARITHMOS_VOLUME_DIR || "/var/lib/arithmos";
  await ensurePersistentVolume(volumeDir, process.env.ARITHMOS_PROC_MOUNTS || "/proc/mounts");

  if (action === "bridge-keygen") {
    const keyFile = process.env.ARITHMOS_BRIDGE_KEY_FILE || `${volumeDir}/bridge-key`;
    if (!keyFile.startsWith(`${volumeDir}/`)) {
      throw new Error("Bridge signer key must be stored inside the persistent volume.");
    }
    const wallet = await generatePersistentSigner(keyFile);
    console.log(`Bridge signer key stored in its persistent volume. Public address: ${wallet.address.toLowerCase()}`);
    console.log("Key generation only: the bridge attestor is idle.");
    if ((process.env.ARITHMOS_KEYGEN_STAY_ALIVE || "true") === "true") {
      setInterval(() => {}, 60 * 60 * 1000);
    }
    return;
  }
  if (action !== "run") throw new Error("ARITHMOS_ACTION must be bridge-keygen or run.");

  const config = readBridgeAttestorConfig();
  if (!config.keyFile.startsWith(`${volumeDir}/`)) {
    throw new Error("Bridge signer key must be stored inside the persistent volume.");
  }
  const { server, sourceProvider, destinationProvider } = await createBridgeAttestorServer({ config });
  server.listen(config.port, config.host, () => {
    console.log(`Bridge attestor listening on ${config.host}:${config.port}. Signer: ${config.attestorAddress}`);
  });
  const shutdown = async () => {
    server.close();
    await Promise.all([sourceProvider.destroy(), destinationProvider.destroy()]);
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  start().catch((error) => {
    console.error(`Bridge attestor startup blocked: ${error.message}`);
    process.exitCode = 78;
  });
}
