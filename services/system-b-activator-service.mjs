// System B chain activator. A user activates a vetted chain from Factory:
//   1. GET  /activation/quote?chainId=N   -> live deploy cost (+20%) plus the relayer reserve,
//                                            signed by the activator
//   2. user pays that amount in the chain's native coin to the activator address on that chain
//   3. POST /activation/request {chainId, paymentTxHash, quote, quoteSignature}
//   4. the activator deploys the canonical vault, collects 2-of-3 attestor
//      approvals (they verify the exact bytecode and parameters) and adds the
//      chain to the hub. Before the vault is deployed any failure refunds the
//      payer; after it, attestation/activation is retried until it succeeds.
//   5. once the vault is deployed, the reserve part of the payment goes to the market relayer on
//      that chain, so it can send its first deposit confirmations there (each later one is paid
//      back by the relay fee users pay with their deposits).
//
// The activator key holds no admin rights anywhere: deploying a vault needs no
// privilege and adding a chain needs the attestor quorum.

import { createServer } from "node:http";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { Contract, TypedDataEncoder, Wallet, getAddress, verifyMessage, verifyTypedData } from "ethers";
import { ARITHMOS_CHAIN_ID, DEFAULT_CONFIRMATIONS, chainById } from "./system-b-chains.mjs";
import { gasPrice, l1Fee, withMargin } from "./system-b-gas.mjs";
import { CREATEX_ADDRESS, predictVaultV3Address, vaultDeployData, vaultV3DeployData } from "./system-b-vault-artifact.mjs";
import { marketsContractVersion } from "./system-b-contract-version.mjs";
import { createSourceProviderPool, loadSystemBRoles } from "./system-b-attestor-service.mjs";
import { createMarketRpcProvider } from "./market-rpc-provider.mjs";
import { checkChainRpcs } from "./system-b-rpc-health.mjs";

export const VAULT_DEPLOY_GAS_FALLBACK = 3_500_000n;
const QUOTE_TTL_SECONDS = 15 * 60;
const PAYMENT_GRACE_SECONDS = 10 * 60;
const RETRY_MS = 30_000;
// Relayer reserve: room for a few deposit confirmations at twice the current gas price, because
// nodes require the balance to cover gas limit x max fee before they accept a transaction.
export const RELAYER_RESERVE_TXS = 5n;
export const RELAYER_RESERVE_GAS = 150_000n;
const ZERO = "0x0000000000000000000000000000000000000000";
const gatewayAbi = [
  "function sourceVaultByChain(uint256) view returns (address)",
  "function isAttestor(address) view returns (bool)",
  "function addSourceChain(uint256,address,bytes[])",
];

const safeJson = (value) => JSON.stringify(value, (_key, entry) => (typeof entry === "bigint" ? entry.toString() : entry));

export function readActivatorConfig(env = process.env) {
  const volumeDir = env.ARITHMOS_VOLUME_DIR || "/var/lib/arithmos";
  const attestors = [1, 2, 3].map((index) => ({
    url: String(env[`ARITHMOS_MARKET_ATTESTOR_${index}_URL`] || "").replace(/\/$/, ""),
    apiToken: env[`ARITHMOS_MARKET_ATTESTOR_${index}_API_TOKEN`] || "",
  }));
  if (attestors.some((item) => !item.url || item.apiToken.length < 32)) throw new Error("Three attestor URLs and API tokens are required.");
  return {
    host: env.HOST || "0.0.0.0",
    port: Number(env.PORT || 8080),
    volumeDir,
    keyFile: env.ARITHMOS_ACTIVATOR_KEY_FILE || `${volumeDir}/activator-key`,
    stateFile: env.ARITHMOS_ACTIVATOR_STATE_FILE || `${volumeDir}/activator-state.json`,
    activatorAddress: getAddress(env.ARITHMOS_ACTIVATOR_ADDRESS || ""),
    gatewayAddress: getAddress(env.ARITHMOS_MARKET_GATEWAY_ADDRESS || ""),
    destinationRpcUrl: env.ARITHMOS_RPC_URL || "https://rpc.arithmos.fun",
    relayerUrl: String(env.ARITHMOS_MARKET_RELAYER_URL || "").replace(/\/$/, ""),
    activationToken: env.ARITHMOS_ACTIVATOR_API_TOKEN || "",
    attestors,
    confirmations: JSON.parse(env.ARITHMOS_SOURCE_CONFIRMATIONS || "{}"),
  };
}

