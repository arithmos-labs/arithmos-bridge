// Activator integration: quote → user pays on the new chain → activator deploys
// the canonical vault → three real attestors approve → chain is active on the
// hub. A second payment for an already-active chain is refunded.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import ganache from "ganache";
import { BrowserProvider, Contract, ContractFactory, Wallet, parseEther } from "ethers";
import solc from "solc";
import test from "node:test";
import { createActivatorService } from "./system-b-activator-service.mjs";
import { createSystemBAttestorServer } from "./system-b-attestor-service.mjs";
import { VAULT_ABI } from "./system-b-vault-artifact.mjs";

const w = (b) => new Wallet(`0x${b.repeat(64)}`);
const attestors = [w("1"), w("2"), w("3")].sort((a, b) => a.address.toLowerCase().localeCompare(b.address.toLowerCase()));
const payer = w("4");
const activator = w("5");
const admin = w("6");
const roles = { attestors: attestors.map((x) => x.address), threshold: 2, foundation: w("7").address, operations: w("8").address, relayer: w("9").address };
const BASE = 8453;

const compiled = (async () => {
  const names = ["v2/ArithmosMarketTokenFactoryV2.sol", "v2/ArithmosMarketGatewayV2.sol", "ArithmosUserVaultFactory.sol"];
  const sources = Object.fromEntries(await Promise.all(names.map(async (n) => [n, { content: await readFile(fileURLToPath(new URL(`../contracts/${n}`, import.meta.url)), "utf8") }])));
  return JSON.parse(solc.compile(JSON.stringify({ language: "Solidity", sources,
    settings: { optimizer: { enabled: true, runs: 500 }, viaIR: true, evmVersion: "london", outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } } }))).contracts;
})();

function chain(t, chainId) {
  const gp = ganache.provider({ chain: { chainId, hardfork: "london" }, logging: { quiet: true },
    wallet: { accounts: [payer, activator, admin].map((x) => ({ secretKey: x.privateKey, balance: `0x${parseEther("100").toString(16)}` })) } });
  t.after(() => gp.disconnect());
  const provider = new BrowserProvider(gp, undefined, { cacheTimeout: -1 });
  provider.pollingInterval = 50;
  return { provider, mine: (n = 1) => Promise.all(Array.from({ length: n }, () => gp.request({ method: "evm_mine", params: [] }))) };
}

