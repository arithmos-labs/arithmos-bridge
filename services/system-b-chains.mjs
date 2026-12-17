// System B source-chain registry: the single source of truth for which EVM
// chains are live, their public RPCs, native coin, confirmation depth, the
// official tokens that get an "official" label and are pre-registered at
// deploy time, and launchpad provenance labels.
//
// Status:
//   live         deployed by us at launch (Ethereum, Robinhood Chain)
//   activatable  vetted chain with trusted public RPCs; a user can activate it
//                from Factory by paying the activator (deploy gas + 20%)
//   coming-soon  not activatable yet (reason given)
//
// Official labels and launchpad labels are display metadata kept off-chain;
// they never change custody rules. Every address below is re-checked on-chain
// (code present, symbol and decimals match) by the deploy dry-run before any
// transaction is sent, so a wrong entry stops the deploy instead of shipping.
//
// Sources: native USDC addresses come from Circle's published USDC contract
// address list. USDT entries are Tether-issued USDT or USDT0 (Tether's
// omnichain USDT). Bridged stablecoins that the issuer does not back are not
// labeled official.

import { ONDO_ETHEREUM_TOKENS } from "./system-b-ondo-tokens.mjs";

export const NATIVE_TOKEN = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
export const ARITHMOS_CHAIN_ID = 7_777_002;
export const DEFAULT_CONFIRMATIONS = 12;

const usdc = (address) => ({ address, symbol: "USDC", decimals: 6, label: "official" });
const usdt = (address, symbol = "USDT") => ({ address, symbol, decimals: 6, label: "official" });

