// System B attestor: one independent signer for every source chain.
//
// Every request names its sourceChainId. The source vault for that chain is
// always read from the Arithmos hub (gateway.sourceVaultByChain), never taken
// from the requester. Source RPCs come only from the vetted chain registry.

import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { timingSafeEqual } from "node:crypto";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Contract, Wallet, getAddress, isAddress } from "ethers";
import {
  ARITHMOS_MARKET_CHAIN_ID,
  verifyMarketDepositConfirmation,
  verifyMarketDepositCancellation,
  verifyMarketDepositForCredit,
  verifyMarketDepositRefund,
  verifyMarketFeeClaim,
  verifyMarketReturnCancellation,
  verifyMarketReturnCancellationMarker,
  verifyMarketReturnFinalization,
  verifyMarketReturnForSourceRelease,
} from "./system-b-proof-verifier.mjs";
import { verifySystemBRegistrationRequest } from "./system-b-registration-attestation.mjs";
import { verifyChainActivation } from "./system-b-chain-activation.mjs";
import { ARITHMOS_CHAIN_ID, chainById } from "./system-b-chains.mjs";
import { createMarketRpcProvider } from "./market-rpc-provider.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ARITHMOS_RPC = "https://rpc.arithmos.fun";
const MAX_BODY_BYTES = 16 * 1024;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 60;
const MAX_IN_FLIGHT = 6;
const TOKEN_PATTERN = /^[\x21-\x7e]{32,}$/;
const ZERO = "0x0000000000000000000000000000000000000000";

export const EVENT_VERIFIERS = {
  "deposit-credit": verifyMarketDepositForCredit,
  "deposit-confirmation": verifyMarketDepositConfirmation,
  "deposit-cancel": verifyMarketDepositCancellation,
  "return-release": verifyMarketReturnForSourceRelease,
  "return-finalization": verifyMarketReturnFinalization,
  "fee-claim": verifyMarketFeeClaim,
  "deposit-refund": verifyMarketDepositRefund,
  "return-cancel-marker": verifyMarketReturnCancellationMarker,
  "return-cancel": verifyMarketReturnCancellation,
};
const PROOF_TYPES = new Set([...Object.keys(EVENT_VERIFIERS), "market-registration", "add-source-chain"]);

function requiredAddress(env, key) {
  const value = env[key] || "";
  if (!isAddress(value)) throw new Error(`${key} must be a valid EVM address.`);
  return getAddress(value);
}

function positiveInteger(env, key, fallback, max) {
  const value = Number(env[key] || fallback);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Error(`${key} must be a whole number from 1 to ${max}.`);
  return value;
}

export async function loadSystemBRoles(file = process.env.SYSTEM_B_ROLES_FILE || path.join(here, "system-b-roles.json")) {
  const raw = JSON.parse(await readFile(file, "utf8"));
  return {
    destinationChainId: Number(raw.destinationChainId || ARITHMOS_CHAIN_ID),
    attestors: raw.attestors.map(getAddress),
    threshold: Number(raw.attestorThreshold),
    foundation: getAddress(raw.foundation),
    // V2 only: the V3 contracts have no operations address.
    operations: raw.operations ? getAddress(raw.operations) : null,
    relayer: getAddress(raw.marketRelayer),
    activator: raw.activator ? getAddress(raw.activator) : null,
    // V3 only: CreateX salt for the source vault, guarded by the activator.
    vaultSalt: raw.vaultSalt || null,
  };
}

