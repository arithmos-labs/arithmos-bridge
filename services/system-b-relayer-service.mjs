// System B market relayer: one process, one lane per source chain that is
// active in the Arithmos hub. Lanes are discovered from the gateway registry
// every cycle, so a chain a user activates is picked up automatically.
//
// Who pays what:
//   - Users pay a native relay fee with every deposit (quoted here, signed by
//     the relayer key, forwarded to the relayer by the vault). That covers the
//     relayer's source-chain confirmDeposit transaction.
//   - Users submit their own Unshield/backing-exit release on the source chain
//     (this service returns the attested proof); the relayer never pays it.
//   - The relayer pays Arithmos gas in ARITHM (credits, finalizations, Ledger).
//
// Writes to Arithmos from every lane and HTTP handler go through one queue so
// the relayer nonce never collides.

import { createServer } from "node:http";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { timingSafeEqual } from "node:crypto";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { Contract, Interface, TypedDataEncoder, Wallet, getAddress, verifyTypedData } from "ethers";
import { ARITHMOS_MARKET_CHAIN_ID } from "./system-b-proof-verifier.mjs";
import { PartialUserLedgerRelayError, relayUserLedgerSetup } from "./market-user-ledger-relay.mjs";
import { relayNativeFaucetClaim } from "./market-native-faucet-relay.mjs";
import { relayUserAction } from "./market-user-action-relay.mjs";
import { arithmosMarketName } from "./robinhood-asset-allowlist.mjs";
import { createMarketRpcProvider } from "./market-rpc-provider.mjs";
import { createSourceProviderPool } from "./system-b-attestor-service.mjs";
import { DEFAULT_CONFIRMATIONS, NATIVE_TOKEN, chainById } from "./system-b-chains.mjs";
import { quoteTransactionCost } from "./system-b-gas.mjs";
import { domainVersions } from "./system-b-contract-version.mjs";

const DEFAULT_DESTINATION_RPC = "https://rpc.arithmos.fun";
const POLL_INTERVAL_MS = 5_000;
const LOG_CHUNK_SIZE = 100;
const NEW_LANE_LOOKBACK_BLOCKS = 10_000;
const MAX_ATTESTOR_RESPONSE_BYTES = 32 * 1024;
const RELAY_QUOTE_TTL_SECONDS = 600;
export const CONFIRM_DEPOSIT_GAS = 150_000n;
const ZERO = "0x0000000000000000000000000000000000000000";

const sourceAbi = [
  "event MarketRegistered(bytes32 indexed marketId,address indexed sourceToken,address indexed creator,uint8 ponsVersion,bytes32 listingHash)",
  "event MarketDeposit(bytes32 indexed depositId,bytes32 indexed marketId,address indexed depositor,address destinationVault,uint256 amount,uint8 purpose,uint256 destinationChainId)",
  "event ReturnReleased(bytes32 indexed requestId,bytes32 indexed marketId,address indexed recipient,uint256 grossAmount,uint256 feeAmount,uint256 netAmount,uint8 returnKind)",
  "event FeeClaimed(bytes32 indexed claimId,bytes32 indexed marketId,address indexed claimant,address recipient,uint256 amount)",
  "event ReturnCancellationRecorded(bytes32 indexed requestId,bytes32 indexed marketId,address indexed owner,address recipient,uint256 grossAmount,uint256 feeAmount,uint8 returnKind)",
  "function SOURCE_CHAIN_ID() view returns (uint256)",
  "function relayer() view returns (address)",
  "function getAttestors() view returns (address[])",
  "function isAttestor(address) view returns (bool)",
  "function marketIdByToken(address) view returns (bytes32)",
  "function markets(bytes32) view returns (address token,address creator,uint8 ponsVersion,uint8 decimals,bool active,uint256 lockedBalance,bytes32 listingHash)",
  "function threshold() view returns (uint8)",
  "function deposits(bytes32) view returns (bytes32 marketId,address depositor,address destinationVault,uint256 amount,uint64 createdAt,uint8 purpose,bool completed,bool refunded)",
  "function processedReturns(bytes32) view returns (bool)",
  "function cancelledReturns(bytes32) view returns (bool)",
  "function confirmDeposit(bytes32,bytes32,uint256,bytes32,uint256,bytes[])",
  "function recordReturnCancellation(bytes32,bytes32,address,address,uint256,uint256,uint8,bytes32,uint256,bytes32,uint256,bytes[])",
  "function refundDeposit(bytes32,bytes32,uint256,bytes32,uint256,bytes[])",
];
const marketFactoryAbi = [
  "function marketIdForSource(uint256 sourceChainId,address sourceToken) view returns (bytes32)",
  "function marketTokenById(bytes32 marketId) view returns (address)",
  "function createMarket(uint256 sourceChainId,address sourceToken,string name,string symbol,uint8 tokenDecimals) returns (bytes32 marketId,address token)",
];
const marketTokenAbi = ["function sourceChainId() view returns (uint256)"];
const sourceTokenAbi = ["function name() view returns (string)", "function symbol() view returns (string)"];
const gatewayAbi = [
  "event SourceDepositCompleted(bytes32 indexed depositId,bytes32 indexed marketId,address indexed owner,address userVault,uint256 grossAmount,uint256 feeAmount,uint256 netAmount,uint8 purpose)",
  "event ReturnRequested(bytes32 indexed requestId,bytes32 indexed marketId,address indexed owner,address sourceRecipient,uint256 grossAmount,uint256 feeAmount,uint256 netAmount,uint8 kind)",
  "event DepositCancelled(bytes32 indexed depositId,bytes32 indexed marketId,address indexed owner,address userVault,uint256 grossAmount,uint8 purpose)",
  "function getAttestors() view returns (address[])",
  "function isAttestor(address) view returns (bool)",
  "function threshold() view returns (uint8)",
  "function getSourceChainIds() view returns (uint256[])",
  "function sourceVaultByChain(uint256) view returns (address)",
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
export const sourceInterface = new Interface(sourceAbi);
export const gatewayInterface = new Interface(gatewayAbi);
const SOURCE_EVENTS = ["MarketRegistered", "MarketDeposit", "ReturnReleased", "FeeClaimed", "ReturnCancellationRecorded"];
const DESTINATION_EVENTS = ["SourceDepositCompleted", "ReturnRequested", "DepositCancelled"];

function validAddress(value, key) {
  try {
    return getAddress(value || "");
  } catch {
    throw new Error(`${key} must be a valid EVM address.`);
  }
}

function boundedInteger(value, key, min, max) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) throw new Error(`${key} must be an integer from ${min} to ${max}.`);
  return number;
}

