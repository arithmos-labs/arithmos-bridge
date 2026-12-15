// JSON-RPC provider for the Arithmos Markets services (relayer, attestors, action-auth).
// - Retries transient RPC failures (HTTP 429/5xx, timeouts, resets, "failed to call backend
//   endpoint") with a short backoff instead of failing the whole relay cycle.
// - Sends the Markets RPC access key (ARITHMOS_RPC_ACCESS_KEY) only to the Arithmos RPC host,
//   so the Arithmos gateway does not rate limit these services. The key is never sent to
//   any other RPC, such as the public Robinhood Chain RPC.
// - Uses a fixed network and small batches, which the Arithmos gateway requires (max 20).
import { FetchRequest, JsonRpcProvider, Network } from "ethers";

export const RPC_ACCESS_KEY_HEADER = "x-arithmos-rpc-key";
const DEFAULT_ARITHMOS_RPC_URL = "https://rpc.arithmos.fun";
const TRANSIENT_PATTERN = /failed to call backend|backend endpoint|timeout|timed out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|socket hang up|network error|rate limit|too many requests|429|500|502|503|504|520|521|522|523|524|service unavailable|bad gateway|upstream|header not found|temporar|overload/i;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function hostOf(url) {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return "";
  }
}

export function isTransientRpcFailure(value) {
  if (!value) return false;
  const code = value.code ?? value.error?.code;
  if (code === "TIMEOUT" || code === "NETWORK_ERROR" || code === "SERVER_ERROR" || code === -32005) return true;
  const text = [value.message, value.shortMessage, value.error?.message, value.info?.responseStatus, value.info?.responseBody]
    .filter(Boolean)
    .join(" ");
  return TRANSIENT_PATTERN.test(text);
}

/// Access-key header for `url`, only when it is the Arithmos RPC host.
export function rpcAccessHeaders(url, env = process.env) {
  const key = String(env.ARITHMOS_RPC_ACCESS_KEY ?? "").trim();
  if (key.length < 32) return {};
  const arithmosHost = hostOf(env.ARITHMOS_RPC_URL || DEFAULT_ARITHMOS_RPC_URL);
  return arithmosHost && hostOf(url) === arithmosHost ? { [RPC_ACCESS_KEY_HEADER]: key } : {};
}

class RetryingJsonRpcProvider extends JsonRpcProvider {
  #retries;
  #baseDelayMs;

  constructor(request, chainId, options, { retries, baseDelayMs }) {
    super(request, chainId, options);
    this.#retries = retries;
    this.#baseDelayMs = baseDelayMs;
  }

  #liveChainId = null;
  #liveCheckedAt = 0;

  // The network is fixed (no per-request detection), but the chain-identity checks the
  // services run through getNetwork() must still hit the RPC. The live answer is cached
  // briefly so normal calls that need the chain ID do not add an RPC round trip.
  async getNetwork() {
    const fixed = await super.getNetwork();
    if (this.#liveChainId === null || Date.now() - this.#liveCheckedAt > 60_000) {
      this.#liveChainId = BigInt(await this.send("eth_chainId", []));
      this.#liveCheckedAt = Date.now();
    }
    return this.#liveChainId === fixed.chainId ? fixed : Network.from(this.#liveChainId);
  }

  async _send(payload) {
    let lastError;
    for (let attempt = 0; attempt <= this.#retries; attempt += 1) {
      if (attempt > 0) await sleep(this.#baseDelayMs * 2 ** (attempt - 1) + Math.floor(Math.random() * 200));
      try {
        const results = await super._send(payload);
        // JSON-RPC level errors come back inside the results; retry only transient ones.
        const transient = Array.isArray(results) && results.some(entry => entry?.error && isTransientRpcFailure(entry.error));
        if (!transient || attempt === this.#retries) return results;
        lastError = new Error("RPC returned a temporary error.");
      } catch (error) {
        if (!isTransientRpcFailure(error) || attempt === this.#retries) throw error;
        lastError = error;
      }
    }
    throw lastError;
  }
}

export function createMarketRpcProvider(url, chainId, { env = process.env, retries = 3, baseDelayMs = 400, timeoutMs = 15_000 } = {}) {
  const request = new FetchRequest(url);
  request.timeout = timeoutMs;
  for (const [name, value] of Object.entries(rpcAccessHeaders(url, env))) request.setHeader(name, value);
  return new RetryingJsonRpcProvider(request, Number(chainId), { staticNetwork: true, batchMaxCount: 10 }, { retries, baseDelayMs });
}