export function readSystemBAttestorConfig(env = process.env) {
  const apiToken = env.ARITHMOS_MARKET_ATTESTOR_API_TOKEN || "";
  if (!TOKEN_PATTERN.test(apiToken)) throw new Error("ARITHMOS_MARKET_ATTESTOR_API_TOKEN must be a private service token of at least 32 characters.");
  const volumeDir = env.ARITHMOS_VOLUME_DIR || "/var/lib/arithmos";
  const keyFile = env.ARITHMOS_MARKET_ATTESTOR_KEY_FILE || `${volumeDir}/market-attestor-key`;
  if (!keyFile.startsWith(`${volumeDir}/`)) throw new Error("Market attestor key must be stored inside the persistent volume.");
  const destinationRpcUrl = new URL(env.ARITHMOS_RPC_URL || DEFAULT_ARITHMOS_RPC);
  if (destinationRpcUrl.protocol !== "https:" || destinationRpcUrl.username || destinationRpcUrl.password || destinationRpcUrl.search) {
    throw new Error("ARITHMOS_RPC_URL must be an HTTPS URL without credentials or query parameters.");
  }
  return {
    host: env.HOST || "0.0.0.0",
    port: Number(env.PORT || 8080),
    volumeDir,
    keyFile,
    destinationRpcUrl: destinationRpcUrl.toString().replace(/\/$/, ""),
    marketTokenFactoryAddress: requiredAddress(env, "ARITHMOS_MARKET_TOKEN_FACTORY_ADDRESS"),
    userVaultFactoryAddress: requiredAddress(env, "ARITHMOS_USER_VAULT_FACTORY_ADDRESS"),
    gatewayAddress: requiredAddress(env, "ARITHMOS_MARKET_GATEWAY_ADDRESS"),
    attestorAddress: requiredAddress(env, "ARITHMOS_MARKET_ATTESTOR_ADDRESS"),
    confirmations: positiveInteger(env, "ARITHMOS_MARKET_CONFIRMATIONS", 12, 100_000),
    apiToken,
  };
}

function safeJson(value) {
  return JSON.stringify(value, (_key, entry) => (typeof entry === "bigint" ? entry.toString() : entry));
}

async function readJsonBody(request) {
  if (!request.headers["content-type"]?.toLowerCase().startsWith("application/json")) {
    throw Object.assign(new Error("Content-Type must be application/json."), { statusCode: 415 });
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > MAX_BODY_BYTES) throw Object.assign(new Error("Request body is too large."), { statusCode: 413 });
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Object.assign(new Error("Request body must be valid JSON."), { statusCode: 400 });
  }
}

function isAuthorized(request, token) {
  const match = /^Bearer ([\x21-\x7e]+)$/.exec(request.headers.authorization || "");
  if (!match) return false;
  const presented = Buffer.from(match[1]);
  const expected = Buffer.from(token);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

async function loadSigner(config) {
  const fileInfo = await stat(config.keyFile);
  if (!fileInfo.isFile() || (fileInfo.mode & 0o077) !== 0) throw new Error("Market attestor key must be a private regular file with mode 0600.");
  const privateKey = (await readFile(config.keyFile, "utf8")).trim();
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(privateKey)) throw new Error("Market attestor key file has an invalid format.");
  const signer = new Wallet(privateKey);
  if (signer.address.toLowerCase() !== config.attestorAddress.toLowerCase()) throw new Error("Market attestor key does not match the configured public address.");
  return signer;
}

