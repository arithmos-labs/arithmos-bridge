// Shared real-time gas helpers for System B (deploy plan, relay-fee quotes,
// chain-activation quotes). All quotes add a 20% margin.
import { Contract, hexlify, randomBytes } from "ethers";

export const MARGIN_NUM = 120n;
export const MARGIN_DEN = 100n;
const OP_STACK = new Set([8453, 10, 34443]);
const OP_GAS_ORACLE = "0x420000000000000000000000000000000000000F";
const SCROLL_GAS_ORACLE = "0x5300000000000000000000000000000000000002";

export const withMargin = (value) => (value * MARGIN_NUM + MARGIN_DEN - 1n) / MARGIN_DEN;

export async function gasPrice(provider) {
  const fee = await provider.getFeeData();
  const price = fee.gasPrice ?? fee.maxFeePerGas;
  if (!price || price <= 0n) throw new Error("RPC returned no usable gas price.");
  return { price, fee };
}

/** L1 data fee for rollups that charge it outside gas (OP Stack, Scroll). */
export async function l1Fee(chainId, provider, data) {
  const oracle = OP_STACK.has(Number(chainId)) ? OP_GAS_ORACLE : Number(chainId) === 534352 ? SCROLL_GAS_ORACLE : null;
  if (!oracle) return 0n;
  const contract = new Contract(oracle, ["function getL1Fee(bytes) view returns (uint256)"], provider);
  return await contract.getL1Fee(data);
}

/** Some chains fold L1 costs into gas units; returns a x1000 scale factor. */
export async function gasCalibration(provider, from, to) {
  const data = `0x${"11".repeat(900)}`;
  const expected = 21_000n + 900n * 16n;
  try {
    const estimate = await provider.estimateGas({ from, to, data });
    return estimate > expected ? (estimate * 1000n) / expected : 1000n;
  } catch {
    return 1000n;
  }
}

/** Native-coin cost of `gas` units of a ~900-byte transaction, +20%. */
export async function quoteTransactionCost({ chainId, provider, gas, from, to }) {
  const { price } = await gasPrice(provider);
  const calibration = await gasCalibration(provider, from, to);
  const l1 = await l1Fee(chainId, provider, hexlify(randomBytes(900))).catch(() => 0n);
  return withMargin(((gas * calibration) / 1000n) * price + l1);
}
