# Arithmos Markets bridge: design and release status

## Chosen product rules

- Robinhood Chain is the source of market assets. Each market is identified by the exact Robinhood token contract address, not by its ticker or display name.
- Robinhood custody uses one shared, multi-market vault. Accounting is keyed by the market and unique deposit/return IDs.
- Arithmos creates one 18-decimal ERC-20 mirror per Robinhood market. A confirmed gross source deposit mints the same gross amount on Arithmos; the 1% fee portion is held in a protocol fee reserve, and the net portion goes to the user's Arithmos UserVault or backing position.
- Add Backing deposits the matching Robinhood token and creates a seven-day-minimum-lock Arithmos backing position. Unshield and backing exits return the matching source token through the same cross-chain settlement path.
- Robinhood fees are allocated 0.20% to the creator, 0.50% to eligible backers, and 0.30% to the Foundation. Unallocated backer share and rounding remainder go to the Foundation.
- The Arithmos-side 1% fee mirror is burned only after attestors verify that the corresponding Robinhood fee claim completed. UserVault-to-UserVault transfers have no bridge fee.
- A 2-of-3 independent attestor quorum verifies final source and destination events. A relayer pays Arithmos transaction gas; the user pays Robinhood transaction gas.
- An operations EOA is configured immutably. It can immediately sweep all balances from a selected source market or Arithmos vault/system module. Sweeping Robinhood custody or the Arithmos gateway permanently pauses that bridge contract. The EOA has no timelock or multisig protection.
- A UserVault is a contract belonging to one connected EOA. The EOA is not the Arithmos market-token recipient. Market tokens may only be transferred to registered user or system vaults, except an authorized vault may transfer to the fixed operations EOA during emergency sweep.

## Version 3: ownerless contracts

V2 was the mainnet test release. It kept an owner and a fixed operations address with an emergency sweep, so funds could be rescued if a bug appeared. V3 replaces it with contracts that have no privileged path at all. The V3 source is in [`contracts/v3`](../contracts/v3).

- No owner, no admin, no emergency withdrawal, no pause, no upgrade. The attestor set, threshold, foundation, relayer, market registrar and action-auth signer are fixed at deployment and can never change.
- The deployer wires the Arithmos contracts once (`initialize`, `setBridgeIssuer`, `setGateway`, `setSystemModules`). Each call works one time only; after that the deployer has no power over any contract.
- Assets leave a source vault only for a finalized Unshield or backing exit confirmed by 2 of 3 attestors, as a fee claim, or as a refund of a deposit that was never credited. Every Ledger action still needs the owner's wallet signature plus the ML-DSA-87 permit.
- The source vault constructor has no chain-specific arguments (the chain ID is read from the block). Every vault is created through CreateX (`0xba5Ed099633D3B313e4D5F7bdc1305d3c28ba5Ed`) with a salt guarded by the activator address, so the vault has one address on every source chain and only the activator can create it there.
- A native-coin market registers through `registerNativeMarket`, which takes the attested name and symbol hashes.
- Ledgers refuse native ARITHM: with no sweep, coins sent to a Ledger could never leave it.
- Every V3 contract exposes `ARITHMOS_ABOUT` and the project links as constants, listed first under Read Contract on explorers.
- Services select the generation with `ARITHMOS_MARKETS_CONTRACT_VERSION` (2 or 3).

Accepted trade-offs: with no rotation, losing two attestor keys stops Unshield permanently, and two stolen attestor keys could release funds with no way to pause. The attestor and action-auth keys must therefore be backed up offline. V3 is tested (including V2-vs-V3 parity for every user flow) but has not had an independent audit.

The V3 contracts are under the Business Source License 1.1 until 2028-12-18, then GPL-3.0-or-later. See [contracts/v3/LICENSE](../contracts/v3/LICENSE).

### V3 mainnet deployment

V3 is live. It launched on Robinhood Chain; Ethereum, BNB Chain and every other supported chain are activated by users from the Markets UI, and each gets its vault at the same address. The deploy script's verification passed every check (code, one-time wiring, roles, attestor set, vault registration).

Arithmos 7777002:

| Contract | Address |
| --- | --- |
| Market gateway | `0x243091104cC62ade74f75628dcA0eEf614465382` |
| Ledger (UserVault) factory | `0x0aFD88C2f81fc8175acc34Bf0C309759E76D1355` |
| Market token factory | `0x7210B58685ef5132031a47DB1e491Feb8BC636d0` |
| Backing vault | `0x57363c37327E7cF8eD5Ad3E54277794bcbC6a46A` |
| Fee burn reserve | `0xB46931297BB3458065c1EbAFa70bAbcDe582F5fE` |
| Action verifier | `0xbeA683D8ae646B3Cad95836ccB7F08E648c2CA84` |

