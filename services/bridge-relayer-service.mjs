import { createServer } from "node:http";
import { readFile, rename, stat, writeFile } from "node:fs/promises";
import { timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";
import {
  AbiCoder,
  Contract,
  Interface,
  JsonRpcProvider,
  TypedDataEncoder,
  Wallet,
  getAddress,
  keccak256,
  verifyTypedData,
} from "ethers";
import {
  ARITHMOS_CHAIN_ID,
  verifyDepositForRefund,
  verifyDepositForRelease,
  verifyReturnCancellation,
  verifyReturnForSourceRelease,
} from "./bridge-proof-verifier.mjs";

const ROBINHOOD_RPC = "https://rpc.mainnet.chain.robinhood.com";
const ARITHMOS_RPC = "https://rpc.arithmos.fun";
const RESERVE_ADDRESS = "0x0000000000000000000000000000000000000650";
const POLL_INTERVAL_MS = 10_000;
const LOG_CHUNK_SIZE = 100;
const MAX_ATTESTOR_RESPONSE_BYTES = 32 * 1024;

const reserveAbi = [
  "event ReturnLocked(bytes32 indexed entryId,bytes32 indexed returnId,address indexed sender,address sourceRecipient,uint256 amount)",
  "function getAttestors() view returns (address[])",
  "function threshold() view returns (uint8)",
  "function assets(bytes32) view returns (uint256 sourceChainId,address sourceVault,address sourceToken,uint256 cap,uint256 outstanding,uint8 sourceDecimals,bool isTestAsset,bool active)",
  "function processedProofs(bytes32) view returns (bool)",
  "function returnLocks(bytes32) view returns (bytes32 entryId,address sender,address sourceRecipient,uint256 amount,uint64 createdAt,bool cancelled)",
  "function release(bytes32,bytes32,bytes32,uint256,bytes32,address,address,uint256,uint256,bytes[])",
  "function cancelReturnLock(bytes32,bytes32,uint256,bytes32,uint256,bytes[])",
];

const sourceVaultAbi = [
  "event Deposited(bytes32 indexed entryId,bytes32 indexed assetId,bytes32 indexed depositId,address sender,address destinationRecipient,uint256 amount,uint256 sourceChainId)",
  "function getAttestors() view returns (address[])",
  "function threshold() view returns (uint8)",
  "function assets(bytes32) view returns (address token,uint256 cap,uint256 lockedBalance,uint8 decimals,bool isTestAsset,bool active)",
  "function deposits(bytes32) view returns (bytes32 entryId,address depositor,address destinationRecipient,uint256 amount,uint64 createdAt,bool refunded)",
  "function processedReturns(bytes32) view returns (bool)",
  "function releaseReturn(bytes32,bytes32,address,uint256,bytes32,uint256,bytes32,uint256,bytes[])",
  "function refundDeposit(bytes32,bytes32,uint256,bytes32,uint256,bytes[])",
];

const coder = AbiCoder.defaultAbiCoder();
const sourceVaultInterface = new Interface(sourceVaultAbi);
const reserveInterface = new Interface(reserveAbi);

function validHttpsRpc(value, fallback, officialHost) {
  const url = new URL(value || fallback);
  if (
    url.protocol !== "https:"
      || url.username
      || url.password
      || url.search
      || url.hash
      || (officialHost && url.hostname !== officialHost)
  ) {
    throw new Error("RPC endpoints must be HTTPS public URLs without embedded credentials or query strings.");
  }
  return url.toString().replace(/\/$/, "");
}

function validAddress(value, key, fallback) {
  const candidate = value || fallback;
  if (!candidate) throw new Error(`${key} is required.`);
  try {
    return getAddress(candidate);
  } catch {
    throw new Error(`${key} must be a valid EVM address.`);
  }
}

function integerValue(value, key, min, max) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw new Error(`${key} must be an integer from ${min} to ${max}.`);
  }
  return number;
}