export const SYSTEM_B_CHAINS = [
  {
    chainId: 1,
    key: "ethereum",
    name: "Ethereum",
    status: "live",
    native: { name: "Ether", symbol: "ETH" },
    rpcUrls: ["https://ethereum-rpc.publicnode.com", "https://eth.llamarpc.com"],
    explorer: "https://etherscan.io",
    listing: "open",
    officialTokens: [
      usdc("0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"),
      usdt("0xdAC17F958D2ee523a2206206994597C13D831ec7"),
      { address: "0xe343167631d89B6Ffc58B88d6b7fB0228795491D", symbol: "USDG", decimals: 6, label: "official" },
    ],
    // Labeled official but not pre-registered; anyone registers them via Factory.
    labeledTokens: [
      { address: "0x6982508145454Ce325dDbE47a25d4ec3d2311933", symbol: "PEPE", label: "official" },
      { address: "0xaaeE1A9723aaDB7afA2810263653A34bA2C21C7a", symbol: "MOG", label: "official" },
      { address: "0xE0f63A424a4439cBE457D80E4f4b51aD25b2c56C", symbol: "SPX", label: "official" },
      { address: "0x95aD61b0a150d79219dCF64E1E6Cc01f0B64C4cE", symbol: "SHIB", label: "official" },
      { address: "0xe76C6c83af64e4C60245D8C7dE953DF673a7A33D", symbol: "RAILGUN", label: "official" },
    ],
    // Ondo Global Markets tokenized stocks: "Ondo official token" label.
    ondoTokens: ONDO_ETHEREUM_TOKENS,
    launchpads: [],
  },
  {
    chainId: 56,
    key: "bsc",
    name: "BNB Smart Chain",
    status: "activatable",
    native: { name: "BNB", symbol: "BNB" },
    rpcUrls: ["https://bsc-rpc.publicnode.com", "https://bsc-dataseed.bnbchain.org"],
    explorer: "https://bscscan.com",
    listing: "open",
    officialTokens: [usdt("0x55d398326f99059fF775485246999027B3197955")].map((token) => ({ ...token, decimals: 18 })),
    launchpads: [
      { key: "fourmeme", label: "Four.meme", url: "https://four.meme", factories: [] },
      { key: "flap", label: "Flap", url: "https://flap.sh", factories: [] },
    ],
  },
  {
    chainId: 8453,
    key: "base",
    name: "Base",
    status: "activatable",
    native: { name: "Ether", symbol: "ETH" },
    rpcUrls: ["https://mainnet.base.org", "https://base-rpc.publicnode.com"],
    explorer: "https://basescan.org",
    listing: "open",
    officialTokens: [usdc("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913")],
    launchpads: [{ key: "clanker", label: "Clanker", url: "https://clanker.world", factories: [] }],
  },
  {
    chainId: 42161,
    key: "arbitrum",
    name: "Arbitrum One",
    status: "activatable",
    native: { name: "Ether", symbol: "ETH" },
    rpcUrls: ["https://arb1.arbitrum.io/rpc", "https://arbitrum-one-rpc.publicnode.com"],
    explorer: "https://arbiscan.io",
    listing: "open",
    officialTokens: [
      usdc("0xaf88d065e77c8cC2239327C5EDb3A432268e5831"),
      usdt("0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9", "USDT0"),
    ],
    launchpads: [],
  },
  {
    chainId: 137,
    key: "polygon",
    name: "Polygon",
    status: "activatable",
    native: { name: "POL", symbol: "POL" },
    rpcUrls: ["https://polygon-rpc.com", "https://polygon-bor-rpc.publicnode.com"],
    explorer: "https://polygonscan.com",
    listing: "open",
    officialTokens: [
      usdc("0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359"),
      usdt("0xc2132D05D31c914a87C6611C10748AEb04B58e8F", "USDT0"),
    ],
    launchpads: [],
  },
  {
    chainId: 43114,
    key: "avalanche",
    name: "Avalanche C-Chain",
    status: "activatable",
    native: { name: "Avalanche", symbol: "AVAX" },
    rpcUrls: ["https://api.avax.network/ext/bc/C/rpc", "https://avalanche-c-chain-rpc.publicnode.com"],
    explorer: "https://snowtrace.io",
    listing: "open",
    officialTokens: [
      usdc("0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E"),
      usdt("0x9702230A8Ea53601f5cD2dc00fDBc13d4dF4A8c7", "USDt"),
    ],
    launchpads: [],
  },
  {
    chainId: 10,
    key: "optimism",
    name: "OP Mainnet",
    status: "activatable",
    native: { name: "Ether", symbol: "ETH" },
    rpcUrls: ["https://mainnet.optimism.io", "https://optimism-rpc.publicnode.com"],
    explorer: "https://optimistic.etherscan.io",
    listing: "open",
    officialTokens: [usdc("0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85")],
    launchpads: [],
  },
  {
    chainId: 999,
    key: "hyperevm",
    name: "HyperEVM",
    status: "activatable",
    native: { name: "HYPE", symbol: "HYPE" },
    rpcUrls: ["https://rpc.hyperliquid.xyz/evm"],
    explorer: "https://hyperevmscan.io",
    listing: "open",
    // Vault deploy exceeds small-block gas: the deployer enables big blocks first.
    deployNotes: ["big-blocks"],
    officialTokens: [
      usdc("0xb88339CB7199b77E23DB6E890353E22632Ba630f"),
      usdt("0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb", "USDT0"),
    ],
    launchpads: [],
  },
  {
    chainId: 4663,
    key: "robinhood",
    name: "Robinhood Chain",
    status: "live",
    native: { name: "Ether", symbol: "ETH" },
    rpcUrls: ["https://rpc.mainnet.chain.robinhood.com"],
    explorer: "https://robinhoodchain.blockscout.com",
    // Registration stays limited to the reviewed Robinhood asset allowlist.
    listing: "allowlist",
    officialTokens: [{ address: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", symbol: "USDG", decimals: 6, label: "official" }],
    launchpads: [],
  },
  {
    chainId: 99901,
    key: "elysium",
    name: "Elysium",
    status: "activatable",
    native: { name: "HYPE", symbol: "HYPE" },
    rpcUrls: ["https://rpc.elysium.kinetiq.xyz"],
    explorer: "https://elysium.kinetiq.xyz",
    listing: "open",
    officialTokens: [],
    launchpads: [
      { key: "montra", label: "Montra", url: "https://montra.markets", factories: [] },
      { key: "ascend", label: "Ascend", url: "https://ascend.xyz", factories: [] },
    ],
  },
  {
    chainId: 143,
    key: "monad",
    name: "Monad",
    status: "activatable",
    native: { name: "Monad", symbol: "MON" },
    rpcUrls: ["https://rpc.monad.xyz", "https://rpc1.monad.xyz"],
    explorer: "https://monadvision.com",
    listing: "open",
    officialTokens: [usdc("0x754704Bc059F8C67012fEd69BC8A327a5aafb603")],
    launchpads: [],
  },
  {
    chainId: 5000,
    key: "mantle",
    name: "Mantle",
    status: "activatable",
    native: { name: "Mantle", symbol: "MNT" },
    rpcUrls: ["https://rpc.mantle.xyz", "https://mantle-rpc.publicnode.com"],
    explorer: "https://mantlescan.xyz",
    listing: "open",
    officialTokens: [usdt("0x779Ded0c9e1022225f8E0630b35a9b54bE713736", "USDT0")],
    launchpads: [],
  },
  {
    chainId: 59144,
    key: "linea",
    name: "Linea",
    status: "activatable",
    native: { name: "Ether", symbol: "ETH" },
    rpcUrls: ["https://rpc.linea.build", "https://linea-rpc.publicnode.com"],
    explorer: "https://lineascan.build",
    listing: "open",
    officialTokens: [usdc("0x176211869cA2b568f2A7D4EE941E073a821EE1ff")],
    launchpads: [],
  },
  {
    chainId: 534352,
    key: "scroll",
    name: "Scroll",
    status: "activatable",
    native: { name: "Ether", symbol: "ETH" },
    rpcUrls: ["https://rpc.scroll.io", "https://scroll-rpc.publicnode.com"],
    explorer: "https://scrollscan.com",
    listing: "open",
    officialTokens: [],
    launchpads: [],
  },
  {
    chainId: 100,
    key: "gnosis",
    name: "Gnosis",
    status: "activatable",
    native: { name: "xDAI", symbol: "xDAI" },
    rpcUrls: ["https://rpc.gnosischain.com", "https://gnosis-rpc.publicnode.com"],
    explorer: "https://gnosisscan.io",
    listing: "open",
    officialTokens: [],
    launchpads: [],
  },
  {
    chainId: 25,
    key: "cronos",
    name: "Cronos",
    status: "activatable",
    native: { name: "Cronos", symbol: "CRO" },
    rpcUrls: ["https://evm.cronos.org", "https://cronos-evm-rpc.publicnode.com"],
    explorer: "https://cronoscan.com",
    listing: "open",
    officialTokens: [usdc("0x3D7F2C478aAfdB65542BCB44bCeeC05849999d2D")],
    launchpads: [],
  },
  {
    chainId: 98866,
    key: "plume",
    name: "Plume",
    status: "activatable",
    native: { name: "Plume", symbol: "PLUME" },
    rpcUrls: ["https://rpc.plume.org"],
    explorer: "https://explorer.plume.org",
    listing: "open",
    officialTokens: [usdc("0x222365EF19F7947e5484218551B56bb3965Aa7aF")],
    launchpads: [],
  },
  {
    chainId: 34443,
    key: "mode",
    name: "Mode",
    status: "activatable",
    native: { name: "Ether", symbol: "ETH" },
    rpcUrls: ["https://mainnet.mode.network"],
    explorer: "https://modescan.io",
    listing: "open",
    officialTokens: [],
    launchpads: [],
  },
  // Coming soon, with the reason they are not live yet.
  { chainId: 988, key: "stable", name: "Stable", status: "coming-soon", reason: "Native USDT0 shares one balance with its ERC-20; needs a dedicated test." },
  { chainId: 5042, key: "arc", name: "Arc", status: "coming-soon", reason: "Native USDC shares one balance with its ERC-20; needs a dedicated test." },
  { chainId: 42220, key: "celo", name: "Celo", status: "coming-soon", reason: "Native CELO shares one balance with its ERC-20; needs a dedicated test." },
  { chainId: 1284, key: "moonbeam", name: "Moonbeam", status: "coming-soon", reason: "Native GLMR shares one balance with its ERC-20; needs a dedicated test." },
  { chainId: 33139, key: "apechain", name: "ApeChain", status: "coming-soon", reason: "Official stablecoins rebase (apeUSD/apeETH)." },
  { chainId: 81457, key: "blast", name: "Blast", status: "coming-soon", reason: "USDB and WETH rebase for contracts by default." },
  { chainId: 324, key: "zksync", name: "zkSync Era", status: "coming-soon", reason: "Needs a zkSync-specific compiler build." },
];

// The V3 launch can cover fewer chains than V2. ARITHMOS_MARKETS_LAUNCH_CHAINS lists
// the chain IDs whose vault is deployed at launch (comma-separated); every other
// "live" chain becomes activatable, so users activate it from the UI.
const launchChainIds = String(globalThis.process?.env?.ARITHMOS_MARKETS_LAUNCH_CHAINS || "")
  .split(",").map((value) => Number(value.trim())).filter((value) => Number.isSafeInteger(value) && value > 0);
if (launchChainIds.length) {
  for (const chain of SYSTEM_B_CHAINS) {
    if (chain.status === "live" && !launchChainIds.includes(chain.chainId)) chain.status = "activatable";
  }
}

export const LIVE_CHAINS = SYSTEM_B_CHAINS.filter((chain) => chain.status === "live");
export const ACTIVATABLE_CHAINS = SYSTEM_B_CHAINS.filter((chain) => chain.status === "activatable");
/** Chains with vetted RPC and contract support (live now or activatable on demand). */
export const SUPPORTED_CHAINS = SYSTEM_B_CHAINS.filter((chain) => chain.status === "live" || chain.status === "activatable");
export const COMING_SOON_CHAINS = SYSTEM_B_CHAINS.filter((chain) => chain.status === "coming-soon");

export function chainById(chainId) {
  return SYSTEM_B_CHAINS.find((chain) => chain.chainId === Number(chainId)) || null;
}

/** Official/launchpad/Ondo label for a token on a chain, or null. */
export function officialLabelFor(chainId, tokenAddress, symbol = null) {
  const chain = chainById(chainId);
  if (!chain || chain.status === "coming-soon") return null;
  const address = String(tokenAddress || "").toLowerCase();
  if (address === NATIVE_TOKEN.toLowerCase()) return { label: "official", text: `Official ${chain.native.symbol}` };
  const match = [...(chain.officialTokens || []), ...(chain.labeledTokens || [])]
    .find((token) => token.address.toLowerCase() === address);
  if (match) return { label: "official", text: `Official ${match.symbol}` };
  const ondo = (chain.ondoTokens || []).find((token) => token.address.toLowerCase() === address);
  // An Ondo entry counts only when the token's on-chain symbol matches it (when the caller knows it).
  if (ondo && (symbol === null || symbol === undefined || String(symbol) === ondo.symbol)) {
    return { label: "ondo", text: "Ondo official token" };
  }
  return null;
}

/** Markets registered by the deployer at launch: native coin plus official stablecoins. */
export function launchMarkets(chain) {
  return [
    { address: NATIVE_TOKEN, symbol: chain.native.symbol, name: chain.native.name, decimals: 18 },
    ...(chain.officialTokens || []),
  ];
}