function parseAttestors(env) {
  const services = [1, 2, 3].map((index) => {
    const value = env[`ARITHMOS_MARKET_ATTESTOR_${index}_URL`];
    const apiToken = env[`ARITHMOS_MARKET_ATTESTOR_${index}_API_TOKEN`] || "";
    if (!value || apiToken.length < 32) throw new Error(`Market attestor ${index} URL and private API token are required.`);
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error(`Market attestor ${index} URL must not contain credentials or query parameters.`);
    }
    return { url: url.toString().replace(/\/$/, ""), apiToken };
  });
  if (new Set(services.map((service) => service.url)).size !== 3) throw new Error("All three market attestors must use distinct service URLs.");
  return services;
}

export function readSystemBRelayerConfig(env = process.env) {
  const volumeDir = env.ARITHMOS_VOLUME_DIR || "/var/lib/arithmos";
  const keyFile = env.ARITHMOS_MARKET_RELAYER_KEY_FILE || `${volumeDir}/market-relayer-key`;
  const cursorFile = env.ARITHMOS_SYSTEM_B_CURSOR_FILE || `${volumeDir}/system-b-relayer-cursors.json`;
  if (!keyFile.startsWith(`${volumeDir}/`) || !cursorFile.startsWith(`${volumeDir}/`)) {
    throw new Error("Relayer keys and cursors must be stored inside the persistent volume.");
  }
  const recoveryToken = env.ARITHMOS_MARKET_RELAYER_RECOVERY_TOKEN || "";
  if (recoveryToken.length < 32) throw new Error("Relayer recovery API token must be at least 32 characters.");
  const userActionToken = env.ARITHMOS_MARKET_USER_API_TOKEN || "";
  if (userActionToken && userActionToken.length < 32) throw new Error("Market user-transaction API token must be at least 32 characters.");
  const activationToken = env.ARITHMOS_ACTIVATOR_API_TOKEN || "";
  const destinationRpcUrl = new URL(env.ARITHMOS_RPC_URL || DEFAULT_DESTINATION_RPC);
  const startBlocks = JSON.parse(env.ARITHMOS_SOURCE_START_BLOCKS || "{}");
  return {
    host: env.HOST || "0.0.0.0",
    port: boundedInteger(env.PORT || 8080, "PORT", 0, 65535),
    volumeDir,
    keyFile,
    cursorFile,
    destinationRpcUrl: destinationRpcUrl.toString().replace(/\/$/, ""),
    marketTokenFactoryAddress: validAddress(env.ARITHMOS_MARKET_TOKEN_FACTORY_ADDRESS, "ARITHMOS_MARKET_TOKEN_FACTORY_ADDRESS"),
    userVaultFactoryAddress: validAddress(env.ARITHMOS_USER_VAULT_FACTORY_ADDRESS, "ARITHMOS_USER_VAULT_FACTORY_ADDRESS"),
    backingVaultAddress: validAddress(env.ARITHMOS_BACKING_VAULT_ADDRESS, "ARITHMOS_BACKING_VAULT_ADDRESS"),
    actionVerifierAddress: validAddress(env.ARITHMOS_ACTION_VERIFIER_ADDRESS, "ARITHMOS_ACTION_VERIFIER_ADDRESS"),
    nativeFaucetAddress: env.ARITHMOS_NATIVE_FAUCET_ADDRESS ? validAddress(env.ARITHMOS_NATIVE_FAUCET_ADDRESS, "ARITHMOS_NATIVE_FAUCET_ADDRESS") : null,
    gatewayAddress: validAddress(env.ARITHMOS_MARKET_GATEWAY_ADDRESS, "ARITHMOS_MARKET_GATEWAY_ADDRESS"),
    relayerAddress: validAddress(env.ARITHMOS_MARKET_RELAYER_ADDRESS, "ARITHMOS_MARKET_RELAYER_ADDRESS"),
    destinationStartBlock: boundedInteger(env.ARITHMOS_MARKET_DESTINATION_START_BLOCK || 0, "ARITHMOS_MARKET_DESTINATION_START_BLOCK", 0, Number.MAX_SAFE_INTEGER),
    // Optional per-chain confirmation overrides, e.g. {"1": 12}; registry default otherwise.
    sourceConfirmations: Object.fromEntries(Object.entries(JSON.parse(env.ARITHMOS_SOURCE_CONFIRMATIONS || "{}"))
      .map(([id, value]) => [Number(id), boundedInteger(value, `confirmations ${id}`, 1, 100_000)])),
    startBlocks: Object.fromEntries(Object.entries(startBlocks).map(([id, block]) => [Number(id), boundedInteger(block, `start block ${id}`, 0, Number.MAX_SAFE_INTEGER)])),
    destinationConfirmations: boundedInteger(env.ARITHMOS_MARKET_CONFIRMATIONS || 12, "ARITHMOS_MARKET_CONFIRMATIONS", 1, 100_000),
    pollIntervalMs: boundedInteger(env.ARITHMOS_MARKET_POLL_INTERVAL_MS || POLL_INTERVAL_MS, "ARITHMOS_MARKET_POLL_INTERVAL_MS", 1_000, 3_600_000),
    attestors: parseAttestors(env),
    recoveryToken,
    userActionToken,
    activationToken: activationToken.length >= 32 ? activationToken : "",
    userLedgerWritesEnabled: env.ARITHMOS_MARKET_USER_LEDGER_WRITES_ENABLED === "true",
    userActionsEnabled: env.ARITHMOS_MARKET_USER_ACTIONS_ENABLED === "true",
    marketDepositsEnabled: env.ARITHMOS_MARKET_DEPOSIT_WRITES_ENABLED !== "false",
    marketRegistrationEnabled: env.ARITHMOS_MARKET_REGISTRATION_ENABLED !== "false",
  };
}