function parseAttestors(env) {
  const attestors = [1, 2, 3].map((index) => {
    const urlValue = env[`ARITHMOS_BRIDGE_ATTESTOR_${index}_URL`];
    const apiToken = env[`ARITHMOS_BRIDGE_ATTESTOR_${index}_API_TOKEN`] || "";
    if (!urlValue || apiToken.length < 32) {
      throw new Error(`Attestor ${index} URL and 32-character API token are required.`);
    }
    const url = new URL(urlValue);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error(`Attestor ${index} URL must not contain credentials or query parameters.`);
    }
    return { url: url.toString().replace(/\/$/, ""), apiToken };
  });
  if (new Set(attestors.map(({ url }) => url)).size !== 3) {
    throw new Error("The three attestor services must have distinct URLs.");
  }
  return attestors;
}

export function readBridgeRelayerConfig(env = process.env) {
  const sourceChainId = BigInt(env.ARITHMOS_ROBINHOOD_CHAIN_ID || 4663);
  const destinationChainId = BigInt(env.ARITHMOS_CHAIN_ID || ARITHMOS_CHAIN_ID);
  if (sourceChainId !== 4_663n || destinationChainId !== ARITHMOS_CHAIN_ID) {
    throw new Error("Bridge relayer chain IDs must be Robinhood 4663 and Arithmos 7777002.");
  }
  const volumeDir = env.ARITHMOS_VOLUME_DIR || "/var/lib/arithmos";
  const keyFile = env.ARITHMOS_BRIDGE_RELAYER_KEY_FILE || `${volumeDir}/bridge-relayer-key`;
  const cursorFile = env.ARITHMOS_BRIDGE_RELAYER_CURSOR_FILE || `${volumeDir}/bridge-relayer-cursors.json`;
  if (!keyFile.startsWith(`${volumeDir}/`) || !cursorFile.startsWith(`${volumeDir}/`)) {
    throw new Error("Relayer key and cursors must be stored inside the persistent volume.");
  }
  return {
    action: env.ARITHMOS_ACTION || "run",
    host: env.HOST || "0.0.0.0",
    port: integerValue(env.PORT || 8080, "PORT", 1, 65535),
    volumeDir,
    keyFile,
    cursorFile,
    sourceRpcUrl: validHttpsRpc(
      env.ARITHMOS_ROBINHOOD_RPC_URL,
      ROBINHOOD_RPC,
      "rpc.mainnet.chain.robinhood.com",
    ),
    destinationRpcUrl: validHttpsRpc(env.ARITHMOS_RPC_URL, ARITHMOS_RPC),
    sourceVaultAddress: validAddress(env.ARITHMOS_BRIDGE_SOURCE_VAULT_ADDRESS, "ARITHMOS_BRIDGE_SOURCE_VAULT_ADDRESS"),
    reserveAddress: validAddress(env.ARITHMOS_BRIDGE_RESERVE_ADDRESS, "ARITHMOS_BRIDGE_RESERVE_ADDRESS", RESERVE_ADDRESS),
    relayerAddress: env.ARITHMOS_BRIDGE_RELAYER_ADDRESS
      ? validAddress(env.ARITHMOS_BRIDGE_RELAYER_ADDRESS, "ARITHMOS_BRIDGE_RELAYER_ADDRESS")
      : null,
    sourceChainId,
    destinationChainId,
    confirmations: integerValue(env.ARITHMOS_BRIDGE_CONFIRMATIONS || 12, "ARITHMOS_BRIDGE_CONFIRMATIONS", 1, 100_000),
    pollIntervalMs: integerValue(env.ARITHMOS_BRIDGE_POLL_INTERVAL_MS || POLL_INTERVAL_MS, "ARITHMOS_BRIDGE_POLL_INTERVAL_MS", 3_000, 3_600_000),
    sourceStartBlock: integerValue(env.ARITHMOS_ROBINHOOD_VAULT_START_BLOCK, "ARITHMOS_ROBINHOOD_VAULT_START_BLOCK", 0, Number.MAX_SAFE_INTEGER),
    destinationStartBlock: integerValue(env.ARITHMOS_RESERVE_START_BLOCK, "ARITHMOS_RESERVE_START_BLOCK", 0, Number.MAX_SAFE_INTEGER),
    attestors: parseAttestors(env),
    recoveryApiToken: env.ARITHMOS_BRIDGE_RECOVERY_API_TOKEN || "",
    apiHost: env.HOST || "0.0.0.0",
    port: integerValue(env.PORT || 8080, "PORT", 1, 65535),
  };
}

