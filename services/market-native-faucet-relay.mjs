import { Contract, getAddress, verifyTypedData } from "ethers";
import { ARITHMOS_MARKET_CHAIN_ID } from "./market-bridge-proof-verifier.mjs";

const FAUCET_ABI = [
  "function hasClaimed(address) view returns (bool)",
  "function totalClaims() view returns (uint256)",
  "function maxClaims() view returns (uint256)",
  "function CLAIM_AMOUNT() view returns (uint256)",
  "function paused() view returns (bool)",
  "function claim(address,uint256,bytes)",
];
const CLAIM_TYPES = {
  FaucetClaim: [
    { name: "account", type: "address" },
    { name: "deadline", type: "uint256" },
  ],
};

export async function relayNativeFaucetClaim({
  provider,
  wallet,
  faucetAddress,
  relayerAddress,
  body,
  nowSeconds,
}) {
  const network = await provider.getNetwork();
  if (network.chainId !== ARITHMOS_MARKET_CHAIN_ID) {
    throw new Error("The faucet relayer is not connected to Arithmos Chain ID 7777002.");
  }
  const account = getAddress(body?.account || "");
  const expectedRelayer = getAddress(relayerAddress || "");
  const checkedFaucet = getAddress(faucetAddress || "");
  if (wallet.address.toLowerCase() !== expectedRelayer.toLowerCase()) {
    throw new Error("The faucet relayer key does not match its configured address.");
  }

  const signature = body?.signature;
  const deadline = body?.deadline;
  const latestBlock = await provider.getBlock("latest");
  const now = nowSeconds ?? Number(latestBlock.timestamp);
  if (
    typeof signature !== "string"
      || !/^0x[0-9a-fA-F]{130}$/.test(signature)
      || !Number.isSafeInteger(deadline)
      || deadline < now
      || deadline > now + 300
  ) throw new Error("The faucet signature must be valid and expire within five minutes.");
  if (!/^0x0*$/i.test(await provider.getCode(account))) {
    throw new Error("The 10 ARITHM claim is available to EOA wallets only.");
  }

  const faucet = new Contract(checkedFaucet, FAUCET_ABI, wallet.connect(provider));
  if (await faucet.hasClaimed(account)) return { status: "already-claimed", account };
  if (await faucet.paused()) throw new Error("The ARITHM faucet is paused.");
  if ((await faucet.totalClaims()) >= (await faucet.maxClaims())) {
    throw new Error("The ARITHM faucet has reached its approved claim budget.");
  }
  const amount = await faucet.CLAIM_AMOUNT();
  if ((await provider.getBalance(checkedFaucet)) < amount) {
    throw new Error("The ARITHM faucet does not have enough funded claims.");
  }

  const domain = {
    name: "Arithmos Native Faucet",
    version: "1",
    chainId: Number(ARITHMOS_MARKET_CHAIN_ID),
    verifyingContract: checkedFaucet,
  };
  if (
    verifyTypedData(domain, CLAIM_TYPES, { account, deadline }, signature).toLowerCase()
      !== account.toLowerCase()
  ) throw new Error("Faucet signature does not match the connected wallet.");

  const transaction = await faucet.claim(account, deadline, signature);
  try {
    const receipt = await transaction.wait(1);
    if (!receipt || receipt.status !== 1) {
      throw new Error("Faucet claim transaction failed.");
    }
    return {
      status: "confirmed",
      account,
      amount: amount.toString(),
      transaction: {
        hash: receipt.hash,
        status: "confirmed",
        blockNumber: receipt.blockNumber,
      },
    };
  } catch (error) {
    throw Object.assign(
      new Error(error?.shortMessage || error?.message || "Faucet claim transaction failed."),
      { transaction: { hash: transaction.hash, status: "failed" } },
    );
  }
}