async function loadKey(config) {
  const info = await stat(config.keyFile);
  if (!info.isFile() || (info.mode & 0o077) !== 0) throw new Error("Activator key must be a private file with mode 0600.");
  const wallet = new Wallet((await readFile(config.keyFile, "utf8")).trim());
  if (getAddress(wallet.address) !== config.activatorAddress) throw new Error("Activator key does not match ARITHMOS_ACTIVATOR_ADDRESS.");
  return wallet;
}

async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 16 * 1024) throw new Error("Request body is too large.");
    chunks.push(chunk);
  }
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "null");
  if (!body || typeof body !== "object") throw new Error("Request body must be a JSON object.");
  return body;
}

export function quoteMessage(quote) {
  const base = `Arithmos chain activation quote\nchainId:${quote.chainId}\nactivator:${quote.activator}\namount:${quote.amount}\nexpiresAt:${quote.expiresAt}`;
  // Quotes made before the relayer reserve existed have no reserve line.
  return quote.reserve === undefined ? base : `${base}\nreserve:${quote.reserve}`;
}

export async function createActivatorService(options = {}) {
  const config = options.config || readActivatorConfig();
  const wallet = options.wallet || await loadKey(config);
  const roles = options.roles || await loadSystemBRoles();
  const version = options.version || marketsContractVersion();
  if (version === 3) {
    // V3 vaults come from CreateX with a salt only the activator can use.
    if (!roles.vaultSalt || !roles.activator || getAddress(roles.activator) !== getAddress(wallet.address)) {
      throw new Error("V3 activation needs vaultSalt and an activator role that matches the activator key.");
    }
    predictVaultV3Address(roles);
  }
  // The transaction that creates a chain's vault: a plain creation in V2, a CreateX call in V3.
  const deployRequest = (chain) => (version === 3
    ? { to: CREATEX_ADDRESS, data: vaultV3DeployData(roles) }
    : { data: vaultDeployData(chain, roles) });
  const destinationProvider = options.destinationProvider || createMarketRpcProvider(config.destinationRpcUrl, BigInt(ARITHMOS_CHAIN_ID));
  const sources = options.sourceProviders || createSourceProviderPool();
  const fetchImpl = options.fetchImpl || fetch;
  const logger = options.logger || console;
  const now = options.now || (() => Math.floor(Date.now() / 1000));
  const saveState = options.saveState || (async (state) => {
    await mkdir(dirname(config.stateFile), { recursive: true });
    const temp = `${config.stateFile}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    await writeFile(temp, `${safeJson(state)}\n`, { mode: 0o600 });
    await rename(temp, config.stateFile);
  });
  let state = options.initialState || { jobs: {} };
  if (!options.initialState) {
    try {
      state = JSON.parse(await readFile(config.stateFile, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  const gateway = new Contract(config.gatewayAddress, gatewayAbi, wallet.connect(destinationProvider));
  const busyChains = new Set();
  const confirmationsFor = (chainId) => Number(config.confirmations?.[chainId] ?? chainById(chainId)?.confirmations ?? DEFAULT_CONFIRMATIONS);
  let saving = Promise.resolve();
  const persist = () => {
    const next = saving.catch(() => undefined).then(() => saveState(state));
    saving = next;
    return next;
  };

  // A chain is only offered for activation when one of its registry RPCs can serve the relayer
  // (chain ID + eth_getLogs over its scan range). Results are cached: healthy for 10 minutes,
  // unhealthy for 2, so a recovered RPC is picked up quickly.
  const rpcHealth = options.rpcHealth || (async (chainId) => (await checkChainRpcs(chainId, { fetchImpl })).ok);
  const rpcHealthCache = new Map();
  async function serviceable(chainId) {
    const hit = rpcHealthCache.get(chainId);
    if (hit && Date.now() < hit.until) return hit.ok;
    const ok = await rpcHealth(chainId).catch(() => false);
    rpcHealthCache.set(chainId, { ok, until: Date.now() + (ok ? 10 : 2) * 60_000 });
    return ok;
  }

  function activatableChain(chainId) {
    const chain = chainById(chainId);
    if (!chain || chain.status !== "activatable") throw Object.assign(new Error("This chain cannot be activated."), { statusCode: 400 });
    return chain;
  }

  async function quote(chainId) {
    const chain = activatableChain(chainId);
    if (getAddress(await gateway.sourceVaultByChain(BigInt(chain.chainId))) !== ZERO) throw Object.assign(new Error("This chain is already active."), { statusCode: 409 });
    if (!(await serviceable(chain.chainId))) {
      throw Object.assign(new Error(`${chain.name} cannot be activated right now: its public RPCs are not answering the requests Arithmos needs. Try again later.`), { statusCode: 503 });
    }
    const provider = await sources.get(chain.chainId);
    if (version === 3 && !/^0x[0-9a-f]{2,}$/i.test((await provider.getCode(CREATEX_ADDRESS)) || "0x")) {
      throw Object.assign(new Error(`${chain.name} cannot be activated yet: the CreateX factory is not deployed there.`), { statusCode: 503 });
    }
    const request = deployRequest(chain);
    const data = request.data;
    const gas = await provider.estimateGas({ from: wallet.address, ...request }).catch(() => VAULT_DEPLOY_GAS_FALLBACK);
    const { price } = await gasPrice(provider);
    const rollupFee = await l1Fee(chain.chainId, provider, data).catch(() => 0n);
    const confirmL1 = await l1Fee(chain.chainId, provider, `0x${"ab".repeat(900)}`).catch(() => 0n);
    const reserve = RELAYER_RESERVE_TXS * (RELAYER_RESERVE_GAS * price * 2n + confirmL1);
    const amount = withMargin(gas * price + rollupFee) + reserve;
    const result = {
      chainId: chain.chainId, activator: getAddress(wallet.address), amount: amount.toString(), reserve: reserve.toString(), expiresAt: now() + QUOTE_TTL_SECONDS,
    };
    return { quote: result, quoteSignature: await wallet.signMessage(quoteMessage(result)) };
  }

  async function verifyPayment(body) {
    const chain = activatableChain(Number(body.chainId));
    const q = body.quote || {};
    if (Number(q.chainId) !== chain.chainId || getAddress(q.activator || ZERO) !== getAddress(wallet.address)) throw new Error("The quote does not match this chain or activator.");
    if (getAddress(verifyMessage(quoteMessage(q), body.quoteSignature || "0x")) !== getAddress(wallet.address)) throw new Error("The quote signature is invalid.");
    if (!/^0x[0-9a-fA-F]{64}$/.test(body.paymentTxHash || "")) throw new Error("Provide the payment transaction hash.");
    const key = `${chain.chainId}:${body.paymentTxHash.toLowerCase()}`;
    if (state.jobs[key]) return { key, existing: true };
    const provider = await sources.get(chain.chainId);
    const [tx, receipt] = await Promise.all([provider.getTransaction(body.paymentTxHash), provider.getTransactionReceipt(body.paymentTxHash)]);
    if (!tx || !receipt || receipt.status !== 1) throw new Error("The payment transaction is missing or failed.");
    if (!tx.to || getAddress(tx.to) !== getAddress(wallet.address)) throw new Error("The payment was not sent to the activator.");
    if (tx.value < BigInt(q.amount)) throw new Error("The payment is below the quoted activation cost.");
    const block = await provider.getBlock(receipt.blockNumber);
    if (!block || block.timestamp > Number(q.expiresAt) + PAYMENT_GRACE_SECONDS) throw new Error("The payment arrived after the quote expired.");
    const latest = Number(await provider.send("eth_blockNumber", []));
    if (latest - receipt.blockNumber + 1 < Math.min(confirmationsFor(chain.chainId), 3)) throw new Error("The payment needs a few more confirmations; retry shortly.");
    const reserve = /^\d+$/.test(String(q.reserve ?? "")) && BigInt(q.reserve) < tx.value ? String(q.reserve) : "0";
    state.jobs[key] = { chainId: chain.chainId, payer: getAddress(tx.from), paid: tx.value.toString(), reserve, paymentTxHash: body.paymentTxHash, status: "paid", createdAt: now() };
    await persist();
    return { key, existing: false };
  }

  async function refund(job, provider, reason) {
    const signer = wallet.connect(provider);
    const { price } = await gasPrice(provider);
    const cost = 21_000n * price * 2n;
    const amount = BigInt(job.paid) - cost - BigInt(job.spent || "0");
    job.status = "refunded";
    job.reason = reason;
    if (amount > 0n) {
      const tx = await signer.sendTransaction({ to: job.payer, value: amount, gasLimit: 21_000n });
      await tx.wait(1);
      job.refundTxHash = tx.hash;
      job.refunded = amount.toString();
    }
    await persist();
  }

  async function collectApprovals(job) {
    const body = { sourceChainId: job.chainId, vaultAddress: job.vault, deployTransactionHash: job.deployTxHash };
    const results = await Promise.allSettled(config.attestors.map(async (service) => {
      const response = await fetchImpl(`${service.url}/attest/add-source-chain`, {
        method: "POST",
        headers: { authorization: `Bearer ${service.apiToken}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok) throw new Error(`Attestor returned HTTP ${response.status}.`);
      return response.json();
    }));
    const approvals = [];
    let reference = null;
    for (const result of results) {
      if (result.status !== "fulfilled") continue;
      const attestation = result.value;
      try {
        if (BigInt(attestation.domain.chainId) !== BigInt(ARITHMOS_CHAIN_ID) || getAddress(attestation.domain.verifyingContract) !== config.gatewayAddress) continue;
        if (BigInt(attestation.value.sourceChainId) !== BigInt(job.chainId) || getAddress(attestation.value.sourceVault) !== getAddress(job.vault)) continue;
        const hash = TypedDataEncoder.hash(attestation.domain, attestation.types, attestation.value);
        const signer = getAddress(verifyTypedData(attestation.domain, attestation.types, attestation.value, attestation.signature));
        if (!(await gateway.isAttestor(signer)) || approvals.some((item) => item.signer === signer)) continue;
        if (reference && reference !== hash) continue;
        reference = hash;
        approvals.push({ signer, signature: attestation.signature });
      } catch {
        continue;
      }
    }
    if (approvals.length < 2) throw new Error(`Only ${approvals.length} attestor approvals received.`);
    return approvals.sort((a, b) => a.signer.toLowerCase().localeCompare(b.signer.toLowerCase())).slice(0, 2).map((item) => item.signature);
  }

  // Sends the reserve part of the payment to the market relayer on the activated chain, once.
  async function fundRelayer(job, provider) {
    if (!job.reserve || job.reserve === "0" || job.reserveTxHash || !job.vault) return;
    const relayer = roles.relayer;
    if (!relayer || getAddress(relayer) === ZERO) return;
    const tx = await wallet.connect(provider).sendTransaction({ to: getAddress(relayer), value: BigInt(job.reserve), gasLimit: 21_000n });
    job.reserveTxHash = tx.hash;
    await persist();
    await tx.wait(1);
    logger.info?.(`Chain ${job.chainId} relayer reserve sent: ${job.reserve} wei.`);
  }

  // Tells the relayer where the new lane starts, so it scans from the vault's first block.
  async function announceLane(job) {
    if (!config.relayerUrl || !config.activationToken) return;
    await fetchImpl(`${config.relayerUrl}/lanes/start-block`, {
      method: "POST",
      headers: { authorization: `Bearer ${config.activationToken}`, "content-type": "application/json" },
      body: JSON.stringify({ chainId: job.chainId, blockNumber: job.deployBlock }),
    }).catch(() => {});
  }

  async function advance(key) {
    const job = state.jobs[key];
    if (!job || busyChains.has(job.chainId)) return;
    if (["refunded", "superseded"].includes(job.status)) return;
    if (job.status === "active") {
      if (!job.reserve || job.reserve === "0" || job.reserveTxHash) return;
      busyChains.add(job.chainId);
      try {
        await fundRelayer(job, await sources.get(job.chainId));
      } catch (error) {
        job.lastError = error?.message || "Relayer reserve transfer failed.";
        await persist();
        logger.warn?.(`Relayer reserve for ${key} will retry: ${job.lastError}`);
      } finally {
        busyChains.delete(job.chainId);
      }
      return;
    }
    busyChains.add(job.chainId);
    const chain = chainById(job.chainId);
    try {
      const provider = await sources.get(job.chainId);
      const activeVault = getAddress(await gateway.sourceVaultByChain(BigInt(job.chainId)));
      if (activeVault !== ZERO && activeVault !== getAddress(job.vault || ZERO)) {
        if (!job.deployTxHash) return await refund(job, provider, "This chain was already activated by another payment.");
        job.status = "superseded";
        job.reason = "Another activation for this chain completed first.";
        return await persist();
      }
      if (job.status === "paid") {
        job.status = "deploying";
        await persist();
        if (version === 3) {
          // Already created by an earlier attempt: the address is fixed, so reuse it.
          const predicted = predictVaultV3Address(roles);
          const existingCode = await provider.getCode(predicted);
          if (existingCode && !/^0x0*$/.test(existingCode)) {
            job.vault = predicted;
            job.deployBlock = Number(await provider.send("eth_blockNumber", []));
            job.status = "attesting";
            await persist();
            await announceLane(job);
          }
        }
      }
      if (job.status === "deploying" && !job.deployTxHash) {
        const signer = wallet.connect(provider);
        let sent;
        try {
          sent = await signer.sendTransaction(deployRequest(chain));
        } catch (error) {
          return await refund(job, provider, `Vault deployment could not be sent: ${error?.shortMessage || error?.message}`);
        }
        job.deployTxHash = sent.hash;
        await persist();
      }
      if (job.status === "deploying") {
        const receipt = await provider.waitForTransaction(job.deployTxHash, confirmationsFor(job.chainId), 600_000);
        if (!receipt || receipt.status !== 1) {
          job.spent = (receipt ? receipt.gasUsed * (receipt.gasPrice ?? 0n) : 0n).toString();
          return await refund(job, provider, "The vault deployment transaction failed.");
        }
        job.vault = version === 3 ? predictVaultV3Address(roles) : getAddress(receipt.contractAddress);
        job.deployBlock = receipt.blockNumber;
        job.status = "attesting";
        await persist();
        await announceLane(job);
      }
      if (job.status === "attesting") {
        // The reserve never blocks activation: a failed transfer is retried on the next pass.
        await fundRelayer(job, provider).catch((error) => logger.warn?.(`Relayer reserve for ${key} will retry: ${error?.message}`));
        if (getAddress(await gateway.sourceVaultByChain(BigInt(job.chainId))) === getAddress(job.vault)) {
          job.status = "active";
        } else {
          const signatures = await collectApprovals(job);
          const tx = await gateway.addSourceChain(BigInt(job.chainId), job.vault, signatures);
          await tx.wait(1);
          job.activationTxHash = tx.hash;
          job.status = "active";
        }
        job.activatedAt = now();
        await persist();
        logger.info?.(`Chain ${job.chainId} activated with vault ${job.vault}.`);
      }
    } catch (error) {
      job.lastError = error?.message || "Activation step failed.";
      await persist();
      logger.warn?.(`Activation ${key} will retry: ${job.lastError}`);
    } finally {
      busyChains.delete(job.chainId);
    }
  }

  async function advanceAll() {
    for (const key of Object.keys(state.jobs)) await advance(key);
  }

  const server = createServer(async (request, response) => {
    const send = (status, body) => {
      response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      response.end(safeJson(body));
    };
    const url = new URL(request.url || "/", "http://localhost");
    try {
      if (request.method === "GET" && url.pathname === "/healthz") return send(200, { status: "ok", activator: wallet.address, jobs: Object.keys(state.jobs).length });
      if (request.method === "GET" && url.pathname === "/activation/quote") return send(200, await quote(Number(url.searchParams.get("chainId"))));
      if (request.method === "GET" && url.pathname === "/activation/status") {
        const chainId = Number(url.searchParams.get("chainId"));
        const tx = String(url.searchParams.get("paymentTxHash") || "").toLowerCase();
        const jobs = Object.values(state.jobs).filter((job) => (tx ? job.paymentTxHash.toLowerCase() === tx : job.chainId === chainId));
        return send(200, { jobs });
      }
      if (request.method === "POST" && url.pathname === "/activation/request") {
        const { key } = await verifyPayment(await readJson(request));
        void advance(key);
        return send(202, { status: state.jobs[key].status, job: state.jobs[key] });
      }
      return send(404, { error: "Not found." });
    } catch (error) {
      return send(Number.isInteger(error?.statusCode) ? error.statusCode : 422, { error: error?.message || "Request failed." });
    }
  });

  let timer = null;
  return {
    server,
    quote,
    verifyPayment,
    advance,
    advanceAll,
    state: () => state,
    async listen() {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(config.port, config.host, resolve);
      });
      timer = setInterval(() => void advanceAll(), RETRY_MS);
      timer.unref?.();
      void advanceAll();
    },
    async close() {
      if (timer) clearInterval(timer);
      await new Promise((resolve) => server.close(() => resolve()));
    },
    address: () => server.address(),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const service = await createActivatorService();
  await service.listen();
  console.info(`System B activator listening on ${service.address().port}.`);
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, async () => { await service.close(); process.exit(0); });
}