function authorized(request, token) {
  if (token.length < 32) return false;
  const match = /^Bearer ([\x21-\x7e]+)$/.exec(request.headers.authorization || "");
  if (!match) return false;
  const presented = Buffer.from(match[1]);
  const expected = Buffer.from(token);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

async function readRecoveryRequest(request) {
  if (!request.headers["content-type"]?.toLowerCase().startsWith("application/json")) {
    throw new Error("Content-Type must be application/json.");
  }
  let size = 0;
  const chunks = [];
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
  ) {
    throw new Error("Provide a transactionHash and non-negative integer logIndex.");
  }
  return body;
}

async function ensurePersistentVolume(volumeDir, mountTablePath) {
  const mountTable = await readFile(mountTablePath, "utf8");
  if (!mountTable.split("\n").some((line) => line.split(/\s+/)[1] === volumeDir)) {
    throw new Error(`${volumeDir} is not mounted as a persistent volume.`);
  }
}

async function readRelayerWallet(keyFile, expectedAddress) {
  const keyStat = await stat(keyFile);
  if (!keyStat.isFile() || (keyStat.mode & 0o077) !== 0) {
    throw new Error("Relayer key must be a private regular file with mode 0600.");
  }
  const key = (await readFile(keyFile, "utf8")).trim();
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(key)) throw new Error("Relayer key file has an invalid format.");
  const wallet = new Wallet(key);
  if (wallet.address.toLowerCase() !== expectedAddress.toLowerCase()) {
    throw new Error("Relayer key does not match ARITHMOS_BRIDGE_RELAYER_ADDRESS.");
  }
  return wallet;
}

async function saveCursors(cursorFile, cursors) {
  const tempFile = `${cursorFile}.${process.pid}.tmp`;
  await writeFile(tempFile, `${JSON.stringify(cursors, null, 2)}\n`, { mode: 0o600 });
  await rename(tempFile, cursorFile);
}