Source vault, the same on every chain: `0x8888da0d17469eD2e4498Cc4415224E669Bc8888`, live on Robinhood Chain (4663), Ethereum (1), Base (8453) and BNB Chain (56). Other supported chains are activated by users from the Markets app.

The V2 contracts below are retired: the services no longer serve them, and their remaining balances are swept to the V2 operations address. The sections below describe V2.

## Contract roles

### Robinhood Chain

`RobinhoodMarketVault` is the shared custody and market-accounting contract. It records exact source token addresses, deposit purposes, creator/backer fee balances, return requests, refunds, and cancellation tombstones. Attested registrations and return/refund proofs bind each operation to both chains and exact transaction logs.

### Arithmos

- `ArithmosUserVaultFactory` creates one deterministic UserVault per EOA and stores the immutable emergency operations address.
- `ArithmosMarketTokenFactory` registers one market token per exact Robinhood source address and carries the same emergency operations address into each token.
- `ArithmosMarketBridgeGateway` mints confirmed Shield/Add Backing amounts, escrows return amounts, finalizes source releases, cancels expired requests, and burns fee mirrors after verified source claims.
- `ArithmosBackingVault` stores positions and unlock times.
- `ArithmosFeeBurnReserve` stores bridge-fee mirrors until attested payout/burn.

### Off-chain services

- Three separately operated `market-attestor-service.mjs` instances verify both public RPCs, source and destination contract state, finality, exact transaction logs, amounts, vault ownership, deadlines, and typed-data domains before signing.
- `market-relayer-service.mjs` scans confirmed events, keeps independent source/destination cursors on persistent storage, verifies a distinct 2-of-3 quorum, submits transactions, and exposes authenticated recovery endpoints for the two-stage deposit/return cancellation process.
- The portal's Pons lookup verifies an exact PonsFamily listing against the reported Robinhood launch event and token metadata, then gets price/logo metadata from DEX Screener where available. It also checks the configured Arithmos factory mapping before routing an existing market.

## Cancellation safety

An expired Shield deposit cannot be refunded based only on “no credit found.” An attested destination `DepositCancelled` tombstone must be finalized before the source refund. Likewise, an expired Arithmos return request first writes a permanent cancellation marker on Robinhood. Arithmos restores the returned tokens only after that source marker is finalized. These tombstones prevent a delayed old proof from crediting or releasing the same asset after cancellation.

## Emergency sweep consequence

The fixed operations EOA can move all balances held by a chosen UserVault, backing vault, fee reserve, gateway, or Robinhood source vault directly to itself. A sweep from Robinhood custody or the Arithmos gateway permanently disables normal bridge activity for that contract. A sweep from a UserVault or backing/fee module does not provide user-by-user recovery or automatically repair accounting; users may lose their assets and claims. If the EOA key is compromised, the attacker can drain any vault balance and permanently lock bridge flows. The configured address must be reviewed before deployment.

## Implemented locally

- Source custody, exact-CA market registration, fee allocation, deposits, backing, returns, refunds, emergency sweeps, and permanent pause.
- Arithmos per-user vault and per-market ERC-20 factory, gateway settlement, backing positions, fee reserve, emergency sweeps, and EOA recipient restrictions.
- Three-attestor service configuration and typed proof verification.
- Confirmed-event relayer with persistent independent cursors, quorum signature checks, and authenticated cancellation/recovery triggers.
- Pons listing and Robinhood on-chain launch verification; live DEX price/logo lookup; Arithmos factory mapping verification.
- Portal transaction paths for market registration, Shield, Add Backing, UserVault transfer, Unshield, backing exit, fee claims, and the one-time faucet. Writes remain gated by deployed-contract bytecode and service health; there are no simulated successes.
- Portal status APIs read source and destination receipts, pending return records, open backing positions, fee balances, and the corresponding fee burn from the configured public RPCs. Backing history fails closed when the configured scan range exceeds its bounded live-RPC limit.
- Browser action authorization keeps the password and ML-DSA private key local. The isolated service verifies ML-DSA and wallet signatures and issues a short-lived ECDSA permit; the EVM verifier checks the exact action, registered key commitment, wallet signature, permit signer, chain, and expiry. This is not native on-chain ML-DSA.
- Local tests cover fee accounting, cancellation tombstones, exact market identity, vault restrictions, direct emergency sweep, an authorized relayed UserVault transfer, and portal status handling.

## Mainnet contract deployment

The V2 market contracts (retired) were deployed on Arithmos 7777002, with one source vault on each active source chain. These were the addresses the service reported at `https://markets.arithmos.fun/market-api/readiness`. The deployment script verified runtime bytecode, constructor roles, attestor sets, and the linked factory, gateway, backing, and fee modules. This confirms deployment and wiring only; it is not a source-code verification or an independent security audit.

