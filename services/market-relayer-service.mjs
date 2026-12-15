import { createServer } from "node:http";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { timingSafeEqual } from "node:crypto";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import {
  Contract,
  Interface,
  Wallet,
  TypedDataEncoder,
  getAddress,
  verifyTypedData,
} from "ethers";
import { ARITHMOS_MARKET_CHAIN_ID, ROBINHOOD_CHAIN_ID } from "./market-bridge-proof-verifier.mjs";
import {
  PartialUserLedgerRelayError,
  relayUserLedgerSetup,
} from "./market-user-ledger-relay.mjs";
import { relayNativeFaucetClaim } from "./market-native-faucet-relay.mjs";
import { relayUserAction } from "./market-user-action-relay.mjs";
import { arithmosMarketName } from "./robinhood-asset-allowlist.mjs";
import { createMarketRpcProvider } from "./market-rpc-provider.mjs";

const DEFAULT_SOURCE_RPC = "https://rpc.mainnet.chain.robinhood.com";
const DEFAULT_DESTINATION_RPC = "https://rpc.arithmos.fun";
const POLL_INTERVAL_MS = 10_000;
const LOG_CHUNK_SIZE = 100;
const MAX_ATTESTOR_RESPONSE_BYTES = 32 * 1024;

const sourceAbi = [
  "event MarketRegistered(bytes32 indexed marketId,address indexed sourceToken,address indexed creator,uint8 ponsVersion,bytes32 listingHash)",
  "event MarketDeposit(bytes32 indexed depositId,bytes32 indexed marketId,address indexed depositor,address destinationVault,uint256 amount,uint8 purpose,uint256 destinationChainId)",
  "event ReturnReleased(bytes32 indexed requestId,bytes32 indexed marketId,address indexed recipient,uint256 grossAmount,uint256 feeAmount,uint256 netAmount,uint8 returnKind)",
  "event FeeClaimed(bytes32 indexed claimId,bytes32 indexed marketId,address indexed claimant,address recipient,uint256 amount)",
  "event ReturnCancellationRecorded(bytes32 indexed requestId,bytes32 indexed marketId,address indexed owner,address recipient,uint256 grossAmount,uint256 feeAmount,uint8 returnKind)",
  "function getAttestors() view returns (address[])",
  "function isAttestor(address) view returns (bool)",
  "function marketIdByToken(address) view returns (bytes32)",
  "function markets(bytes32) view returns (address token,address creator,uint8 ponsVersion,uint8 decimals,bool active,uint256 lockedBalance,bytes32 listingHash)",
  "function threshold() view returns (uint8)",
  "function deposits(bytes32) view returns (bytes32 marketId,address depositor,address destinationVault,uint256 amount,uint64 createdAt,uint8 purpose,bool completed,bool refunded)",
  "function processedReturns(bytes32) view returns (bool)",
  "function cancelledReturns(bytes32) view returns (bool)",
  "function confirmDeposit(bytes32,bytes32,uint256,bytes32,uint256,bytes[])",
  "function releaseReturn(bytes32,bytes32,address,address,uint256,uint256,uint8,bytes32,uint256,bytes32,uint256,bytes[])",
  "function recordReturnCancellation(bytes32,bytes32,address,address,uint256,uint256,uint8,bytes32,uint256,bytes32,uint256,bytes[])",
  "function refundDeposit(bytes32,bytes32,uint256,bytes32,uint256,bytes[])",
];
const marketFactoryAbi = [
  "function marketIdForSource(uint256 sourceChainId,address sourceToken) view returns (bytes32)",
  "function marketTokenById(bytes32 marketId) view returns (address)",
  "function createMarket(address sourceToken,string name,string symbol) returns (bytes32 marketId,address token)",
];
const sourceTokenAbi = [
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
];
const gatewayAbi = [
  "event SourceDepositCompleted(bytes32 indexed depositId,bytes32 indexed marketId,address indexed owner,address userVault,uint256 grossAmount,uint256 feeAmount,uint256 netAmount,uint8 purpose)",
  "event ReturnRequested(bytes32 indexed requestId,bytes32 indexed marketId,address indexed owner,address sourceRecipient,uint256 grossAmount,uint256 feeAmount,uint256 netAmount,uint8 kind)",
  "event DepositCancelled(bytes32 indexed depositId,bytes32 indexed marketId,address indexed owner,address userVault,uint256 grossAmount,uint8 purpose)",
  "event ReturnFinalized(bytes32 indexed requestId,bytes32 indexed marketId,uint256 burnedAmount)",
  "event ReturnCancelled(bytes32 indexed requestId,bytes32 indexed marketId,address indexed restoredVault)",
  "event FeeClaimMirrorBurned(bytes32 indexed claimId,bytes32 indexed marketId,address indexed claimant,uint256 amount)",
  "function getAttestors() view returns (address[])",
  "function isAttestor(address) view returns (bool)",
  "function threshold() view returns (uint8)",
  "function sourceVault() view returns (address)",
  "function processedDeposits(bytes32) view returns (bool)",
  "function cancelledDeposits(bytes32) view returns (bool)",
  "function pendingReturns(bytes32) view returns (bytes32 marketId,bytes32 positionId,address token,address owner,address userVault,address sourceRecipient,uint128 grossAmount,uint128 feeAmount,uint128 netAmount,uint64 createdAt,uint8 kind,uint8 status)",
  "function processedFeeClaims(bytes32) view returns (bool)",
  "function completeDeposit((bytes32 depositId,bytes32 marketId,address sourceToken,address depositor,address destinationVault,uint256 amount,uint8 purpose,uint256 sourceChainId,uint256 destinationChainId,address sourceVault,bytes32 sourceTxHash,uint256 logIndex,bytes32 sourceBlockHash,uint256 deadline),bytes[])",
  "function cancelDeposit((bytes32 depositId,bytes32 marketId,address sourceToken,address depositor,address destinationVault,uint256 amount,uint8 purpose,uint256 sourceChainId,uint256 destinationChainId,address sourceVault,bytes32 sourceTxHash,uint256 logIndex,bytes32 sourceBlockHash,uint256 deadline),bytes[])",
  "function finalizeReturn(bytes32,bytes32,uint256,bytes32,uint256,bytes[])",
  "function cancelReturn(bytes32,bytes32,uint256,bytes32,uint256,bytes[])",
  "function burnFeeClaim(bytes32,bytes32,address,uint256,bytes32,uint256,bytes32,uint256,bytes[])",
];
const sourceInterface = new Interface(sourceAbi);
const gatewayInterface = new Interface(gatewayAbi);