async function loadCursors(config) {
  const identity = {
    sourceChainId: config.sourceChainId.toString(),
    destinationChainId: config.destinationChainId.toString(),
    sourceVaultAddress: config.sourceVaultAddress.toLowerCase(),
    reserveAddress: config.reserveAddress.toLowerCase(),
  };
  try {
    const stored = JSON.parse(await readFile(config.cursorFile, "utf8"));
    for (const [key, expected] of Object.entries(identity)) {
      if (stored[key] !== expected) {
        throw new Error(`Stored relayer cursor ${key} does not match this deployment.`);
      }
    }
    return stored;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const cursors = {
    ...identity,
    nextSourceBlock: config.sourceStartBlock,
    nextDestinationBlock: config.destinationStartBlock,
  };
  await saveCursors(config.cursorFile, cursors);
  return cursors;
}

async function requestAttestation(service, route, transactionHash, logIndex) {
  const response = await fetch(`${service.url}${route}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${service.apiToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ transactionHash, logIndex }),
    signal: AbortSignal.timeout(12_000),
  });
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength > MAX_ATTESTOR_RESPONSE_BYTES) throw new Error("Attestor response exceeded the size limit.");
  if (!response.ok) throw new Error(`Attestor returned HTTP ${response.status}.`);
  try {
    return JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    throw new Error("Attestor returned invalid JSON.");
  }
}

export async function collectQuorum(
  proof,
  services,
  route,
  transactionHash,
  logIndex,
  contract,
  fetchAttestationFn = requestAttestation,
) {
  const [attestors, thresholdValue] = await Promise.all([
    contract.getAttestors(),
    contract.threshold(),
  ]);
  const allowed = new Set(attestors.map((address) => address.toLowerCase()));
  const threshold = Number(thresholdValue);
  const expectedDigest = TypedDataEncoder.hash(proof.domain, proof.types, proof.value);
  const signaturesByAddress = new Map();
  const responses = await Promise.allSettled(
    services.map((service) => fetchAttestationFn(service, route, transactionHash, logIndex)),
  );
  for (const response of responses) {
    if (response.status !== "fulfilled") continue;
    const attestation = response.value;
    try {
      const digest = TypedDataEncoder.hash(attestation.domain, attestation.types, attestation.value);
      if (digest.toLowerCase() !== expectedDigest.toLowerCase()) continue;
      const recovered = verifyTypedData(
        attestation.domain,
        attestation.types,
        attestation.value,
        attestation.signature,
      ).toLowerCase();
      if (!allowed.has(recovered) || signaturesByAddress.has(recovered)) continue;
      signaturesByAddress.set(recovered, attestation.signature);
    } catch {
      continue;
    }
  }
  if (signaturesByAddress.size < threshold) {
    throw new Error(`Attestor quorum unavailable: received ${signaturesByAddress.size} of ${threshold} required signatures.`);
  }
  return [...signaturesByAddress.entries()]
    .sort(([left], [right]) => (BigInt(left) < BigInt(right) ? -1 : 1))
    .slice(0, threshold)
    .map(([, signature]) => signature);
}

function reserveProofId({ sourceChainId, sourceVaultAddress, sourceToken, transactionHash, logIndex }) {
  return keccak256(
    coder.encode(
      ["uint256", "address", "address", "bytes32", "uint256"],
      [sourceChainId, sourceVaultAddress, sourceToken, transactionHash, logIndex],
    ),
  );
}

export async function createBridgeRelayer({
  config,
  sourceProvider,
  destinationProvider,
  relayerWallet,
  fetchAttestation = requestAttestation,
  logger = console,
}) {
  const robinhoodRelayer = relayerWallet.connect(sourceProvider);
  const arithmosRelayer = relayerWallet.connect(destinationProvider);
  const reserveReader = new Contract(config.reserveAddress, reserveAbi, destinationProvider);
  const sourceVaultReader = new Contract(config.sourceVaultAddress, sourceVaultAbi, sourceProvider);
  const reserveWriter = new Contract(config.reserveAddress, reserveAbi, arithmosRelayer);
  const sourceVaultWriter = new Contract(config.sourceVaultAddress, sourceVaultAbi, robinhoodRelayer);
  let cursors = await loadCursors(config);

  async function processDeposit(log) {
    const event = sourceVaultInterface.parseLog(log);
    const [asset, record] = await Promise.all([
      sourceVaultReader.assets(event.args.entryId),
      sourceVaultReader.deposits(event.args.depositId),
    ]);
    if (record.refunded) return;
    const proofId = reserveProofId({
      sourceChainId: config.sourceChainId,
      sourceVaultAddress: config.sourceVaultAddress,
      sourceToken: asset.token,
      transactionHash: log.transactionHash,
      logIndex: log.index,
    });
    if (await reserveReader.processedProofs(proofId)) return;

    const proof = await verifyDepositForRelease({
      sourceProvider,
      destinationProvider,
      sourceVaultAddress: config.sourceVaultAddress,
      reserveAddress: config.reserveAddress,
      transactionHash: log.transactionHash,
      logIndex: log.index,
      requiredConfirmations: config.confirmations,
    });
    const signatures = await collectQuorum(
      proof,
      config.attestors,
      "/attest/deposit",
      log.transactionHash,
      log.index,
      reserveReader,
      fetchAttestation,
    );
    const tx = await reserveWriter.release(
      proof.value.entryId,
      proof.value.sourceDepositId,
      proof.value.sourceTxHash,
      proof.value.logIndex,
      proof.value.sourceBlockHash,
      proof.value.sourceSender,
      proof.value.recipient,
      proof.value.amount,
      proof.value.deadline,
      signatures,
    );
    await tx.wait(1);
    logger.info?.(`Relayed Robinhood deposit ${log.transactionHash} to Arithmos in ${tx.hash}.`);
  }

  async function processReturn(log) {
    const event = reserveInterface.parseLog(log);
    if (await sourceVaultReader.processedReturns(event.args.returnId)) return;
    const lock = await reserveReader.returnLocks(event.args.returnId);
    if (lock.cancelled) return;
    const proof = await verifyReturnForSourceRelease({
      destinationProvider,
      sourceProvider,
      reserveAddress: config.reserveAddress,
      sourceVaultAddress: config.sourceVaultAddress,
      transactionHash: log.transactionHash,
      logIndex: log.index,
      requiredConfirmations: config.confirmations,
    });
    const signatures = await collectQuorum(
      proof,
      config.attestors,
      "/attest/return",
      log.transactionHash,
      log.index,
      sourceVaultReader,
      fetchAttestation,
    );
    const tx = await sourceVaultWriter.releaseReturn(
      proof.value.entryId,
      proof.value.returnId,
      proof.value.recipient,
      proof.value.amount,
      proof.value.arithmosTxHash,
      proof.value.logIndex,
      proof.value.arithmosBlockHash,
      proof.value.deadline,
      signatures,
    );
    await tx.wait(1);
    logger.info?.(`Relayed Arithmos return ${log.transactionHash} to Robinhood in ${tx.hash}.`);
  }

  async function recoverDepositRefund({ transactionHash, logIndex }) {
    const proof = await verifyDepositForRefund({
      sourceProvider,
      destinationProvider,
      sourceVaultAddress: config.sourceVaultAddress,
      reserveAddress: config.reserveAddress,
      transactionHash,
      logIndex,
      requiredConfirmations: config.confirmations,
    });
    const signatures = await collectQuorum(
      proof,
      config.attestors,
      "/attest/deposit-refund",
      transactionHash,
      logIndex,
      sourceVaultReader,
      fetchAttestation,
    );
    const tx = await sourceVaultWriter.refundDeposit(
      proof.value.depositId,
      proof.value.sourceTxHash,
      proof.value.logIndex,
      proof.value.sourceBlockHash,
      proof.value.deadline,
      signatures,
    );
    await tx.wait(1);
    logger.info?.(`Refunded Robinhood deposit ${transactionHash} in ${tx.hash}.`);
    return tx.hash;
  }

  async function recoverReturnCancellation({ transactionHash, logIndex }) {
    const proof = await verifyReturnCancellation({
      destinationProvider,
      sourceProvider,
      reserveAddress: config.reserveAddress,
      sourceVaultAddress: config.sourceVaultAddress,
      transactionHash,
      logIndex,
      requiredConfirmations: config.confirmations,
    });
    const signatures = await collectQuorum(
      proof,
      config.attestors,
      "/attest/return-cancel",
      transactionHash,
      logIndex,
      reserveReader,
      fetchAttestation,
    );
    const tx = await reserveWriter.cancelReturnLock(
      proof.value.returnId,
      proof.value.arithmosTxHash,
      proof.value.logIndex,
      proof.value.arithmosBlockHash,
      proof.value.deadline,
      signatures,
    );
    await tx.wait(1);
    logger.info?.(`Cancelled Arithmos return lock ${proof.value.returnId} in ${tx.hash}.`);
    return tx.hash;
  }

  async function scanRange(provider, contractAddress, eventTopic, nextBlock, confirmations, handler) {
    const currentBlock = await provider.getBlockNumber();
    const safeHead = currentBlock - confirmations + 1;
    if (safeHead < nextBlock) return nextBlock;
    let cursor = nextBlock;
    while (cursor <= safeHead) {
      const endBlock = Math.min(cursor + LOG_CHUNK_SIZE - 1, safeHead);
      const logs = await provider.getLogs({
        address: contractAddress,
        topics: [eventTopic],
        fromBlock: cursor,
        toBlock: endBlock,
      });
      for (const log of logs) await handler(log);
      cursor = endBlock + 1;
    }
    return cursor;
  }

  async function pollOnce() {
    const depositedTopic = sourceVaultInterface.getEvent("Deposited").topicHash;
    const returnLockedTopic = reserveInterface.getEvent("ReturnLocked").topicHash;
    const nextSourceBlock = await scanRange(
      sourceProvider,
      config.sourceVaultAddress,
      depositedTopic,
      cursors.nextSourceBlock,
      config.confirmations,
      processDeposit,
    );
    if (nextSourceBlock !== cursors.nextSourceBlock) {
      cursors = { ...cursors, nextSourceBlock };
      await saveCursors(config.cursorFile, cursors);
    }
    const nextDestinationBlock = await scanRange(
      destinationProvider,
      config.reserveAddress,
      returnLockedTopic,
      cursors.nextDestinationBlock,
      config.confirmations,
      processReturn,
    );
    if (nextDestinationBlock !== cursors.nextDestinationBlock) {
      cursors = { ...cursors, nextDestinationBlock };
      await saveCursors(config.cursorFile, cursors);
    }
  }

  return {
    pollOnce,
    recoverDepositRefund,
    recoverReturnCancellation,
    getCursors: () => ({ ...cursors }),
    getBalances: async () => {
      const [sourceBalance, destinationBalance] = await Promise.all([
        sourceProvider.getBalance(relayerWallet.address),
        destinationProvider.getBalance(relayerWallet.address),
      ]);
      return {
        source: sourceBalance.toString(),
        destination: destinationBalance.toString(),
      };
    },
  };
}

async function generateRelayerWallet(keyFile) {
  try {
    await stat(keyFile);
    throw new Error("Relayer key already exists; refusing to overwrite it.");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const wallet = Wallet.createRandom();
  await writeFile(keyFile, wallet.privateKey.slice(2), { mode: 0o600, flag: "wx" });
  return wallet;
}

async function start() {
  const env = process.env;
  const action = env.ARITHMOS_ACTION || "run";
  const volumeDir = env.ARITHMOS_VOLUME_DIR || "/var/lib/arithmos";
  await ensurePersistentVolume(volumeDir, env.ARITHMOS_PROC_MOUNTS || "/proc/mounts");

  if (action === "relayer-keygen") {
    const keyFile = env.ARITHMOS_BRIDGE_RELAYER_KEY_FILE || `${volumeDir}/bridge-relayer-key`;
    if (!keyFile.startsWith(`${volumeDir}/`)) throw new Error("Relayer key must be inside the persistent volume.");
    const wallet = await generateRelayerWallet(keyFile);
    console.log(`Relayer key stored in its persistent volume. Public address: ${wallet.address.toLowerCase()}`);
    console.log("Key generation only: no transactions are being submitted.");
    if ((env.ARITHMOS_KEYGEN_STAY_ALIVE || "true") === "true") setInterval(() => {}, 60 * 60 * 1000);
    return;
  }
  if (action !== "run") throw new Error("ARITHMOS_ACTION must be relayer-keygen or run.");

  const config = readBridgeRelayerConfig(env);
  if (!config.relayerAddress) throw new Error("ARITHMOS_BRIDGE_RELAYER_ADDRESS is required in run mode.");
  if (config.recoveryApiToken.length < 32 || !/^[\x21-\x7e]+$/.test(config.recoveryApiToken)) {
    throw new Error("ARITHMOS_BRIDGE_RECOVERY_API_TOKEN must be a 32-character-or-longer private token.");
  }
  await ensurePersistentVolume(config.volumeDir, env.ARITHMOS_PROC_MOUNTS || "/proc/mounts");
  const wallet = await readRelayerWallet(config.keyFile, config.relayerAddress);
  const sourceProvider = new JsonRpcProvider(config.sourceRpcUrl, Number(config.sourceChainId));
  const destinationProvider = new JsonRpcProvider(config.destinationRpcUrl, Number(config.destinationChainId));
  const [sourceNetwork, destinationNetwork] = await Promise.all([
    sourceProvider.getNetwork(),
    destinationProvider.getNetwork(),
  ]);
  if (sourceNetwork.chainId !== config.sourceChainId) throw new Error("Robinhood RPC chain ID does not match 4663.");
  if (destinationNetwork.chainId !== config.destinationChainId) throw new Error("Arithmos RPC chain ID does not match 7777002.");
  const relayer = await createBridgeRelayer({ config, sourceProvider, destinationProvider, relayerWallet: wallet });
  const server = createServer(async (request, response) => {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Cache-Control", "no-store");
    if (request.method !== "GET" || !["/healthz", "/readyz"].includes(request.url)) {
      if (
        request.method !== "POST"
          || !["/recover/deposit-refund", "/recover/return-cancel"].includes(request.url)
      ) {
        response.writeHead(404);
        response.end();
        return;
      }
      if (!authorized(request, config.recoveryApiToken)) {
        response.writeHead(401, { "content-type": "application/json" });
        response.end('{"error":"Unauthorized."}');
        return;
      }
      try {
        const body = await readRecoveryRequest(request);
        const txHash = request.url === "/recover/deposit-refund"
          ? await relayer.recoverDepositRefund(body)
          : await relayer.recoverReturnCancellation(body);
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: true, transactionHash: txHash }));
      } catch (error) {
        const statusCode = /not eligible|too new|already released|not a bridge|selected log/.test(error.message)
          ? 422
          : 503;
        response.writeHead(statusCode, { "content-type": "application/json" });
        response.end(JSON.stringify({
          error: statusCode === 422 ? error.message : "Recovery relayer unavailable.",
        }));
      }
      return;
    }
    try {
      const balances = await relayer.getBalances();
      const rpcHealthy = sourceNetwork.chainId === 4_663n && destinationNetwork.chainId === ARITHMOS_CHAIN_ID;
      const funded = BigInt(balances.source) > 0n && BigInt(balances.destination) > 0n;
      const ready = rpcHealthy && funded;
      response.writeHead(request.url === "/readyz" && !ready ? 503 : 200, {
        "content-type": "application/json",
      });
      response.end(JSON.stringify({
        ok: request.url === "/healthz" ? rpcHealthy : ready,
        funded,
        sourceNativeBalance: balances.source,
        destinationNativeBalance: balances.destination,
        cursors: relayer.getCursors(),
      }));
    } catch {
      response.writeHead(503, { "content-type": "application/json" });
      response.end('{"ok":false}');
    }
  });
  server.listen(config.port, config.host, () => {
    console.log(`Bridge relayer is polling from ${config.sourceRpcUrl} and ${config.destinationRpcUrl}.`);
    console.log(`Relayer address: ${wallet.address.toLowerCase()}; event API is not public.`);
  });

  let stopped = false;
  const pollLoop = async () => {
    while (!stopped) {
      try {
        await relayer.pollOnce();
      } catch (error) {
        console.error(`Bridge relayer paused at its last safe cursor: ${error.message}`);
      }
      await new Promise((resolve) => setTimeout(resolve, config.pollIntervalMs));
    }
  };
  void pollLoop();
  const shutdown = async () => {
    stopped = true;
    server.close();
    await Promise.all([sourceProvider.destroy(), destinationProvider.destroy()]);
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  start().catch((error) => {
    console.error(`Bridge relayer startup blocked: ${error.message}`);
    process.exitCode = 78;
  });
}