const safeJson = (value) => JSON.stringify(value, (_key, entry) => (typeof entry === "bigint" ? entry.toString() : entry));

function authorized(request, token) {
  if (!token) return false;
  const match = /^Bearer ([\x21-\x7e]+)$/.exec(request.headers.authorization || "");
  if (!match) return false;
  const presented = Buffer.from(match[1]);
  const expected = Buffer.from(token);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

async function ensurePersistentVolume(volumeDir) {
  const mounts = await readFile("/proc/mounts", "utf8");
  if (!mounts.split("\n").some((line) => line.split(/\s+/)[1] === volumeDir)) throw new Error(`${volumeDir} is not mounted as a persistent volume.`);
}

async function loadRelayerWallet(config) {
  const info = await stat(config.keyFile);
  if (!info.isFile() || (info.mode & 0o077) !== 0) throw new Error("Market relayer key must have mode 0600.");
  const key = (await readFile(config.keyFile, "utf8")).trim();
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(key)) throw new Error("Market relayer key file is invalid.");
  const wallet = new Wallet(key);
  if (wallet.address.toLowerCase() !== config.relayerAddress.toLowerCase()) throw new Error("Market relayer key does not match its configured public address.");
  return wallet;
}

function emptyState(config) {
  return {
    system: "B",
    gatewayAddress: config.gatewayAddress.toLowerCase(),
    marketTokenFactoryAddress: config.marketTokenFactoryAddress.toLowerCase(),
    destinationNextBlock: config.destinationStartBlock,
    destinationEvents: [],
    recoveryEvents: [],
    lanes: {},
  };
}

async function saveStateFile(file, state) {
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  await writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await rename(temp, file);
}

async function loadStateFile(config) {
  try {
    const state = JSON.parse(await readFile(config.cursorFile, "utf8"));
    if (state.system !== "B" || state.gatewayAddress !== config.gatewayAddress.toLowerCase()
        || state.marketTokenFactoryAddress !== config.marketTokenFactoryAddress.toLowerCase()) {
      throw new Error("Stored relayer cursors belong to a different deployment.");
    }
    return state;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    const initial = emptyState(config);
    await saveStateFile(config.cursorFile, initial);
    return initial;
  }
}

