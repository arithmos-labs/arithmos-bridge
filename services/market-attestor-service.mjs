import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";
import { Contract, Wallet, getAddress, isAddress } from "ethers";
import {
  ARITHMOS_MARKET_CHAIN_ID,
  ROBINHOOD_CHAIN_ID,
  verifyMarketDepositConfirmation,
  verifyMarketDepositCancellation,
  verifyMarketDepositForCredit,
  verifyMarketDepositRefund,
  verifyMarketFeeClaim,
  verifyMarketReturnCancellation,
  verifyMarketReturnCancellationMarker,
  verifyMarketReturnFinalization,
  verifyMarketReturnForSourceRelease,
} from "./market-bridge-proof-verifier.mjs";
import { verifyMarketRegistrationRequest } from "./market-registration-attestation.mjs";
import { createMarketRpcProvider } from "./market-rpc-provider.mjs";

const DEFAULT_ROBINHOOD_RPC = "https://rpc.mainnet.chain.robinhood.com";
const DEFAULT_ARITHMOS_RPC = "https://rpc.arithmos.fun";
const MAX_BODY_BYTES = 16 * 1024;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 30;
const MAX_IN_FLIGHT = 4;
const TOKEN_PATTERN = /^[\x21-\x7e]{32,}$/;
const PROOF_TYPES = new Set([
  "deposit-credit",
  "deposit-confirmation",
  "deposit-cancel",
  "return-release",
  "return-finalization",
  "return-cancel-marker",
  "fee-claim",
  "deposit-refund",
  "return-cancel",
  "market-registration",
]);

function requiredAddress(env, key) {
  const value = env[key] || "";
  if (!isAddress(value)) throw new Error(`${key} must be a valid EVM address.`);
  return getAddress(value);
}