function validRpcUrl(value, fallback, hostname) {
  const url = new URL(value || fallback);
  if (
    url.protocol !== "https:"
      || url.username
      || url.password
      || url.search
      || url.hash
      || (hostname && url.hostname !== hostname)
  ) throw new Error("RPC URLs must be HTTPS public endpoints without credentials or query strings.");
  return url.toString().replace(/\/$/, "");
}

function validAddress(value, key) {
  try {
    return getAddress(value || "");
  } catch {
    throw new Error(`${key} must be a valid EVM address.`);
  }
}

function boundedInteger(value, key, min, max) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw new Error(`${key} must be an integer from ${min} to ${max}.`);
  }
  return number;
}

function parseAttestors(env) {
  const services = [1, 2, 3].map((index) => {
    const value = env[`ARITHMOS_MARKET_ATTESTOR_${index}_URL`];
    const apiToken = env[`ARITHMOS_MARKET_ATTESTOR_${index}_API_TOKEN`] || "";
    if (!value || apiToken.length < 32) {
      throw new Error(`Market attestor ${index} URL and private API token are required.`);
    }
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error(`Market attestor ${index} URL must not contain credentials or query parameters.`);
    }
    return { url: url.toString().replace(/\/$/, ""), apiToken };
  });
  if (new Set(services.map((service) => service.url)).size !== 3) {
    throw new Error("All three market attestors must use distinct service URLs.");
  }
  return services;
}

export function readMarketRelayerConfig(env = process.env) {
  const sourceChainId = BigInt(env.ARITHMOS_ROBINHOOD_CHAIN_ID || ROBINHOOD_CHAIN_ID);
  const destinationChainId = BigInt(env.ARITHMOS_CHAIN_ID || ARITHMOS_MARKET_CHAIN_ID);
  if (sourceChainId !== ROBINHOOD_CHAIN_ID || destinationChainId !== ARITHMOS_MARKET_CHAIN_ID) {
    throw new Error("Market relayer chain IDs must be Robinhood 4663 and Arithmos 7777002.");
  }
  const volumeDir = env.ARITHMOS_VOLUME_DIR || "/var/lib/arithmos";
  const keyFile = env.ARITHMOS_MARKET_RELAYER_KEY_FILE || `${volumeDir}/market-relayer-key`;
  const cursorFile = env.ARITHMOS_MARKET_RELAYER_CURSOR_FILE || `${volumeDir}/market-relayer-cursors.json`;
  if (!keyFile.startsWith(`${volumeDir}/`) || !cursorFile.startsWith(`${volumeDir}/`)) {
    throw new Error("Market relayer keys and cursors must be stored inside the persistent volume.");
  }
  const recoveryToken = env.ARITHMOS_MARKET_RELAYER_RECOVERY_TOKEN || "";
  if (recoveryToken.length < 32) throw new Error("Market relayer recovery API token must be at least 32 characters.");
  const userActionToken = env.ARITHMOS_MARKET_USER_API_TOKEN || "";
  if (userActionToken && userActionToken.length < 32) {
    throw new Error("Market user-transaction API token must be at least 32 characters.");
  }
  return {
    host: env.HOST || "0.0.0.0",
    port: boundedInteger(env.PORT || 8080, "PORT", 1, 65535),
    volumeDir,
    keyFile,
    cursorFile,
    sourceRpcUrl: validRpcUrl(
      env.ARITHMOS_ROBINHOOD_RPC_URL,
      DEFAULT_SOURCE_RPC,
      "rpc.mainnet.chain.robinhood.com",
    ),
    destinationRpcUrl: validRpcUrl(env.ARITHMOS_RPC_URL, DEFAULT_DESTINATION_RPC, "rpc.arithmos.fun"),
    sourceVaultAddress: validAddress(env.ARITHMOS_MARKET_SOURCE_VAULT_ADDRESS, "ARITHMOS_MARKET_SOURCE_VAULT_ADDRESS"),
    marketTokenFactoryAddress: validAddress(
      env.ARITHMOS_MARKET_TOKEN_FACTORY_ADDRESS,
      "ARITHMOS_MARKET_TOKEN_FACTORY_ADDRESS",
    ),
    userVaultFactoryAddress: validAddress(
      env.ARITHMOS_USER_VAULT_FACTORY_ADDRESS,
      "ARITHMOS_USER_VAULT_FACTORY_ADDRESS",
    ),
    backingVaultAddress: validAddress(
      env.ARITHMOS_BACKING_VAULT_ADDRESS,
      "ARITHMOS_BACKING_VAULT_ADDRESS",
    ),
    actionVerifierAddress: validAddress(
      env.ARITHMOS_ACTION_VERIFIER_ADDRESS,
      "ARITHMOS_ACTION_VERIFIER_ADDRESS",
    ),
    nativeFaucetAddress: env.ARITHMOS_NATIVE_FAUCET_ADDRESS
      ? validAddress(env.ARITHMOS_NATIVE_FAUCET_ADDRESS, "ARITHMOS_NATIVE_FAUCET_ADDRESS")
      : null,
    gatewayAddress: validAddress(env.ARITHMOS_MARKET_GATEWAY_ADDRESS, "ARITHMOS_MARKET_GATEWAY_ADDRESS"),
    relayerAddress: validAddress(env.ARITHMOS_MARKET_RELAYER_ADDRESS, "ARITHMOS_MARKET_RELAYER_ADDRESS"),
    sourceChainId,
    destinationChainId,
    sourceStartBlock: boundedInteger(env.ARITHMOS_MARKET_SOURCE_START_BLOCK, "ARITHMOS_MARKET_SOURCE_START_BLOCK", 0, Number.MAX_SAFE_INTEGER),
    destinationStartBlock: boundedInteger(env.ARITHMOS_MARKET_DESTINATION_START_BLOCK, "ARITHMOS_MARKET_DESTINATION_START_BLOCK", 0, Number.MAX_SAFE_INTEGER),
    confirmations: boundedInteger(env.ARITHMOS_MARKET_CONFIRMATIONS || 12, "ARITHMOS_MARKET_CONFIRMATIONS", 1, 100_000),
    pollIntervalMs: boundedInteger(env.ARITHMOS_MARKET_POLL_INTERVAL_MS || POLL_INTERVAL_MS, "ARITHMOS_MARKET_POLL_INTERVAL_MS", 3_000, 3_600_000),
    attestors: parseAttestors(env),
    recoveryToken,
    userActionToken,
    userLedgerWritesEnabled: env.ARITHMOS_MARKET_USER_LEDGER_WRITES_ENABLED === "true",
    userActionsEnabled: env.ARITHMOS_MARKET_USER_ACTIONS_ENABLED === "true",
    marketDepositsEnabled: env.ARITHMOS_MARKET_DEPOSIT_WRITES_ENABLED === "true",
    marketRegistrationEnabled: env.ARITHMOS_MARKET_REGISTRATION_ENABLED === "true",
  };
}