test("a user-paid activation deploys the canonical vault and activates the chain; a late second payment is refunded", async (t) => {
  const c = await compiled;
  const src = chain(t, BASE);
  const dst = chain(t, 7_777_002);
  const adminDst = await dst.provider.getSigner(admin.address);
  const deploy = async (a, args) => { const x = await new ContractFactory(a.abi, `0x${a.evm.bytecode.object}`, adminDst).deploy(...args); await x.waitForDeployment(); return x; };
  const userFactory = await deploy(c["ArithmosUserVaultFactory.sol"].ArithmosUserVaultFactory, [admin.address, roles.operations]);
  const marketFactory = await deploy(c["v2/ArithmosMarketTokenFactoryV2.sol"].ArithmosMarketTokenFactoryV2, [await userFactory.getAddress(), admin.address, roles.relayer]);
  const gateway = await deploy(c["v2/ArithmosMarketGatewayV2.sol"].ArithmosMarketGatewayV2, [[1], ["0x00000000000000000000000000000000000E7001"], await marketFactory.getAddress(), await userFactory.getAddress(), admin.address, roles.attestors, 2]);
  const pool = { async get(id) { if (Number(id) !== BASE) throw new Error("unsupported"); return src.provider; }, destroyAll() {} };
  const quiet = { warn() {}, error() {}, info() {} };

  const attestorServices = [];
  for (const [index, signer] of attestors.entries()) {
    const service = await createSystemBAttestorServer({
      config: { host: "127.0.0.1", port: 0, apiToken: `a${index}${"x".repeat(32)}`, confirmations: 1, attestorAddress: signer.address,
        marketTokenFactoryAddress: await marketFactory.getAddress(), userVaultFactoryAddress: await userFactory.getAddress(), gatewayAddress: await gateway.getAddress() },
      roles, signer, destinationProvider: dst.provider, sourceProviders: pool, skipVolumeCheck: true, logger: quiet,
    });
    await service.listen();
    t.after(() => service.server.close());
    attestorServices.push({ url: `http://127.0.0.1:${service.address().port}`, apiToken: `a${index}${"x".repeat(32)}` });
  }
  const activatorService = await createActivatorService({
    config: { gatewayAddress: await gateway.getAddress(), attestors: attestorServices, confirmations: { [BASE]: 1 }, relayerUrl: "", activationToken: "" },
    wallet: activator, roles, destinationProvider: dst.provider, sourceProviders: pool, logger: quiet, rpcHealth: async () => true,
    initialState: { jobs: {} }, saveState: async () => {},
  });

  // 1. Quote and pay on Base.
  const { quote, quoteSignature } = await activatorService.quote(BASE);
  assert.ok(BigInt(quote.amount) > 0n);
  assert.ok(BigInt(quote.reserve) > 0n && BigInt(quote.reserve) < BigInt(quote.amount), "the quote includes the relayer reserve");
  const relayerBalance = async () => BigInt(await src.provider.send("eth_getBalance", [roles.relayer, "latest"]));
  const relayerBefore = await relayerBalance();
  const payerSrc = await src.provider.getSigner(payer.address);
  const payment = await payerSrc.sendTransaction({ to: activator.address, value: BigInt(quote.amount) });
  await payment.wait();
  await src.mine(3);

  // 2. Request activation; the activator deploys, collects approvals and activates.
  const { key } = await activatorService.verifyPayment({ chainId: BASE, paymentTxHash: payment.hash, quote, quoteSignature });
  const run = activatorService.advance(key);
  await new Promise((resolve) => setTimeout(resolve, 300));
  await src.mine(2);
  await run;
  const job = activatorService.state().jobs[key];
  assert.equal(job.status, "active", job.lastError);
  assert.equal(await gateway.sourceVaultByChain(BASE), job.vault);
  const vault = new Contract(job.vault, VAULT_ABI, src.provider);
  assert.equal(await vault.SOURCE_CHAIN_ID(), BigInt(BASE));
  assert.equal(await vault.relayer(), roles.relayer);
  // The reserve part of the payment went to the market relayer on Base, once.
  assert.ok(job.reserveTxHash);
  assert.equal(await relayerBalance(), relayerBefore + BigInt(quote.reserve));
  await assert.rejects(activatorService.verifyPayment({ chainId: BASE, paymentTxHash: payment.hash, quote: { ...quote, reserve: "1" }, quoteSignature }).then((r) => { if (r.existing) throw new Error("signature"); }), /signature/);

  // 3. The same payment cannot be reused, and a forged quote is refused.
  assert.equal((await activatorService.verifyPayment({ chainId: BASE, paymentTxHash: payment.hash, quote, quoteSignature })).existing, true);
  await assert.rejects(activatorService.verifyPayment({ chainId: BASE, paymentTxHash: payment.hash, quote: { ...quote, amount: "1" }, quoteSignature }), /signature/);

  // 4. A second payment for the now-active chain is refunded to the payer.
  const second = await payerSrc.sendTransaction({ to: activator.address, value: BigInt(quote.amount) });
  await second.wait();
  await src.mine(3);
  // Raw calls: ethers briefly caches identical balance queries.
  const rawBalance = async () => BigInt(await src.provider.send("eth_getBalance", [payer.address, "latest"]));
  const balanceBefore = await rawBalance();
  const { key: secondKey } = await activatorService.verifyPayment({ chainId: BASE, paymentTxHash: second.hash, quote, quoteSignature });
  await activatorService.advance(secondKey);
  const secondJob = activatorService.state().jobs[secondKey];
  assert.equal(secondJob.status, "refunded");
  assert.equal(await rawBalance(), balanceBefore + BigInt(secondJob.refunded));
});