Arithmos 7777002:

| Contract | Address |
| --- | --- |
| Market gateway (Shield mint and Unshield return) | `0x6d5058b6E4AA2Ba214dC75a003250F70d4EDe482` |
| UserVault factory (one UserVault per user) | `0xEC77B401D07a95632BECB2842Dd7E82FE90BbDd1` |
| Backing vault | `0xf3BF81EbDDb4E1b8c8724422447044087B4dF422` |
| Market-token factory | `0x1568A6b89559f6a6D761Fa4ebf8a26cccb218773` |
| Action verifier | `0xC0881Fa80bF0a378d07c54554195CBf9F2CF17Bc` |
| Fee-burn reserve | `0x23e819726a39f6363747674fc470CDF5Fd77983E` |
| Native faucet | `0xB5bbD31064f863518bD81832a3190070E5DaFf10` |
| UserVault relayer (sender) | `0xc85B7aC8E7699ec03D9915f09381C593871C1D1f` |

Source vaults:

| Chain | Source vault |
| --- | --- |
| Robinhood Chain 4663 | `0x6d5058b6E4AA2Ba214dC75a003250F70d4EDe482` |
| Ethereum 1 | `0xEC77B401D07a95632BECB2842Dd7E82FE90BbDd1` |
| BNB Chain 56 | `0x698fdcF71fa3eFDb5c551D1a6b0D0BabE776Da34` |

The same deployer deploys on every chain, so one address can belong to different contracts on different chains (for example `0x6d50…e482` is the Robinhood source vault and the Arithmos market gateway). Always read an address together with its chain ID.

The first (V1) deployment is retired and no longer used by the service. V1 had a single vault on Robinhood Chain; V2 replaced it with one vault per source chain and user-activated chains. V1 addresses: Robinhood vault `0x1568A6b89559f6a6D761Fa4ebf8a26cccb218773` on chain 4663, and on Arithmos the UserVault factory `0x731bE9e7C886c08CAD225033F2Ec6255b46AAd68`, market-token factory `0xDf22Bc6D7CDcCB546A67855DbCDc5c38Ea328202`, action verifier `0x88F573C850949a4554c4AC312b15EA6Df8160DF2`, fee-burn reserve `0x005EE28552E0558D1Bf815efBa2e6340c4975D23`, market gateway `0x942227432CCE49295FF0B66Fa77e9cb7689307b8` and backing vault `0x7dcfCf3bFD0ab6275f640A0c95d827A7F0295d87`.

The faucet has a per-wallet one-time claim guard and a maximum global claim count of `uint256.max`; it is funded with ARITHM and has paid six claims of 10 ARITHM each (999,940 ARITHM left on 2026-12-16).

## Not live or production-ready

Markets are registered and Shield and Unshield run for Robinhood Chain, Ethereum and BNB Chain through the attestors, action-auth service, relayer and API/indexer. Portal mainnet writes remain gated. The immutable operations EOA can sweep user and system vault balances directly, without a timelock or multisig. The deployed code has not received an independent security audit. ML-DSA is verified off-chain because Arithmos has no ML-DSA precompile; the JavaScript implementation and key-management model still require independent product security review.

The following work remains before a production release:

1. Finish full-flow test coverage for fee-claim submission, return cancellation recovery, and browser-to-relayer action authorization; then run one release test against independently operated services and both target chains.
2. Complete an independent security review of the Solidity and JavaScript ML-DSA/action-authorization boundaries, including the immutable emergency sweep, service signing keys, relayer limits, and key rotation.
3. Provision separate persistent keys and volumes for the three market attestors, action-auth signer, relayer, and API/indexer services. No signer private keys are present in the deployment repository.
4. Start the persistent indexer, API, action-auth service, three attestors, relayer, and faucet. Use the Robinhood vault deployment block `134234091` as the source scan start.
5. Fund the faucet only after confirming its budget; the deployed contract has no withdrawal path.
6. Run one low-value live Shield → credit → Unshield → source release → finalization cycle, plus Add Backing → seven-day lock → exit, fee claim/burn, faucet replay rejection, and cancellation recovery.
7. Complete the independent review and confirm service budgets and recovery procedures, then connect `markets.arithmos.fun` with TLS only after the full live cycle passes.

## Deployment sequence and safety gate

The contracts are already deployed. Do not enable customer transactions until the remaining service, independent-review, and full-flow test requirements above pass.

The deployment script (kept in the private operations repository) defaults to a read-only preflight, requires `--execute` to broadcast, validates the two chain IDs and role addresses, checkpoints public transaction data locally, and verifies on-chain constructor/module values. Never place signer keys in the role JSON or manifest.