function safeJson(value) {
  return JSON.stringify(value, (_key, entry) => (typeof entry === "bigint" ? entry.toString() : entry));
}

function authorized(request, token) {
  const match = /^Bearer ([\x21-\x7e]+)$/.exec(request.headers.authorization || "");
  if (!match) return false;
  const presented = Buffer.from(match[1]);
  const expected = Buffer.from(token);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

async function ensurePersistentVolume(volumeDir) {
  const mounts = await readFile("/proc/mounts", "utf8");
  if (!mounts.split("\n").some((line) => line.split(/\s+/)[1] === volumeDir)) {
    throw new Error(`${volumeDir} is not mounted as a persistent volume.`);
  }
}

async function loadRelayerWallet(config) {
  const info = await stat(config.keyFile);
  if (!info.isFile() || (info.mode & 0o077) !== 0) throw new Error("Market relayer key must have mode 0600.");
  const key = (await readFile(config.keyFile, "utf8")).trim();
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(key)) throw new Error("Market relayer key file is invalid.");
  const wallet = new Wallet(key);
  if (wallet.address.toLowerCase() !== config.relayerAddress.toLowerCase()) {
    throw new Error("Market relayer key does not match its configured public address.");
  }
  return wallet;
}

function emptyState(config) {
  return {
    sourceChainId: config.sourceChainId.toString(),
    destinationChainId: config.destinationChainId.toString(),
    sourceVaultAddress: config.sourceVaultAddress.toLowerCase(),
    marketTokenFactoryAddress: config.marketTokenFactoryAddress.toLowerCase(),
    userVaultFactoryAddress: config.userVaultFactoryAddress.toLowerCase(),
    gatewayAddress: config.gatewayAddress.toLowerCase(),
    sourceNextBlock: config.sourceStartBlock,
    destinationNextBlock: config.destinationStartBlock,
    sourceEvents: [],
    destinationEvents: [],
    recoveryEvents: [],
  };
}

async function saveState(file, state) {
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await rename(temp, file);
}

async function loadState(config) {
  try {
    const state = JSON.parse(await readFile(config.cursorFile, "utf8"));
    const expected = emptyState(config);
    for (const key of [
      "sourceChainId",
      "destinationChainId",
      "sourceVaultAddress",
      "marketTokenFactoryAddress",
      "userVaultFactoryAddress",
      "gatewayAddress",
    ]) {
      if (state[key] !== expected[key]) throw new Error(`Stored market cursor ${key} does not match this deployment.`);
    }
    if (
      !Array.isArray(state.sourceEvents)
        || !Array.isArray(state.destinationEvents)
        || !Array.isArray(state.recoveryEvents)
    ) {
      throw new Error("Stored market cursor queues are malformed.");
    }
    return state;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    const initial = emptyState(config);
    await saveState(config.cursorFile, initial);
    return initial;
  }
}

async function readEvents(provider, address, iface, eventNames, fromBlock, toBlock) {
  const output = [];
  for (const name of eventNames) {
    const event = iface.getEvent(name);
    const logs = await provider.getLogs({
      address,
      fromBlock,
      toBlock,
      topics: [event.topicHash],
    });
    for (const log of logs) {
      const parsed = iface.parseLog(log);
      output.push({
        type: parsed.name,
        transactionHash: log.transactionHash,
        logIndex: log.index,
        blockNumber: log.blockNumber,
        args: Object.fromEntries(parsed.fragment.inputs.map((input, index) => {
          const value = parsed.args[index];
          return [input.name, typeof value === "bigint" ? value.toString() : value];
        })),
      });
    }
  }
  return output.sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
}

function eventKey(event) {
  return `${event.transactionHash.toLowerCase()}:${event.logIndex}`;
}

function addEvent(queue, event) {
  const key = eventKey(event);
  if (!queue.some((item) => eventKey(item) === key)) queue.push(event);
}