async function ensurePersistentVolume(volumeDir) {
  const mounts = await readFile("/proc/mounts", "utf8");
  if (!mounts.split("\n").some((line) => line.split(/\s+/)[1] === volumeDir)) throw new Error(`${volumeDir} is not mounted as a persistent volume.`);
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

/**
 * Source providers for vetted chains only, created on first use. Tries each
 * registry RPC until one reports the right chain ID.
 */
/** RPC transport failures (rate limits, timeouts, refused ranges), as opposed to proof rejections. */
export function isRpcFailure(error) {
  if (!error || error.statusCode) return false;
  if (["SERVER_ERROR", "TIMEOUT", "NETWORK_ERROR", "UNKNOWN_ERROR", "BAD_DATA"].includes(error.code)) return true;
  return /rate limit|limit exceeded|timeout|timed out|ECONNRESET|ECONNREFUSED|fetch failed|missing response|socket hang up|503|502|429/i
    .test(`${error.shortMessage ?? ""} ${error.message ?? ""}`);
}

export function createSourceProviderPool({ overrides = {}, factory = createMarketRpcProvider } = {}) {
  const providers = new Map();
  const alternateProviders = new Map();
  return {
    /** The chain's other registry RPCs, for retrying a read the primary RPC refused. */
    alternates(chainId) {
      const id = Number(chainId);
      if (overrides[id]) return [];
      if (!alternateProviders.has(id)) {
        const chain = chainById(id);
        const primary = providers.get(id);
        const urls = (chain?.rpcUrls ?? []).filter((url) => url !== primary?.__rpcUrl);
        alternateProviders.set(id, urls.map((url) => factory(url, BigInt(id))));
      }
      return alternateProviders.get(id);
    },
    async get(chainId) {
      const id = Number(chainId);
      if (providers.has(id)) return providers.get(id);
      const chain = chainById(id);
      if (!chain || chain.status === "coming-soon") throw Object.assign(new Error("This chain is not supported."), { statusCode: 400 });
      const urls = overrides[id] ? [overrides[id]] : chain.rpcUrls;
      for (const url of urls) {
        const provider = typeof url === "object" ? url : factory(url, BigInt(id));
        try {
          if ((await provider.getNetwork()).chainId === BigInt(id)) {
            if (typeof url === "string") provider.__rpcUrl = url;
            providers.set(id, provider);
            return provider;
          }
        } catch {
          // try the next registry RPC
        }
        provider.destroy?.();
      }
      throw Object.assign(new Error(`No working RPC for chain ${id}.`), { statusCode: 503 });
    },
    destroyAll() {
      for (const provider of providers.values()) provider.destroy?.();
      providers.clear();
    },
  };
}

export async function createSystemBAttestorServer(options = {}) {
  const config = options.config || readSystemBAttestorConfig();
  const roles = options.roles || await loadSystemBRoles();
  const destinationProvider = options.destinationProvider || createMarketRpcProvider(config.destinationRpcUrl, ARITHMOS_MARKET_CHAIN_ID);
  const sources = options.sourceProviders || createSourceProviderPool();
  if (options.skipVolumeCheck !== true) await (options.ensurePersistentVolume || ensurePersistentVolume)(config.volumeDir);
  const signer = options.signer || await loadSigner(config);
  const gateway = new Contract(config.gatewayAddress, [
    "function isAttestor(address) view returns (bool)",
    "function sourceVaultByChain(uint256) view returns (address)",
  ], destinationProvider);
  if ((await destinationProvider.getNetwork()).chainId !== ARITHMOS_MARKET_CHAIN_ID) throw new Error("Arithmos RPC chain ID mismatch.");
  if (!(await gateway.isAttestor(signer.address))) throw new Error("This key is not an active attestor in the System B gateway.");
  const logger = options.logger || console;
  const rateLimit = createRateLimiter();
  let inFlight = 0;
  let ready = true;

  async function activeVault(chainId) {
    const vault = await gateway.sourceVaultByChain(BigInt(chainId));
    if (getAddress(vault) === ZERO) throw Object.assign(new Error("This chain is not active."), { statusCode: 422 });
    return getAddress(vault);
  }

  async function prove(proofType, body) {
    const sourceChainId = Number(body.sourceChainId);
    if (!Number.isSafeInteger(sourceChainId) || sourceChainId <= 0) throw Object.assign(new Error("Provide sourceChainId."), { statusCode: 400 });
    const primary = await sources.get(sourceChainId);
    try {
      return await proveWith(proofType, body, sourceChainId, primary);
    } catch (error) {
      // A public RPC that refuses a read must not block a valid proof: retry on the chain's other
      // registry RPCs. Proof rejections (statusCode set) are final and never retried.
      if (!isRpcFailure(error) || typeof sources.alternates !== "function") throw error;
      let lastError = error;
      for (const alternate of sources.alternates(sourceChainId)) {
        try {
          return await proveWith(proofType, body, sourceChainId, alternate);
        } catch (alternateError) {
          if (!isRpcFailure(alternateError)) throw alternateError;
          lastError = alternateError;
        }
      }
      throw lastError;
    }
  }

  async function proveWith(proofType, body, sourceChainId, sourceProvider) {
    if (proofType === "add-source-chain") {
      return verifyChainActivation({
        sourceChainId,
        sourceProvider,
        destinationProvider,
        gatewayAddress: config.gatewayAddress,
        vaultAddress: body.vaultAddress,
        deployTransactionHash: body.deployTransactionHash,
        roles,
        requiredConfirmations: config.confirmations,
      });
    }
    const sourceVaultAddress = await activeVault(sourceChainId);
    if (proofType === "market-registration") {
      return verifySystemBRegistrationRequest({
        sourceChainId,
        sourceProvider,
        sourceVaultAddress,
        token: body.token,
        creator: body.creator,
        listingHash: body.listingHash,
        deadline: body.deadline,
        requiredConfirmations: config.confirmations,
        fetchImpl: options.fetchImpl,
      });
    }
    if (typeof body.transactionHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(body.transactionHash)
        || !Number.isSafeInteger(body.logIndex) || body.logIndex < 0) {
      throw Object.assign(new Error("Provide a transactionHash and non-negative logIndex."), { statusCode: 400 });
    }
    return EVENT_VERIFIERS[proofType]({
      sourceChainId,
      sourceProvider,
      destinationProvider,
      sourceVaultAddress,
      marketTokenFactoryAddress: config.marketTokenFactoryAddress,
      userVaultFactoryAddress: config.userVaultFactoryAddress,
      gatewayAddress: config.gatewayAddress,
      transactionHash: body.transactionHash,
      logIndex: body.logIndex,
      requiredConfirmations: config.confirmations,
    });
  }

  const server = createServer(async (request, response) => {
    const url = new URL(request.url || "/", "http://localhost");
    const send = (status, body) => {
      response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
      response.end(safeJson(body));
    };
    if (request.method === "GET" && url.pathname === "/healthz") {
      send(ready ? 200 : 503, { status: ready ? "ok" : "starting", system: "B", attestor: signer.address });
      return;
    }
    if (request.method !== "POST" || !url.pathname.startsWith("/attest/")) {
      send(404, { error: "Not found." });
      return;
    }
    const proofType = url.pathname.slice("/attest/".length);
    if (!PROOF_TYPES.has(proofType)) return send(404, { error: "Unknown market proof type." });
    if (!isAuthorized(request, config.apiToken)) return send(401, { error: "Unauthorized." });
    if (!rateLimit(request.socket.remoteAddress || "unknown")) return send(429, { error: "Rate limit exceeded." });
    if (inFlight >= MAX_IN_FLIGHT) return send(503, { error: "Attestor is busy; retry shortly." });
    inFlight += 1;
    try {
      const body = await readJsonBody(request);
      const proof = await prove(proofType, body || {});
      const signature = await signer.signTypedData(proof.domain, proof.types, proof.value);
      send(200, { proofType, attestor: signer.address, domain: proof.domain, types: proof.types, value: proof.value, signature });
    } catch (error) {
      const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 422;
      logger.warn?.(`Attestation rejected (${proofType}): ${error?.message || "verification failed"}`);
      send(statusCode, { error: statusCode === 400 ? error.message : "The market proof failed verification.", reason: error?.message });
    } finally {
      inFlight -= 1;
    }
  });

  return {
    server,
    async listen() {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(config.port, config.host, resolve);
      });
    },
    async close() {
      ready = false;
      await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
      sources.destroyAll?.();
      destinationProvider.destroy?.();
    },
    address() {
      return server.address();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const service = await createSystemBAttestorServer();
  await service.listen();
  console.info(`System B attestor listening on ${service.address().port}.`);
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, async () => {
      await service.close();
      process.exit(0);
    });
  }
}
