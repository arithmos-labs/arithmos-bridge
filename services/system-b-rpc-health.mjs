// RPC health for System B source chains. The relayer reads vault events with eth_getLogs over
// 100-block ranges and a multi-topic filter; attestors read receipts and blocks. A chain is only
// usable if at least one of its registry RPCs answers those requests.

import { SUPPORTED_CHAINS, chainById } from "./system-b-chains.mjs";

const PROBE_TOPICS = [
  "0x0000000000000000000000000000000000000000000000000000000000000001",
  "0x0000000000000000000000000000000000000000000000000000000000000002",
];
const PROBE_ADDRESS = "0x000000000000000000000000000000000000dEaD";
const LOG_RANGE = 100;

async function call(fetchImpl, url, body, timeoutMs) {
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

const rpcError = (payload) => payload?.error ? `${payload.error.code ?? ""} ${payload.error.message ?? "error"}`.trim() : null;

/** Checks one RPC: chain ID, eth_getLogs over the relayer's range, and a small batch. */
export async function checkRpc(url, chainId, { fetchImpl = fetch, timeoutMs = 10_000 } = {}) {
  const result = { url, chainIdOk: false, logsOk: false, batchOk: false, latencyMs: null, error: null };
  const started = Date.now();
  try {
    const idPayload = await call(fetchImpl, url, { jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }, timeoutMs);
    result.latencyMs = Date.now() - started;
    if (rpcError(idPayload)) throw new Error(rpcError(idPayload));
    result.chainIdOk = BigInt(idPayload.result) === BigInt(chainId);
    if (!result.chainIdOk) throw new Error(`Wrong chain ID ${BigInt(idPayload.result)}.`);
    const blockPayload = await call(fetchImpl, url, { jsonrpc: "2.0", id: 2, method: "eth_blockNumber", params: [] }, timeoutMs);
    if (rpcError(blockPayload)) throw new Error(rpcError(blockPayload));
    const latest = BigInt(blockPayload.result);
    const from = latest > BigInt(LOG_RANGE) ? latest - BigInt(LOG_RANGE - 1) : 0n;
    const logsRequest = { jsonrpc: "2.0", id: 3, method: "eth_getLogs", params: [{ address: PROBE_ADDRESS, fromBlock: `0x${from.toString(16)}`, toBlock: `0x${latest.toString(16)}`, topics: [PROBE_TOPICS] }] };
    const logsPayload = await call(fetchImpl, url, logsRequest, timeoutMs);
    if (rpcError(logsPayload) || !Array.isArray(logsPayload.result)) throw new Error(`eth_getLogs: ${rpcError(logsPayload) ?? "no result"}`);
    result.logsOk = true;
    const batch = await call(fetchImpl, url, [
      { jsonrpc: "2.0", id: 4, method: "eth_blockNumber", params: [] },
      { ...logsRequest, id: 5 },
    ], timeoutMs);
    result.batchOk = Array.isArray(batch) && batch.length === 2 && batch.every((entry) => !entry.error && entry.result !== undefined);
    if (!result.batchOk) result.error = "Batched requests are refused or rate limited.";
  } catch (error) {
    result.error = error?.message || String(error);
  }
  return result;
}

/** A chain is serviceable when one RPC answers chain ID and eth_getLogs. */
export async function checkChainRpcs(chainId, options = {}) {
  const chain = chainById(Number(chainId));
  if (!chain) throw new Error(`Unknown chain ${chainId}.`);
  const results = await Promise.all(chain.rpcUrls.map((url) => checkRpc(url, chain.chainId, options)));
  return { chainId: chain.chainId, name: chain.name, ok: results.some((item) => item.chainIdOk && item.logsOk), results };
}

export async function checkAllChains(options = {}) {
  const chains = SUPPORTED_CHAINS.filter((chain) => chain.status !== "coming-soon");
  return Promise.all(chains.map((chain) => checkChainRpcs(chain.chainId, options)));
}

// CLI: node system-b-rpc-health.mjs [chainId]
if (import.meta.url === `file://${process.argv[1]}`) {
  const only = process.argv[2] ? [await checkChainRpcs(Number(process.argv[2]))] : await checkAllChains();
  let failed = 0;
  for (const chain of only) {
    console.log(`${chain.ok ? "OK  " : "FAIL"} ${chain.name} (${chain.chainId})`);
    for (const item of chain.results) {
      const flags = [item.chainIdOk ? "chainId" : "-", item.logsOk ? "getLogs" : "-", item.batchOk ? "batch" : "-"].join(" ");
      console.log(`       ${item.url}  [${flags}]${item.latencyMs !== null ? ` ${item.latencyMs}ms` : ""}${item.error ? `  ${item.error}` : ""}`);
    }
    if (!chain.ok) failed += 1;
  }
  process.exitCode = failed ? 1 : 0;
}