function removeEvent(queue, event) {
  const key = eventKey(event);
  return queue.filter((item) => eventKey(item) !== key);
}

async function fetchAttestation(service, proofType, event, fetchImpl) {
  const response = await fetchImpl(`${service.url}/attest/${proofType}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${service.apiToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ transactionHash: event.transactionHash, logIndex: event.logIndex }),
    signal: AbortSignal.timeout(12_000),
  });
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength > MAX_ATTESTOR_RESPONSE_BYTES) throw new Error("Attestor response exceeded the size limit.");
  if (!response.ok) throw new Error(`Attestor returned HTTP ${response.status}.`);
  const payload = JSON.parse(Buffer.from(bytes).toString("utf8"));
  if (payload.proofType !== proofType || !payload.domain || !payload.types || !payload.value || !payload.signature) {
    throw new Error("Attestor response is incomplete or has the wrong proof type.");
  }
  return payload;
}

async function fetchRegistrationAttestation(service, body, fetchImpl) {
  const response = await fetchImpl(`${service.url}/attest/market-registration`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${service.apiToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12_000),
  });
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength > MAX_ATTESTOR_RESPONSE_BYTES) throw new Error("Attestor response exceeded the size limit.");
  if (!response.ok) throw new Error(`Attestor returned HTTP ${response.status}.`);
  const payload = JSON.parse(Buffer.from(bytes).toString("utf8"));
  if (
    payload.proofType !== "market-registration"
      || !payload.domain
      || !payload.types
      || !payload.value
      || !payload.signature
  ) throw new Error("Attestor registration response is incomplete.");
  return payload;
}

async function collectRegistrationQuorum({ config, body, sourceVault, fetchImpl = fetch }) {
  const threshold = await sourceVault.threshold();
  if (threshold !== 2n) throw new Error("Robinhood market vault must use a 2-of-3 attestor threshold.");
  const [members, results] = await Promise.all([
    sourceVault.getAttestors(),
    Promise.allSettled(config.attestors.map(service => fetchRegistrationAttestation(service, body, fetchImpl))),
  ]);
  const memberSet = new Set(members.map(address => getAddress(address)));
  const signatures = [];
  let referenceHash = null;
  for (const result of results) {
    if (result.status !== "fulfilled") continue;
    const attestation = result.value;
    try {
      if (
        BigInt(attestation.domain.chainId) !== config.sourceChainId
          || getAddress(attestation.domain.verifyingContract) !== getAddress(config.sourceVaultAddress)
          || attestation.domain.name !== "Arithmos Robinhood Market Vault"
          || String(attestation.domain.version) !== "1"
          || getAddress(attestation.value.token) !== getAddress(body.token)
          || getAddress(attestation.value.creator) !== getAddress(body.creator)
          || String(attestation.value.listingHash).toLowerCase() !== body.listingHash.toLowerCase()
          || String(attestation.value.deadline) !== String(body.deadline)
      ) continue;
      const payloadHash = TypedDataEncoder.hash(attestation.domain, attestation.types, attestation.value);
      const signerAddress = getAddress(verifyTypedData(
        attestation.domain,
        attestation.types,
        attestation.value,
        attestation.signature,
      ));
      if (!memberSet.has(signerAddress) || signatures.some(item => item.signer === signerAddress)) continue;
      if (referenceHash && referenceHash !== payloadHash) continue;
      referenceHash = payloadHash;
      signatures.push({ signer: signerAddress, signature: attestation.signature, value: attestation.value });
    } catch {
      continue;
    }
  }
  if (signatures.length < 2) throw new Error(`Only ${signatures.length} matching valid market-registration attestations were received.`);
  signatures.sort((left, right) => left.signer.toLowerCase().localeCompare(right.signer.toLowerCase()));
  return {
    signatures: signatures.slice(0, 2).map(item => item.signature),
    nonce: String(signatures[0].value.nonce),
    deadline: String(signatures[0].value.deadline),
    signers: signatures.slice(0, 2).map(item => item.signer),
  };
}

async function collectQuorum({
  config,
  event,
  proofType,
  sourceVault,
  gateway,
  fetchImpl = fetch,
}) {
  const [sourceThreshold, destinationThreshold] = await Promise.all([
    sourceVault.threshold(),
    gateway.threshold(),
  ]);
  if (sourceThreshold !== 2n || destinationThreshold !== 2n) {
    throw new Error("Market bridge contracts must use the configured 2-of-3 attestor threshold.");
  }
  const results = await Promise.allSettled(config.attestors.map((service) =>
    fetchAttestation(service, proofType, event, fetchImpl)));
  const signatures = [];
  let referenceHash = null;
  for (const result of results) {
    if (result.status !== "fulfilled") continue;
    const attestation = result.value;
    try {
      const domainChainId = BigInt(attestation.domain.chainId);
      if (domainChainId !== config.sourceChainId && domainChainId !== config.destinationChainId) continue;
      const isSourceProof = domainChainId === config.sourceChainId;
      const expectedContract = isSourceProof ? config.sourceVaultAddress : config.gatewayAddress;
      if (getAddress(attestation.domain.verifyingContract) !== getAddress(expectedContract)) continue;
      const payloadHash = TypedDataEncoder.hash(attestation.domain, attestation.types, attestation.value);
      const signerAddress = getAddress(verifyTypedData(
        attestation.domain,
        attestation.types,
        attestation.value,
        attestation.signature,
      ));
      const [sourceMember, destinationMember] = await Promise.all([
        sourceVault.isAttestor(signerAddress),
        gateway.isAttestor(signerAddress),
      ]);
      if (!sourceMember || !destinationMember || signatures.some((item) => item.signer === signerAddress)) continue;
      if (referenceHash && referenceHash !== payloadHash) continue;
      referenceHash = payloadHash;
      signatures.push({ signer: signerAddress, signature: attestation.signature, attestation });
    } catch {
      continue;
    }
  }
  if (signatures.length < 2) throw new Error(`Only ${signatures.length} matching valid attestations were received.`);
  return signatures
    .sort((a, b) => a.signer.toLowerCase().localeCompare(b.signer.toLowerCase()))
    .slice(0, 2);
}

function proofValue(items) {
  return items[0].attestation.value;
}

function proofSignatures(items) {
  return items.map((item) => item.signature);
}

function makeDepositProof(value) {
  return {
    depositId: value.depositId,
    marketId: value.marketId,
    sourceToken: value.sourceToken,
    depositor: value.depositor,
    destinationVault: value.destinationVault,
    amount: value.amount,
    purpose: value.purpose,
    sourceChainId: value.sourceChainId,
    destinationChainId: value.destinationChainId,
    sourceVault: value.sourceVault,
    sourceTxHash: value.sourceTxHash,
    logIndex: value.logIndex,
    sourceBlockHash: value.sourceBlockHash,
    deadline: value.deadline,
  };
}

async function confirmChainIdentity(config, sourceProvider, destinationProvider) {
  const [source, destination] = await Promise.all([sourceProvider.getNetwork(), destinationProvider.getNetwork()]);
  if (source.chainId !== config.sourceChainId || destination.chainId !== config.destinationChainId) {
    throw new Error("Market relayer RPC chain ID mismatch.");
  }
}

async function readRecoveryBody(request) {
  if (!request.headers["content-type"]?.toLowerCase().startsWith("application/json")) {
    throw new Error("Content-Type must be application/json.");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 16 * 1024) throw new Error("Request body is too large.");
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("Request body must be valid JSON.");
  }
  if (
    !body
      || typeof body.transactionHash !== "string"
      || !/^0x[0-9a-fA-F]{64}$/.test(body.transactionHash)
      || !Number.isSafeInteger(body.logIndex)
      || body.logIndex < 0
  ) throw new Error("Provide a transactionHash and non-negative logIndex.");
  return body;
}

async function readJsonRequest(request) {
  if (!request.headers["content-type"]?.toLowerCase().startsWith("application/json")) {
    throw new Error("Content-Type must be application/json.");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 16 * 1024) throw new Error("Request body is too large.");
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new Error("Request body must be a JSON object.");
    }
    return body;
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error("Request body must be valid JSON.");
    throw error;
  }
}

async function recoveryEventFromReceipt(provider, address, iface, eventName, transactionHash, logIndex) {
  const receipt = await provider.getTransactionReceipt(transactionHash);
  if (!receipt || receipt.status !== 1) throw new Error("Recovery transaction is missing or failed.");
  const log = receipt.logs.find((item) => item.index === logIndex);
  if (!log || getAddress(log.address) !== getAddress(address)) {
    throw new Error("Recovery log was not emitted by the configured bridge contract.");
  }
  const parsed = iface.parseLog(log);
  if (!parsed || parsed.name !== eventName) throw new Error(`Recovery log is not a ${eventName} event.`);
  return {
    type: `${eventName}RecoveryRequest`,
    transactionHash: receipt.hash,
    logIndex,
    blockNumber: receipt.blockNumber,
    args: Object.fromEntries(parsed.fragment.inputs.map((input, index) => {
      const value = parsed.args[index];
      return [input.name, typeof value === "bigint" ? value.toString() : value];
    })),
  };
}

export async function createMarketRelayer(options = {}) {
  const config = options.config || readMarketRelayerConfig();
  if (options.skipVolumeCheck !== true) {
    await (options.ensurePersistentVolume || ensurePersistentVolume)(config.volumeDir);
  }
  const wallet = options.wallet || await loadRelayerWallet(config);
  const sourceProvider = options.sourceProvider
    || createMarketRpcProvider(config.sourceRpcUrl, config.sourceChainId);
  const destinationProvider = options.destinationProvider
    || createMarketRpcProvider(config.destinationRpcUrl, config.destinationChainId);
  await (options.confirmChainIdentity || confirmChainIdentity)(config, sourceProvider, destinationProvider);
  const sourceVault = new Contract(config.sourceVaultAddress, sourceAbi, wallet.connect(sourceProvider));
  const gateway = new Contract(config.gatewayAddress, gatewayAbi, wallet.connect(destinationProvider));
  const marketFactory = new Contract(
    config.marketTokenFactoryAddress,
    marketFactoryAbi,
    wallet.connect(destinationProvider),
  );
  const marketFactoryReader = new Contract(
    config.marketTokenFactoryAddress,
    marketFactoryAbi,
    destinationProvider,
  );
  const nativeFaucet = config.nativeFaucetAddress;
  const sourceReader = new Contract(config.sourceVaultAddress, sourceAbi, sourceProvider);
  const gatewayReader = new Contract(config.gatewayAddress, gatewayAbi, destinationProvider);
  const logger = options.logger || console;
  let state = await (options.loadState || loadState)(config);
  let running = false;
  let stopped = false;
  let timer = null;
  let lastError = null;
  // Start of the current run of failed cycles. The relayer reports "degraded" only when
  // cycles keep failing, not after one RPC hiccup, so Markets features stay available.
  let failingSince = null;
  const DEGRADED_AFTER_MS = 5 * 60_000;
  const isDegraded = () => Boolean(lastError && failingSince !== null && Date.now() - failingSince >= DEGRADED_AFTER_MS);

  async function scanChain(provider, chain, eventNames) {
    const isSource = chain === "source";
    const cursorKey = isSource ? "sourceNextBlock" : "destinationNextBlock";
    const latest = await provider.getBlockNumber();
    const safeBlock = latest - config.confirmations + 1;
    if (safeBlock < state[cursorKey]) return;
    for (let from = state[cursorKey]; from <= safeBlock; from += LOG_CHUNK_SIZE) {
      const to = Math.min(from + LOG_CHUNK_SIZE - 1, safeBlock);
      const events = await readEvents(
        provider,
        isSource ? config.sourceVaultAddress : config.gatewayAddress,
        isSource ? sourceInterface : gatewayInterface,
        eventNames,
        from,
        to,
      );
      const queue = isSource ? state.sourceEvents : state.destinationEvents;
      for (const event of events) addEvent(queue, event);
      state[cursorKey] = to + 1;
      await (options.saveState || saveState)(config.cursorFile, state);
    }
  }

  async function attestAndSubmit(proofType, event, chain, buildTransaction) {
    const quorum = await collectQuorum({
      config,
      event,
      proofType,
      sourceVault: sourceReader,
      gateway: gatewayReader,
      fetchImpl: options.fetchImpl,
    });
    const value = proofValue(quorum);
    const signatures = proofSignatures(quorum);
    const transaction = await buildTransaction(value, signatures, chain === "source" ? sourceVault : gateway);
    await transaction.wait(config.confirmations);
  }

  async function processSourceEvent(event) {
    if (event.type === "MarketRegistered") {
      if (!config.marketRegistrationEnabled) return "defer";
      const sourceMarketId = await sourceReader.marketIdByToken(event.args.sourceToken);
      if (sourceMarketId !== event.args.marketId) {
        throw new Error("Registered source market no longer matches the Robinhood registry.");
      }
      const sourceMarket = await sourceReader.markets(event.args.marketId);
      if (
        !sourceMarket.active
          || sourceMarket.token.toLowerCase() !== event.args.sourceToken.toLowerCase()
          || sourceMarket.ponsVersion !== BigInt(event.args.ponsVersion)
          || sourceMarket.listingHash.toLowerCase() !== event.args.listingHash.toLowerCase()
      ) throw new Error("Registered market details do not match the confirmed Robinhood record.");
      const token = new Contract(event.args.sourceToken, sourceTokenAbi, sourceProvider);
      const [name, symbol, decimals] = await Promise.all([token.name(), token.symbol(), token.decimals()]);
      if (Number(decimals) !== 18) throw new Error("Only 18-decimal source markets can be mirrored.");
      const marketId = await marketFactoryReader.marketIdForSource(
        Number(config.sourceChainId),
        event.args.sourceToken,
      );
      if (marketId.toLowerCase() !== event.args.marketId.toLowerCase()) {
        throw new Error("Robinhood and Arithmos market IDs do not match.");
      }
      const existing = await marketFactoryReader.marketTokenById(marketId);
      if (existing !== "0x0000000000000000000000000000000000000000") return "done";
      // Drops the " • Robinhood Token" suffix and falls back to the symbol for names over the 64-byte limit.
      const marketName = arithmosMarketName(name, symbol);
      if (!marketName) throw new Error("The source token name/symbol cannot be mirrored within Arithmos market-token limits.");
      const transaction = await marketFactory.createMarket(event.args.sourceToken, marketName, symbol);
      const receipt = await transaction.wait(config.confirmations);
      if (!receipt || receipt.status !== 1) throw new Error("Arithmos market-token creation failed.");
      return "done";
    }
    if (event.type === "MarketDeposit") {
      const record = await sourceReader.deposits(event.args.depositId);
      if (record.completed || record.refunded) return "done";
      const [processed, cancelled] = await Promise.all([
        gatewayReader.processedDeposits(event.args.depositId),
        gatewayReader.cancelledDeposits(event.args.depositId),
      ]);
      if (processed || cancelled) return "done";
      await attestAndSubmit("deposit-credit", event, "destination", (value, signatures, contract) =>
        contract.completeDeposit(makeDepositProof(value), signatures));
      return "done";
    }
    if (event.type === "ReturnReleased") {
      const pending = await gatewayReader.pendingReturns(event.args.requestId);
      if (pending.status !== 1n) return "done";
      await attestAndSubmit("return-finalization", event, "destination", (value, signatures, contract) =>
        contract.finalizeReturn(
          value.requestId,
          value.sourceTxHash,
          value.logIndex,
          value.sourceBlockHash,
          value.deadline,
          signatures,
        ));
      return "done";
    }
    if (event.type === "FeeClaimed") {
      if (await gatewayReader.processedFeeClaims(event.args.claimId)) return "done";
      await attestAndSubmit("fee-claim", event, "destination", (value, signatures, contract) =>
        contract.burnFeeClaim(
          value.claimId,
          value.marketId,
          value.claimant,
          value.amount,
          value.sourceTxHash,
          value.logIndex,
          value.sourceBlockHash,
          value.deadline,
          signatures,
        ));
      return "done";
    }
    if (event.type === "ReturnCancellationRecorded") {
      const pending = await gatewayReader.pendingReturns(event.args.requestId);
      if (pending.status !== 1n) return "done";
      await attestAndSubmit("return-cancel", event, "destination", (value, signatures, contract) =>
        contract.cancelReturn(
          value.requestId,
          value.sourceTxHash,
          value.logIndex,
          value.sourceBlockHash,
          value.deadline,
          signatures,
        ));
      return "done";
    }
    return "done";
  }

  async function processRecoveryEvent(event) {
    if (event.type === "MarketDepositRecoveryRequest") {
      const record = await sourceReader.deposits(event.args.depositId);
      if (record.completed || record.refunded) return "done";
      if (
        await gatewayReader.processedDeposits(event.args.depositId)
          || await gatewayReader.cancelledDeposits(event.args.depositId)
      ) return "done";
      await attestAndSubmit("deposit-cancel", event, "destination", (value, signatures, contract) =>
        contract.cancelDeposit(makeDepositProof(value), signatures));
      return "done";
    }
    if (event.type === "ReturnRequestedRecoveryRequest") {
      if (
        await sourceReader.processedReturns(event.args.requestId)
          || await sourceReader.cancelledReturns(event.args.requestId)
      ) return "done";
      await attestAndSubmit("return-cancel-marker", event, "source", (value, signatures, contract) =>
        contract.recordReturnCancellation(
          value.requestId,
          value.marketId,
          value.owner,
          value.recipient,
          value.grossAmount,
          value.feeAmount,
          value.returnKind,
          value.arithmosTxHash,
          value.logIndex,
          value.arithmosBlockHash,
          value.deadline,
          signatures,
        ));
      return "done";
    }
    return "done";
  }

  async function processDestinationEvent(event) {
    if (event.type === "SourceDepositCompleted") {
      const record = await sourceReader.deposits(event.args.depositId);
      if (record.completed || record.refunded) return "done";
      await attestAndSubmit("deposit-confirmation", event, "source", (value, signatures, contract) =>
        contract.confirmDeposit(
          value.depositId,
          value.arithmosTxHash ?? value.destinationTxHash,
          value.logIndex,
          value.arithmosBlockHash ?? value.destinationBlockHash,
          value.deadline,
          signatures,
        ));
      return "done";
    }
    if (event.type === "ReturnRequested") {
      if (await sourceReader.processedReturns(event.args.requestId)) return "done";
      if (await sourceReader.cancelledReturns(event.args.requestId)) return "done";
      await attestAndSubmit("return-release", event, "source", (value, signatures, contract) =>
        contract.releaseReturn(
          value.requestId,
          value.marketId,
          value.owner,
          value.recipient,
          value.grossAmount,
          value.feeAmount,
          value.returnKind,
          value.arithmosTxHash,
          value.logIndex,
          value.arithmosBlockHash,
          value.deadline,
          signatures,
        ));
      return "done";
    }
    if (event.type === "DepositCancelled") {
      const record = await sourceReader.deposits(event.args.depositId);
      if (record.completed || record.refunded) return "done";
      await attestAndSubmit("deposit-refund", event, "source", (value, signatures, contract) =>
        contract.refundDeposit(
          value.depositId,
          value.arithmosTxHash,
          value.logIndex,
          value.arithmosBlockHash,
          value.deadline,
          signatures,
        ));
      return "done";
    }
    return "done";
  }

  async function processQueue(queueName, processor) {
    const queue = state[queueName];
    for (const event of [...queue]) {
      try {
        const result = await processor(event);
        if (result === "done") state[queueName] = removeEvent(state[queueName], event);
        await (options.saveState || saveState)(config.cursorFile, state);
      } catch (error) {
        lastError = error?.message || "Market relay step failed.";
        logger.warn?.(`Market relay ${event.type} deferred: ${lastError}`);
      }
    }
  }

  async function runOnce() {
    if (running || stopped) return;
    running = true;
    try {
      await confirmChainIdentity(config, sourceProvider, destinationProvider);
      await scanChain(sourceProvider, "source", [
        "MarketRegistered",
        "MarketDeposit",
        "ReturnReleased",
        "FeeClaimed",
        "ReturnCancellationRecorded",
      ]);
      await scanChain(destinationProvider, "destination", [
        "SourceDepositCompleted",
        "ReturnRequested",
        "DepositCancelled",
      ]);
      await processQueue("sourceEvents", processSourceEvent);
      await processQueue("destinationEvents", processDestinationEvent);
      await processQueue("recoveryEvents", processRecoveryEvent);
      lastError = null;
      failingSince = null;
    } catch (error) {
      lastError = error?.message || "Market relayer scan failed.";
      failingSince ??= Date.now();
      logger.error?.(`Market relayer cycle failed: ${lastError}`);
    } finally {
      running = false;
    }
  }

  const server = createServer(async (request, response) => {
    const send = (status, body) => {
      response.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      response.end(safeJson(body));
    };
    const url = new URL(request.url || "/", "http://localhost");
    if (request.method === "GET" && url.pathname === "/healthz") {
      send(isDegraded() ? 503 : 200, {
        status: isDegraded() ? "degraded" : "ok",
        scanHealthy: !lastError,
        failingSince: failingSince === null ? null : new Date(failingSince).toISOString(),
          userLedgerSetupEnabled: Boolean(config.userLedgerWritesEnabled && config.userActionToken),
          faucetClaimEnabled: Boolean(
            nativeFaucet && config.userLedgerWritesEnabled && config.userActionToken,
          ),
          marketDepositsEnabled: config.marketDepositsEnabled,
          marketRegistrationEnabled: config.marketRegistrationEnabled,
          userActionsEnabled: Boolean(config.userActionsEnabled && config.userActionToken),
          relayerAddress: config.relayerAddress,
        sourceNextBlock: state.sourceNextBlock,
        destinationNextBlock: state.destinationNextBlock,
        queuedSourceEvents: state.sourceEvents.length,
        queuedDestinationEvents: state.destinationEvents.length,
        error: lastError,
      });
      return;
    }
    if (request.method === "POST" && url.pathname === "/relay/rescan") {
      if (!authorized(request, config.recoveryToken)) {
        send(401, { error: "Unauthorized." });
        return;
      }
      void runOnce();
      send(202, { status: "queued" });
      return;
    }
    if (request.method === "POST" && url.pathname === "/transactions/user-ledger") {
      if (!config.userLedgerWritesEnabled || !config.userActionToken) {
        send(503, { status: "disabled", error: "User Ledger transactions are not enabled." });
        return;
      }
      if (!authorized(request, config.userActionToken)) {
        send(401, { error: "Unauthorized." });
        return;
      }
      try {
        const body = await readJsonRequest(request);
        const result = await relayUserLedgerSetup({
          provider: destinationProvider,
          wallet: wallet.connect(destinationProvider),
          factoryAddress: config.userVaultFactoryAddress,
          verifierAddress: config.actionVerifierAddress,
          relayerAddress: config.relayerAddress,
          body,
        });
        send(200, result);
      } catch (error) {
        const partial = error instanceof PartialUserLedgerRelayError;
        send(partial ? 207 : 422, {
          status: partial ? "partial" : "rejected",
          error: error?.message || "User Ledger setup failed.",
          account: error?.account,
          vaultAddress: error?.vaultAddress,
          transactions: error?.transactions || [],
        });
      }
      return;
    }
    if (request.method === "POST" && url.pathname === "/transactions/faucet/claim") {
      if (!nativeFaucet || !config.userLedgerWritesEnabled || !config.userActionToken) {
        send(503, { status: "disabled", error: "The native ARITHM faucet is not enabled." });
        return;
      }
      if (!authorized(request, config.userActionToken)) {
        send(401, { error: "Unauthorized." });
        return;
      }
      try {
        const body = await readJsonRequest(request);
        const result = await relayNativeFaucetClaim({
          provider: destinationProvider,
          wallet,
          faucetAddress: nativeFaucet,
          relayerAddress: config.relayerAddress,
          body,
        });
        send(200, result);
      } catch (error) {
        send(422, {
          status: "rejected",
          error: error?.message || "Faucet claim failed.",
          transaction: error?.transaction,
        });
      }
      return;
    }
    if (request.method === "POST" && url.pathname === "/transactions/user-action") {
      if (!config.userActionsEnabled || !config.userActionToken) {
        send(503, { status: "disabled", error: "Authorized UserVault actions are not enabled." });
        return;
      }
      if (!authorized(request, config.userActionToken)) {
        send(401, { error: "Unauthorized." });
        return;
      }
      try {
        const body = await readJsonRequest(request);
        const result = await relayUserAction({
          provider: destinationProvider,
          wallet,
          userVaultFactoryAddress: config.userVaultFactoryAddress,
          backingVaultAddress: config.backingVaultAddress,
          relayerAddress: config.relayerAddress,
          body,
        });
        send(200, result);
      } catch (error) {
        send(422, {
          status: "rejected",
          error: error?.message || "Authorized UserVault action failed.",
          transactionHash: error?.transactionHash,
        });
      }
      return;
    }
    if (request.method === "POST" && url.pathname === "/transactions/market-registration-attestations") {
      if (!config.marketRegistrationEnabled || !config.userActionToken) {
        send(503, { status: "disabled", error: "Market registration attestations are not enabled." });
        return;
      }
      if (!authorized(request, config.userActionToken)) {
        send(401, { error: "Unauthorized." });
        return;
      }
      try {
        const body = await readJsonRequest(request);
        if (
          !/^0x[0-9a-fA-F]{40}$/.test(body.token || "")
            || !/^0x[0-9a-fA-F]{40}$/.test(body.creator || "")
            || !/^0x[0-9a-fA-F]{64}$/.test(body.listingHash || "")
            || !Number.isSafeInteger(Number(body.deadline))
        ) throw new Error("Market registration fields are invalid.");
        const result = await collectRegistrationQuorum({
          config,
          body: {
            token: getAddress(body.token),
            creator: getAddress(body.creator),
            listingHash: body.listingHash,
            deadline: String(body.deadline),
          },
          sourceVault: new Contract(config.sourceVaultAddress, sourceAbi, sourceProvider),
          fetchImpl: options.fetchImpl,
        });
        send(200, { status: "attested", ...result });
      } catch (error) {
        send(422, {
          status: "rejected",
          error: error?.message || "Market registration attestation failed.",
        });
      }
      return;
    }
    if (request.method === "POST" && [
      "/relay/deposit-cancel",
      "/relay/return-cancel",
    ].includes(url.pathname)) {
      if (!authorized(request, config.recoveryToken)) {
        send(401, { error: "Unauthorized." });
        return;
      }
      try {
        const body = await readRecoveryBody(request);
        const isDeposit = url.pathname === "/relay/deposit-cancel";
        const event = await recoveryEventFromReceipt(
          isDeposit ? sourceProvider : destinationProvider,
          isDeposit ? config.sourceVaultAddress : config.gatewayAddress,
          isDeposit ? sourceInterface : gatewayInterface,
          isDeposit ? "MarketDeposit" : "ReturnRequested",
          body.transactionHash,
          body.logIndex,
        );
        addEvent(state.recoveryEvents, event);
        await (options.saveState || saveState)(config.cursorFile, state);
        void runOnce();
        send(202, { status: "recovery queued", proof: url.pathname.slice("/relay/".length) });
      } catch (error) {
        send(422, { error: error?.message || "Recovery request was rejected." });
      }
      return;
    }
    send(404, { error: "Not found." });
  });

  return {
    server,
    async listen() {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(config.port, config.host, resolve);
      });
      void runOnce();
      timer = setInterval(() => void runOnce(), config.pollIntervalMs);
      timer.unref?.();
    },
    async close() {
      stopped = true;
      if (timer) clearInterval(timer);
      await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
      sourceProvider.destroy?.();
      destinationProvider.destroy?.();
    },
    address() {
      return server.address();
    },
    runOnce,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await ensurePersistentVolume(process.env.ARITHMOS_VOLUME_DIR || "/var/lib/arithmos");
  const walletConfig = readMarketRelayerConfig();
  const service = await createMarketRelayer({ config: walletConfig });
  await service.listen();
  console.info(`Market relayer listening on ${service.address().port}.`);
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, async () => {
      await service.close();
      process.exit(0);
    });
  }
}