function requiredRpcUrl(env, key, fallback, hostname) {
  const value = env[key] || fallback;
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${key} must be a valid public RPC URL.`);
  }
  if (
    url.protocol !== "https:"
      || url.username
      || url.password
      || url.search
      || url.hash
      || (hostname && url.hostname !== hostname)
  ) throw new Error(`${key} must be an HTTPS RPC URL without credentials or query parameters.`);
  return url.toString().replace(/\/$/, "");
}

function positiveInteger(env, key, fallback, max) {
  const value = Number(env[key] || fallback);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new Error(`${key} must be a whole number from 1 to ${max}.`);
  }
  return value;
}

export function readMarketAttestorConfig(env = process.env) {
  const sourceChainId = BigInt(env.ARITHMOS_ROBINHOOD_CHAIN_ID || ROBINHOOD_CHAIN_ID);
  const destinationChainId = BigInt(env.ARITHMOS_CHAIN_ID || ARITHMOS_MARKET_CHAIN_ID);
  if (sourceChainId !== ROBINHOOD_CHAIN_ID || destinationChainId !== ARITHMOS_MARKET_CHAIN_ID) {
    throw new Error("Market attestor chain IDs must be Robinhood 4663 and Arithmos 7777002.");
  }
  const apiToken = env.ARITHMOS_MARKET_ATTESTOR_API_TOKEN || "";
  if (!TOKEN_PATTERN.test(apiToken)) {
    throw new Error("ARITHMOS_MARKET_ATTESTOR_API_TOKEN must be a private service token of at least 32 characters.");
  }
  const volumeDir = env.ARITHMOS_VOLUME_DIR || "/var/lib/arithmos";
  const keyFile = env.ARITHMOS_MARKET_ATTESTOR_KEY_FILE || `${volumeDir}/market-attestor-key`;
  if (!keyFile.startsWith(`${volumeDir}/`)) {
    throw new Error("Market attestor key must be stored inside the persistent volume.");
  }
  return {
    action: env.ARITHMOS_ACTION || "run",
    host: env.HOST || "0.0.0.0",
    port: Number(env.PORT || 8080),
    volumeDir,
    keyFile,
    sourceRpcUrl: requiredRpcUrl(
      env,
      "ARITHMOS_ROBINHOOD_RPC_URL",
      DEFAULT_ROBINHOOD_RPC,
      "rpc.mainnet.chain.robinhood.com",
    ),
    destinationRpcUrl: requiredRpcUrl(env, "ARITHMOS_RPC_URL", DEFAULT_ARITHMOS_RPC, "rpc.arithmos.fun"),
    sourceVaultAddress: requiredAddress(env, "ARITHMOS_MARKET_SOURCE_VAULT_ADDRESS"),
    // Optional: enables registration of ArithmosDecimalWrapper markets for <18-decimal allowlisted tokens.
    wrapperFactoryAddress: env.ROBINHOOD_DECIMAL_WRAPPER_FACTORY_ADDRESS
      ? requiredAddress(env, "ROBINHOOD_DECIMAL_WRAPPER_FACTORY_ADDRESS")
      : "",
    marketTokenFactoryAddress: requiredAddress(env, "ARITHMOS_MARKET_TOKEN_FACTORY_ADDRESS"),
    userVaultFactoryAddress: requiredAddress(env, "ARITHMOS_USER_VAULT_FACTORY_ADDRESS"),
    gatewayAddress: requiredAddress(env, "ARITHMOS_MARKET_GATEWAY_ADDRESS"),
    attestorAddress: requiredAddress(env, "ARITHMOS_MARKET_ATTESTOR_ADDRESS"),
    sourceChainId,
    destinationChainId,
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

function validProofRequest(body) {
  return body
    && typeof body.transactionHash === "string"
    && /^0x[0-9a-fA-F]{64}$/.test(body.transactionHash)
    && Number.isSafeInteger(body.logIndex)
    && body.logIndex >= 0;
}

function validMarketRegistrationRequest(body) {
  return body
    && typeof body.token === "string"
    && /^0x[0-9a-fA-F]{40}$/.test(body.token)
    && typeof body.creator === "string"
    && /^0x[0-9a-fA-F]{40}$/.test(body.creator)
    && typeof body.listingHash === "string"
    && /^0x[0-9a-fA-F]{64}$/.test(body.listingHash)
    && Number.isSafeInteger(Number(body.deadline));
}

async function loadSigner(config) {
  const fileInfo = await stat(config.keyFile);
  if (!fileInfo.isFile() || (fileInfo.mode & 0o077) !== 0) {
    throw new Error("Market attestor key must be a private regular file with mode 0600.");
  }
  const privateKey = (await readFile(config.keyFile, "utf8")).trim();
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(privateKey)) {
    throw new Error("Market attestor key file has an invalid format.");
  }
  const signer = new Wallet(privateKey);
  if (signer.address.toLowerCase() !== config.attestorAddress.toLowerCase()) {
    throw new Error("Market attestor key does not match the configured public address.");
  }
  return signer;
}

async function ensurePersistentVolume(volumeDir) {
  const mounts = await readFile("/proc/mounts", "utf8");
  const mounted = mounts
    .split("\n")
    .some((line) => line.split(/\s+/)[1] === volumeDir);
  if (!mounted) throw new Error(`${volumeDir} is not mounted as a persistent volume.`);
}

async function verifyConfiguration(config, sourceProvider, destinationProvider, signer) {
  const [sourceNetwork, destinationNetwork] = await Promise.all([
    sourceProvider.getNetwork(),
    destinationProvider.getNetwork(),
  ]);
  if (sourceNetwork.chainId !== config.sourceChainId) throw new Error("Robinhood RPC chain ID mismatch.");
  if (destinationNetwork.chainId !== config.destinationChainId) throw new Error("Arithmos RPC chain ID mismatch.");

  const sourceVault = new Contract(config.sourceVaultAddress, [
    "function isAttestor(address) view returns (bool)",
  ], sourceProvider);
  const gateway = new Contract(config.gatewayAddress, [
    "function isAttestor(address) view returns (bool)",
    "function sourceVault() view returns (address)",
  ], destinationProvider);
  const [sourceAuthorized, destinationAuthorized, configuredSourceVault] = await Promise.all([
    sourceVault.isAttestor(signer.address),
    gateway.isAttestor(signer.address),
    gateway.sourceVault(),
  ]);
  if (!sourceAuthorized || !destinationAuthorized) {
    throw new Error("This key is not an active attestor in both market bridge contracts.");
  }
  if (getAddress(configuredSourceVault) !== getAddress(config.sourceVaultAddress)) {
    throw new Error("The Arithmos market gateway points to a different source vault.");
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

export async function createMarketAttestorServer(options = {}) {
  const config = options.config || readMarketAttestorConfig();
  if (!Number.isSafeInteger(config.port) || config.port < 0 || config.port > 65535) {
    throw new Error("PORT must be between 0 and 65535.");
  }
  const sourceProvider = options.sourceProvider
    || createMarketRpcProvider(config.sourceRpcUrl, config.sourceChainId);
  const destinationProvider = options.destinationProvider
    || createMarketRpcProvider(config.destinationRpcUrl, config.destinationChainId);
  if (options.skipVolumeCheck !== true) {
    await (options.ensurePersistentVolume || ensurePersistentVolume)(config.volumeDir);
  }
  const signer = options.signer || await loadSigner(config);
  const verifyConfigurationFn = options.verifyConfiguration || verifyConfiguration;
  await verifyConfigurationFn(config, sourceProvider, destinationProvider, signer);
  const verifiers = options.verifiers || {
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
  const logger = options.logger || console;
  const rateLimit = createRateLimiter();
  let inFlight = 0;
  let ready = true;

  const server = createServer(async (request, response) => {
    const url = new URL(request.url || "/", "http://localhost");
    const send = (status, body) => {
      response.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      response.end(safeJson(body));
    };

    if (request.method === "GET" && url.pathname === "/healthz") {
      send(ready ? 200 : 503, { status: ready ? "ok" : "starting", chainId: config.destinationChainId });
      return;
    }
    if (request.method !== "POST" || !url.pathname.startsWith("/attest/")) {
      send(404, { error: "Not found." });
      return;
    }
    const proofType = url.pathname.slice("/attest/".length);
    if (!PROOF_TYPES.has(proofType)) {
      send(404, { error: "Unknown market proof type." });
      return;
    }
    if (!isAuthorized(request, config.apiToken)) {
      send(401, { error: "Unauthorized." });
      return;
    }
    if (!rateLimit(request.socket.remoteAddress || "unknown")) {
      send(429, { error: "Rate limit exceeded." });
      return;
    }
    if (inFlight >= MAX_IN_FLIGHT) {
      send(503, { error: "Attestor is busy; retry shortly." });
      return;
    }
    inFlight += 1;
    try {
      const body = await readJsonBody(request);
      if (proofType === "market-registration" ? !validMarketRegistrationRequest(body) : !validProofRequest(body)) {
        send(400, { error: proofType === "market-registration"
          ? "Provide a token, creator, listing hash, and short deadline."
          : "Provide a transactionHash and non-negative logIndex." });
        return;
      }
      const proof = proofType === "market-registration"
        ? await verifyMarketRegistrationRequest({
          sourceProvider,
          sourceVaultAddress: config.sourceVaultAddress,
          token: body.token,
          creator: body.creator,
          listingHash: body.listingHash,
          deadline: body.deadline,
          requiredConfirmations: config.confirmations,
          fetchImpl: options.fetchImpl,
          wrapperFactoryAddress: config.wrapperFactoryAddress,
        })
        : await verifiers[proofType]({
          sourceProvider,
          destinationProvider,
          sourceVaultAddress: config.sourceVaultAddress,
          marketTokenFactoryAddress: config.marketTokenFactoryAddress,
          userVaultFactoryAddress: config.userVaultFactoryAddress,
          gatewayAddress: config.gatewayAddress,
          transactionHash: body.transactionHash,
          logIndex: body.logIndex,
          requiredConfirmations: config.confirmations,
        });
      const signature = await signer.signTypedData(proof.domain, proof.types, proof.value);
      send(200, {
        proofType,
        attestor: signer.address,
        domain: proof.domain,
        types: proof.types,
        value: proof.value,
        signature,
      });
    } catch (error) {
      const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 422;
      logger.warn?.(`Market attestation rejected (${proofType}): ${error?.message || "verification failed"}`);
      send(statusCode, { error: "The market proof failed verification." });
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
      sourceProvider.destroy?.();
      destinationProvider.destroy?.();
    },
    address() {
      return server.address();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const service = await createMarketAttestorServer();
  await service.listen();
  console.info(`Market attestor listening on ${service.address().port}.`);
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, async () => {
      await service.close();
      process.exit(0);
    });
  }
}