async function readEvents(provider, address, iface, eventNames, fromBlock, toBlock) {
  const output = [];
  // One request per block range: the topic filter matches any of the lane's events. Public RPCs
  // rate-limit eth_getLogs, so separate requests per event were the first thing to hit the limit.
  const wanted = new Set(eventNames);
  const topicHashes = eventNames.map((name) => iface.getEvent(name).topicHash);
  const logs = await provider.getLogs({ address, fromBlock, toBlock, topics: [topicHashes] });
  for (const log of logs) {
      const parsed = iface.parseLog(log);
      if (!parsed || !wanted.has(parsed.name)) continue;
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
  return output.sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
}

const eventKey = (event) => `${event.transactionHash.toLowerCase()}:${event.logIndex}`;
function addEvent(queue, event) {
  if (!queue.some((item) => eventKey(item) === eventKey(event))) queue.push(event);
}
const removeEvent = (queue, event) => queue.filter((item) => eventKey(item) !== eventKey(event));

async function fetchAttestorJson(service, proofType, body, fetchImpl) {
  const response = await fetchImpl(`${service.url}/attest/${proofType}`, {
    method: "POST",
    headers: { authorization: `Bearer ${service.apiToken}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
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

/** Simple async mutex: runs tasks one at a time in submission order. */
function createQueue() {
  let tail = Promise.resolve();
  return (task) => {
    const run = tail.then(task, task);
    tail = run.catch(() => {});
    return run;
  };
}

async function readJsonRequest(request) {
  if (!request.headers["content-type"]?.toLowerCase().startsWith("application/json")) throw new Error("Content-Type must be application/json.");
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 16 * 1024) throw new Error("Request body is too large.");
    chunks.push(chunk);
  }
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "null");
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Request body must be a JSON object.");
  return body;
}

// Raw call: ethers briefly caches getBlockNumber(), which can lag fresh blocks.
const latestBlock = async (provider) => Number(await provider.send("eth_blockNumber", []));

const isTxHash = (value) => typeof value === "string" && /^0x[0-9a-fA-F]{64}$/.test(value);

export async function createSystemBRelayer(options = {}) {
  const config = options.config || readSystemBRelayerConfig();
  if (options.skipVolumeCheck !== true) await (options.ensurePersistentVolume || ensurePersistentVolume)(config.volumeDir);
  const wallet = options.wallet || await loadRelayerWallet(config);
  const destinationProvider = options.destinationProvider || createMarketRpcProvider(config.destinationRpcUrl, ARITHMOS_MARKET_CHAIN_ID);
  const sources = options.sourceProviders || createSourceProviderPool();
  const fetchImpl = options.fetchImpl || fetch;
  const logger = options.logger || console;
  const saveState = options.saveState || saveStateFile;
  if ((await destinationProvider.getNetwork()).chainId !== ARITHMOS_MARKET_CHAIN_ID) throw new Error("Arithmos RPC chain ID mismatch.");
  const destinationSigner = wallet.connect(destinationProvider);
  const gateway = new Contract(config.gatewayAddress, gatewayAbi, destinationSigner);
  const gatewayReader = new Contract(config.gatewayAddress, gatewayAbi, destinationProvider);
  const marketFactory = new Contract(config.marketTokenFactoryAddress, marketFactoryAbi, destinationSigner);
  const marketFactoryReader = new Contract(config.marketTokenFactoryAddress, marketFactoryAbi, destinationProvider);
  const destinationQueue = createQueue();
  let state = await (options.loadState || loadStateFile)(config);
  const laneStatus = new Map();
  const marketChainCache = new Map();
  let running = false;
  let stopped = false;
  let timer = null;
  let lastError = null;
  let lastCycleAt = null;
  // Attestor reachability for the status page, checked at most every 30 seconds.
  let attestorHealth = { at: 0, value: [] };
  async function attestorStatuses() {
    if (Date.now() - attestorHealth.at < 30_000) return attestorHealth.value;
    const value = await Promise.all(config.attestors.map(async (service, index) => {
      try {
        const response = await fetchImpl(`${service.url}/healthz`, { signal: AbortSignal.timeout(4_000) });
        const body = await response.json().catch(() => ({}));
        return { index: index + 1, ok: response.ok && body.status === "ok", address: body.attestor ?? null };
      } catch {
        return { index: index + 1, ok: false, address: null };
      }
    }));
    attestorHealth = { at: Date.now(), value };
    return value;
  }

  // Lanes run concurrently; writes are chained so each one completes before the next starts.
  let saving = Promise.resolve();
  const persist = () => {
    const next = saving.catch(() => undefined).then(() => saveState(config.cursorFile, state));
    saving = next;
    return next;
  };
  const confirmationsFor = (chainId) => config.sourceConfirmations?.[chainId] ?? chainById(chainId)?.confirmations ?? DEFAULT_CONFIRMATIONS;

  async function lane(chainId) {
    const id = Number(chainId);
    const vaultAddress = getAddress(await gatewayReader.sourceVaultByChain(BigInt(id)));
    if (vaultAddress === ZERO) throw new Error(`Chain ${id} is not active in the hub.`);
    const provider = await sources.get(id);
    return {
      chainId: id,
      provider,
      vaultAddress,
      reader: new Contract(vaultAddress, sourceAbi, provider),
      writer: new Contract(vaultAddress, sourceAbi, wallet.connect(provider)),
      confirmations: confirmationsFor(id),
    };
  }

  async function marketChainId(marketId) {
    const key = String(marketId).toLowerCase();
    if (marketChainCache.has(key)) return marketChainCache.get(key);
    const token = await marketFactoryReader.marketTokenById(marketId);
    if (getAddress(token) === ZERO) throw new Error("Unknown Arithmos market.");
    const chainId = Number(await new Contract(token, marketTokenAbi, destinationProvider).sourceChainId());
    marketChainCache.set(key, chainId);
    return chainId;
  }

  async function collectQuorum(currentLane, proofType, body) {
    const [sourceThreshold, destinationThreshold] = await Promise.all([currentLane.reader.threshold(), gatewayReader.threshold()]);
    if (sourceThreshold !== 2n || destinationThreshold !== 2n) throw new Error("Bridge contracts must use the configured 2-of-3 attestor threshold.");
    const results = await Promise.allSettled(config.attestors.map((service) => fetchAttestorJson(service, proofType, { ...body, sourceChainId: currentLane.chainId }, fetchImpl)));
    const signatures = [];
    let referenceHash = null;
    for (const result of results) {
      if (result.status !== "fulfilled") continue;
      const attestation = result.value;
      try {
        const domainChainId = BigInt(attestation.domain.chainId);
        const expected = domainChainId === BigInt(currentLane.chainId)
          ? currentLane.vaultAddress
          : domainChainId === ARITHMOS_MARKET_CHAIN_ID ? config.gatewayAddress : null;
        if (!expected || getAddress(attestation.domain.verifyingContract) !== getAddress(expected)) continue;
        const payloadHash = TypedDataEncoder.hash(attestation.domain, attestation.types, attestation.value);
        const signer = getAddress(verifyTypedData(attestation.domain, attestation.types, attestation.value, attestation.signature));
        const [sourceMember, destinationMember] = await Promise.all([currentLane.reader.isAttestor(signer), gatewayReader.isAttestor(signer)]);
        if (!sourceMember || !destinationMember || signatures.some((item) => item.signer === signer)) continue;
        if (referenceHash && referenceHash !== payloadHash) continue;
        referenceHash = payloadHash;
        signatures.push({ signer, signature: attestation.signature, attestation });
      } catch {
        continue;
      }
    }
    if (signatures.length < 2) throw new Error(`Only ${signatures.length} matching valid attestations were received.`);
    const sorted = signatures.sort((a, b) => a.signer.toLowerCase().localeCompare(b.signer.toLowerCase())).slice(0, 2);
    return { value: sorted[0].attestation.value, signatures: sorted.map((item) => item.signature), domain: sorted[0].attestation.domain };
  }

  async function submitSource(currentLane, build) {
    const transaction = await build(currentLane.writer);
    const receipt = await transaction.wait(currentLane.confirmations);
    if (!receipt || receipt.status !== 1) throw new Error("Source-chain transaction failed.");
  }

  function submitDestination(build) {
    return destinationQueue(async () => {
      const transaction = await build();
      const receipt = await transaction.wait(config.destinationConfirmations);
      if (!receipt || receipt.status !== 1) throw new Error("Arithmos transaction failed.");
    });
  }

  const depositProof = (value) => ({
    depositId: value.depositId, marketId: value.marketId, sourceToken: value.sourceToken, depositor: value.depositor,
    destinationVault: value.destinationVault, amount: value.amount, purpose: value.purpose, sourceChainId: value.sourceChainId,
    destinationChainId: value.destinationChainId, sourceVault: value.sourceVault, sourceTxHash: value.sourceTxHash,
    logIndex: value.logIndex, sourceBlockHash: value.sourceBlockHash, deadline: value.deadline,
  });
  const eventBody = (event) => ({ transactionHash: event.transactionHash, logIndex: event.logIndex });

  async function processSourceEvent(currentLane, event) {
    if (event.type === "MarketRegistered") {
      if (!config.marketRegistrationEnabled) return "defer";
      const market = await currentLane.reader.markets(event.args.marketId);
      if (!market.active || market.token.toLowerCase() !== event.args.sourceToken.toLowerCase()) {
        throw new Error("Registered market details do not match the source vault record.");
      }
      const marketId = await marketFactoryReader.marketIdForSource(BigInt(currentLane.chainId), event.args.sourceToken);
      if (marketId.toLowerCase() !== event.args.marketId.toLowerCase()) throw new Error("Source and Arithmos market IDs do not match.");
      if (getAddress(await marketFactoryReader.marketTokenById(marketId)) !== ZERO) return "done";
      let name;
      let symbol;
      if (event.args.sourceToken.toLowerCase() === NATIVE_TOKEN.toLowerCase()) {
        ({ name, symbol } = chainById(currentLane.chainId).native);
      } else {
        const token = new Contract(event.args.sourceToken, sourceTokenAbi, currentLane.provider);
        [name, symbol] = await Promise.all([token.name(), token.symbol()]);
      }
      const marketName = arithmosMarketName(name, symbol);
      if (!marketName) throw new Error("The source token name/symbol cannot be mirrored within Arithmos limits.");
      await submitDestination(() => marketFactory.createMarket(BigInt(currentLane.chainId), event.args.sourceToken, marketName, symbol, market.decimals));
      marketChainCache.set(String(marketId).toLowerCase(), currentLane.chainId);
      return "done";
    }
    if (event.type === "MarketDeposit") {
      if (!config.marketDepositsEnabled) return "defer";
      const record = await currentLane.reader.deposits(event.args.depositId);
      if (record.completed || record.refunded) return "done";
      if (await gatewayReader.processedDeposits(event.args.depositId) || await gatewayReader.cancelledDeposits(event.args.depositId)) return "done";
      const quorum = await collectQuorum(currentLane, "deposit-credit", eventBody(event));
      await submitDestination(() => gateway.completeDeposit(depositProof(quorum.value), quorum.signatures));
      return "done";
    }
    if (event.type === "ReturnReleased") {
      if ((await gatewayReader.pendingReturns(event.args.requestId)).status !== 1n) return "done";
      const { value, signatures } = await collectQuorum(currentLane, "return-finalization", eventBody(event));
      await submitDestination(() => gateway.finalizeReturn(value.requestId, value.sourceTxHash, value.logIndex, value.sourceBlockHash, value.deadline, signatures));
      return "done";
    }
    if (event.type === "FeeClaimed") {
      if (await gatewayReader.processedFeeClaims(event.args.claimId)) return "done";
      const { value, signatures } = await collectQuorum(currentLane, "fee-claim", eventBody(event));
      await submitDestination(() => gateway.burnFeeClaim(value.claimId, value.marketId, value.claimant, value.amount, value.sourceTxHash, value.logIndex, value.sourceBlockHash, value.deadline, signatures));
      return "done";
    }
    if (event.type === "ReturnCancellationRecorded") {
      if ((await gatewayReader.pendingReturns(event.args.requestId)).status !== 1n) return "done";
      const { value, signatures } = await collectQuorum(currentLane, "return-cancel", eventBody(event));
      await submitDestination(() => gateway.cancelReturn(value.requestId, value.sourceTxHash, value.logIndex, value.sourceBlockHash, value.deadline, signatures));
      return "done";
    }
    return "done";
  }

  async function processDestinationEvent(event) {
    if (event.type === "ReturnRequested") return "done"; // users submit their own source release
    const currentLane = await lane(await marketChainId(event.args.marketId));
    if (event.type === "SourceDepositCompleted") {
      const record = await currentLane.reader.deposits(event.args.depositId);
      if (record.completed || record.refunded) return "done";
      const { value, signatures } = await collectQuorum(currentLane, "deposit-confirmation", eventBody(event));
      await submitSource(currentLane, (vault) => vault.confirmDeposit(value.depositId, value.arithmosTxHash ?? value.destinationTxHash,
        value.logIndex, value.arithmosBlockHash ?? value.destinationBlockHash, value.deadline, signatures));
      return "done";
    }
    if (event.type === "DepositCancelled") {
      const record = await currentLane.reader.deposits(event.args.depositId);
      if (record.completed || record.refunded) return "done";
      const { value, signatures } = await collectQuorum(currentLane, "deposit-refund", eventBody(event));
      await submitSource(currentLane, (vault) => vault.refundDeposit(value.depositId, value.arithmosTxHash, value.logIndex, value.arithmosBlockHash, value.deadline, signatures));
      return "done";
    }
    return "done";
  }

  async function processRecoveryEvent(event) {
    const currentLane = await lane(event.sourceChainId ?? await marketChainId(event.args.marketId));
    if (event.type === "MarketDepositRecoveryRequest") {
      const record = await currentLane.reader.deposits(event.args.depositId);
      if (record.completed || record.refunded) return "done";
      if (await gatewayReader.processedDeposits(event.args.depositId) || await gatewayReader.cancelledDeposits(event.args.depositId)) return "done";
      const quorum = await collectQuorum(currentLane, "deposit-cancel", eventBody(event));
      await submitDestination(() => gateway.cancelDeposit(depositProof(quorum.value), quorum.signatures));
      return "done";
    }
    if (event.type === "ReturnRequestedRecoveryRequest") {
      if (await currentLane.reader.processedReturns(event.args.requestId) || await currentLane.reader.cancelledReturns(event.args.requestId)) return "done";
      const { value, signatures } = await collectQuorum(currentLane, "return-cancel-marker", eventBody(event));
      await submitSource(currentLane, (vault) => vault.recordReturnCancellation(value.requestId, value.marketId, value.owner, value.recipient,
        value.grossAmount, value.feeAmount, value.returnKind, value.arithmosTxHash, value.logIndex, value.arithmosBlockHash, value.deadline, signatures));
      return "done";
    }
    return "done";
  }

  // If the lane's RPC refuses eth_getLogs (rate limit, range limit), try the chain's other
  // registry RPCs for that range before giving up on the cycle.
  const backupLogProviders = new Map();
  async function readLaneEvents(currentLane, from, to) {
    try {
      return await readEvents(currentLane.provider, currentLane.vaultAddress, sourceInterface, SOURCE_EVENTS, from, to);
    } catch (firstError) {
      if (options.sourceProviders) throw firstError;
      if (!backupLogProviders.has(currentLane.chainId)) {
        backupLogProviders.set(currentLane.chainId, (chainById(currentLane.chainId)?.rpcUrls ?? [])
          .map((url) => createMarketRpcProvider(url, BigInt(currentLane.chainId))));
      }
      for (const provider of backupLogProviders.get(currentLane.chainId)) {
        try {
          return await readEvents(provider, currentLane.vaultAddress, sourceInterface, SOURCE_EVENTS, from, to);
        } catch {
          // next RPC
        }
      }
      throw firstError;
    }
  }

  async function scanLane(currentLane) {
    const laneState = state.lanes[currentLane.chainId];
    const latest = await latestBlock(currentLane.provider);
    const safeBlock = latest - currentLane.confirmations + 1;
    const status = laneStatus.get(currentLane.chainId);
    if (status) {
      status.latestBlock = latest;
      status.confirmations = currentLane.confirmations;
    }
    for (let from = laneState.nextBlock; from <= safeBlock; from += LOG_CHUNK_SIZE) {
      const to = Math.min(from + LOG_CHUNK_SIZE - 1, safeBlock);
      for (const event of await readLaneEvents(currentLane, from, to)) {
        addEvent(laneState.events, event);
      }
      laneState.nextBlock = to + 1;
      await persist();
    }
  }

  async function runLane(chainId) {
    const status = laneStatus.get(chainId) || { error: null, failingSince: null };
    laneStatus.set(chainId, status);
    try {
      const currentLane = await lane(chainId);
      if (!state.lanes[chainId]) {
        const latest = await latestBlock(currentLane.provider);
        const start = config.startBlocks[chainId] ?? Math.max(0, latest - NEW_LANE_LOOKBACK_BLOCKS);
        state.lanes[chainId] = { vault: currentLane.vaultAddress.toLowerCase(), nextBlock: start, events: [] };
        await persist();
      }
      if (state.lanes[chainId].vault !== currentLane.vaultAddress.toLowerCase()) throw new Error("Lane vault changed; refusing to continue.");
      await scanLane(currentLane);
      const laneState = state.lanes[chainId];
      for (const event of [...laneState.events]) {
        try {
          if ((await processSourceEvent(currentLane, event)) === "done") laneState.events = removeEvent(laneState.events, event);
          await persist();
        } catch (error) {
          status.error = error?.message || "Lane step failed.";
          logger.warn?.(`Lane ${chainId} ${event.type} deferred: ${status.error}`);
        }
      }
      status.balance = (await currentLane.provider.getBalance(wallet.address)).toString();
      if (!status.error) status.failingSince = null;
      status.nextBlock = laneState.nextBlock;
      status.queued = laneState.events.length;
    } catch (error) {
      status.error = error?.message || "Lane cycle failed.";
      status.failingSince ??= Date.now();
      logger.error?.(`Lane ${chainId} cycle failed: ${status.error}`);
    }
  }

  async function runOnce() {
    if (running || stopped) return;
    running = true;
    try {
      const chainIds = (await gatewayReader.getSourceChainIds()).map(Number);
      for (const status of laneStatus.values()) status.error = null;
      await Promise.all(chainIds.map((chainId) => runLane(chainId)));
      const latest = await latestBlock(destinationProvider);
      const safeBlock = latest - config.destinationConfirmations + 1;
      for (let from = state.destinationNextBlock; from <= safeBlock; from += LOG_CHUNK_SIZE) {
        const to = Math.min(from + LOG_CHUNK_SIZE - 1, safeBlock);
        for (const event of await readEvents(destinationProvider, config.gatewayAddress, gatewayInterface, DESTINATION_EVENTS, from, to)) {
          addEvent(state.destinationEvents, event);
        }
        state.destinationNextBlock = to + 1;
        await persist();
      }
      for (const queue of ["destinationEvents", "recoveryEvents"]) {
        const processor = queue === "destinationEvents" ? processDestinationEvent : processRecoveryEvent;
        for (const event of [...state[queue]]) {
          try {
            if ((await processor(event)) === "done") state[queue] = removeEvent(state[queue], event);
            await persist();
          } catch (error) {
            logger.warn?.(`Relay ${event.type} deferred: ${error?.message || "step failed"}`);
          }
        }
      }
      lastError = null;
      lastCycleAt = Date.now();
    } catch (error) {
      lastError = error?.message || "Relayer cycle failed.";
      logger.error?.(`System B relayer cycle failed: ${lastError}`);
    } finally {
      running = false;
    }
  }

  async function relayFeeQuote(chainId) {
    const currentLane = await lane(chainId);
    const fee = await quoteTransactionCost({
      chainId: currentLane.chainId,
      provider: currentLane.provider,
      gas: CONFIRM_DEPOSIT_GAS,
      from: wallet.address,
      to: currentLane.vaultAddress,
    });
    const latest = await currentLane.provider.getBlock("latest");
    const deadline = BigInt((latest?.timestamp ?? Math.floor(Date.now() / 1000)) + RELAY_QUOTE_TTL_SECONDS);
    const domain = { name: "Arithmos Source Market Vault", version: domainVersions().sourceVault, chainId: currentLane.chainId, verifyingContract: currentLane.vaultAddress };
    const signature = await wallet.signTypedData(domain, { RelayQuote: [{ name: "fee", type: "uint256" }, { name: "deadline", type: "uint256" }] }, { fee, deadline });
    return { chainId: currentLane.chainId, vault: currentLane.vaultAddress, fee, deadline, signature };
  }

  async function releaseProof(body) {
    if (!isTxHash(body.transactionHash) || !Number.isSafeInteger(body.logIndex) || body.logIndex < 0) throw new Error("Provide the Arithmos transactionHash and logIndex of the Unshield request.");
    const receipt = await destinationProvider.getTransactionReceipt(body.transactionHash);
    const log = receipt?.logs.find((item) => item.index === body.logIndex);
    if (!receipt || receipt.status !== 1 || !log || getAddress(log.address) !== config.gatewayAddress) throw new Error("That log is not a gateway Unshield request.");
    const parsed = gatewayInterface.parseLog(log);
    if (parsed?.name !== "ReturnRequested") throw new Error("That log is not a gateway Unshield request.");
    const currentLane = await lane(await marketChainId(parsed.args.marketId));
    const { value, signatures } = await collectQuorum(currentLane, "return-release", body);
    return {
      chainId: currentLane.chainId,
      vault: currentLane.vaultAddress,
      args: [value.requestId, value.marketId, value.owner, value.recipient, value.grossAmount, value.feeAmount, value.returnKind,
        value.arithmosTxHash, value.logIndex, value.arithmosBlockHash, value.deadline, signatures],
    };
  }

  async function registrationQuorum(body) {
    const chainId = Number(body.sourceChainId);
    if (!/^0x[0-9a-fA-F]{40}$/.test(body.token || "") || !/^0x[0-9a-fA-F]{40}$/.test(body.creator || "")
        || !/^0x[0-9a-fA-F]{64}$/.test(body.listingHash || "") || !Number.isSafeInteger(Number(body.deadline)) || !Number.isSafeInteger(chainId)) {
      throw new Error("Market registration fields are invalid.");
    }
    const currentLane = await lane(chainId);
    const request = { token: getAddress(body.token), creator: getAddress(body.creator), listingHash: body.listingHash, deadline: String(body.deadline) };
    const { value, signatures } = await collectQuorum(currentLane, "market-registration", request);
    if (getAddress(value.token) !== request.token || getAddress(value.creator) !== request.creator
        || String(value.deadline) !== request.deadline || value.listingHash.toLowerCase() !== request.listingHash.toLowerCase()) {
      throw new Error("Attested registration does not match the request.");
    }
    // nameHash and symbolHash let a V3 native-coin registration call registerNativeMarket.
    return { chainId, vault: currentLane.vaultAddress, ponsVersion: Number(value.ponsVersion), listingHash: value.listingHash, deadline: String(value.deadline),
      nameHash: value.nameHash, symbolHash: value.symbolHash, signatures };
  }

  const server = createServer(async (request, response) => {
    const send = (status, body) => {
      response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
      response.end(safeJson(body));
    };
    const url = new URL(request.url || "/", "http://localhost");
    try {
      if (request.method === "GET" && url.pathname === "/healthz") {
        const lanes = Object.fromEntries([...laneStatus.entries()].map(([id, status]) => [id, {
          nextBlock: status.nextBlock, latestBlock: status.latestBlock ?? null, confirmations: status.confirmations ?? null,
          queued: status.queued, balance: status.balance, error: status.error,
          failingSince: status.failingSince ? new Date(status.failingSince).toISOString() : null,
        }]));
        // Only an Arithmos-side failure marks the whole relayer degraded; one source chain's RPC
        // trouble is reported per lane so the other chains keep working.
        const degraded = Boolean(lastError);
        const degradedLanes = [...laneStatus.entries()]
          .filter(([, status]) => status.failingSince && Date.now() - status.failingSince > 5 * 60_000)
          .map(([id]) => Number(id));
        const userToken = Boolean(config.userActionToken);
        return send(degraded ? 503 : 200, {
          status: degraded ? "degraded" : "ok", system: "B", relayerAddress: config.relayerAddress, error: lastError,
          lastCycleAt: lastCycleAt ? new Date(lastCycleAt).toISOString() : null, attestors: await attestorStatuses(),
          destinationNextBlock: state.destinationNextBlock, queuedDestinationEvents: state.destinationEvents.length, lanes, degradedLanes,
          userLedgerSetupEnabled: Boolean(config.userLedgerWritesEnabled && userToken),
          userActionsEnabled: Boolean(config.userActionsEnabled && userToken),
          faucetClaimEnabled: Boolean(config.nativeFaucetAddress && config.userLedgerWritesEnabled && userToken),
          marketDepositsEnabled: true,
          marketRegistrationEnabled: Boolean(config.marketRegistrationEnabled && userToken),
        });
      }
      if (request.method === "GET" && url.pathname === "/quotes/relay-fee") {
        return send(200, await relayFeeQuote(Number(url.searchParams.get("chainId"))));
      }
      if (request.method === "POST" && url.pathname === "/relay/rescan") {
        if (!authorized(request, config.recoveryToken)) return send(401, { error: "Unauthorized." });
        void runOnce();
        return send(202, { status: "queued" });
      }
      if (request.method === "POST" && url.pathname === "/lanes/start-block") {
        // The activator reports a new chain's vault deployment block so its lane starts there.
        if (!authorized(request, config.activationToken)) return send(401, { error: "Unauthorized." });
        const body = await readJsonRequest(request);
        const chainId = Number(body.chainId);
        const block = Number(body.blockNumber);
        if (!Number.isSafeInteger(chainId) || !Number.isSafeInteger(block) || block < 0) return send(400, { error: "Provide chainId and blockNumber." });
        if (!state.lanes[chainId]) config.startBlocks[chainId] = block;
        return send(202, { status: "noted" });
      }
      const userEndpoint = ["/transactions/user-ledger", "/transactions/faucet/claim", "/transactions/user-action",
        "/transactions/market-registration-attestations", "/proofs/return-release"].includes(url.pathname);
      if (request.method === "POST" && userEndpoint) {
        if (!config.userActionToken || !authorized(request, config.userActionToken)) return send(401, { error: "Unauthorized." });
        const body = await readJsonRequest(request);
        if (url.pathname === "/transactions/user-ledger") {
          if (!config.userLedgerWritesEnabled) return send(503, { status: "disabled", error: "User Ledger transactions are not enabled." });
          try {
            return send(200, await destinationQueue(() => relayUserLedgerSetup({
              provider: destinationProvider, wallet: destinationSigner, factoryAddress: config.userVaultFactoryAddress,
              verifierAddress: config.actionVerifierAddress, relayerAddress: config.relayerAddress, body,
            })));
          } catch (error) {
            const partial = error instanceof PartialUserLedgerRelayError;
            return send(partial ? 207 : 422, { status: partial ? "partial" : "rejected", error: error?.message || "User Ledger setup failed.",
              account: error?.account, vaultAddress: error?.vaultAddress, transactions: error?.transactions || [] });
          }
        }
        if (url.pathname === "/transactions/faucet/claim") {
          if (!config.nativeFaucetAddress || !config.userLedgerWritesEnabled) return send(503, { status: "disabled", error: "The native ARITHM faucet is not enabled." });
          return send(200, await destinationQueue(() => relayNativeFaucetClaim({
            provider: destinationProvider, wallet, faucetAddress: config.nativeFaucetAddress, relayerAddress: config.relayerAddress, body,
          })));
        }
        if (url.pathname === "/transactions/user-action") {
          if (!config.userActionsEnabled) return send(503, { status: "disabled", error: "Authorized UserVault actions are not enabled." });
          return send(200, await destinationQueue(() => relayUserAction({
            provider: destinationProvider, wallet, userVaultFactoryAddress: config.userVaultFactoryAddress,
            backingVaultAddress: config.backingVaultAddress, relayerAddress: config.relayerAddress, body,
          })));
        }
        if (url.pathname === "/transactions/market-registration-attestations") {
          if (!config.marketRegistrationEnabled) return send(503, { status: "disabled", error: "Market registration attestations are not enabled." });
          return send(200, { status: "attested", ...(await registrationQuorum(body)) });
        }
        if (url.pathname === "/proofs/return-release") return send(200, { status: "attested", ...(await releaseProof(body)) });
      }
      if (request.method === "POST" && ["/relay/deposit-cancel", "/relay/return-cancel"].includes(url.pathname)) {
        if (!authorized(request, config.recoveryToken)) return send(401, { error: "Unauthorized." });
        const body = await readJsonRequest(request);
        if (!isTxHash(body.transactionHash) || !Number.isSafeInteger(body.logIndex)) return send(400, { error: "Provide a transactionHash and logIndex." });
        const isDeposit = url.pathname === "/relay/deposit-cancel";
        let event;
        if (isDeposit) {
          const currentLane = await lane(Number(body.sourceChainId));
          const receipt = await currentLane.provider.getTransactionReceipt(body.transactionHash);
          const log = receipt?.logs.find((item) => item.index === body.logIndex);
          if (!log || getAddress(log.address) !== currentLane.vaultAddress) throw new Error("Recovery log was not emitted by that chain's vault.");
          const parsed = sourceInterface.parseLog(log);
          if (parsed?.name !== "MarketDeposit") throw new Error("Recovery log is not a MarketDeposit event.");
          event = { type: "MarketDepositRecoveryRequest", sourceChainId: currentLane.chainId, transactionHash: receipt.hash, logIndex: body.logIndex,
            blockNumber: receipt.blockNumber, args: { depositId: parsed.args.depositId, marketId: parsed.args.marketId } };
        } else {
          const receipt = await destinationProvider.getTransactionReceipt(body.transactionHash);
          const log = receipt?.logs.find((item) => item.index === body.logIndex);
          if (!log || getAddress(log.address) !== config.gatewayAddress) throw new Error("Recovery log was not emitted by the gateway.");
          const parsed = gatewayInterface.parseLog(log);
          if (parsed?.name !== "ReturnRequested") throw new Error("Recovery log is not a ReturnRequested event.");
          event = { type: "ReturnRequestedRecoveryRequest", transactionHash: receipt.hash, logIndex: body.logIndex,
            blockNumber: receipt.blockNumber, args: { requestId: parsed.args.requestId, marketId: parsed.args.marketId } };
        }
        addEvent(state.recoveryEvents, event);
        await persist();
        void runOnce();
        return send(202, { status: "recovery queued" });
      }
      return send(404, { error: "Not found." });
    } catch (error) {
      return send(422, { status: "rejected", error: error?.message || "Request failed." });
    }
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
      sources.destroyAll?.();
      destinationProvider.destroy?.();
    },
    address: () => server.address(),
    runOnce,
    relayFeeQuote,
    releaseProof,
    registrationQuorum,
    state: () => state,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = readSystemBRelayerConfig();
  await ensurePersistentVolume(config.volumeDir);
  const service = await createSystemBRelayer({ config });
  await service.listen();
  console.info(`System B relayer listening on ${service.address().port}.`);
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, async () => {
      await service.close();
      process.exit(0);
    });
  }
}
