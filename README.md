# Arithmos Bridge

Off-chain services and contracts that move assets between source chains and Arithmos (chain `7777002`). Every cross-chain message is checked by a 2-of-3 quorum of independently operated attestors before a relayer submits it.

| | |
| --- | --- |
| Arithmos chain ID | `7777002` (`0x76aaea`) |
| Quorum | 2 of 3 attestors |
| Action signatures | ML-DSA-87 (post-quantum) |
| Public RPC | https://rpc.arithmos.fun |
| Explorer | https://explorer.arithmos.fun |
| Live source chains | Robinhood Chain (4663), Ethereum (1), Base (8453), BNB Chain (56) |

## Source vault (V3)

The V3 source vault has the same address on every source chain: [`0x8888da0d17469eD2e4498Cc4415224E669Bc8888`](https://robinhoodchain.blockscout.com/address/0x8888da0d17469eD2e4498Cc4415224E669Bc8888). It is live on Robinhood Chain, [Ethereum](https://etherscan.io/address/0x8888da0d17469eD2e4498Cc4415224E669Bc8888), [Base](https://basescan.org/address/0x8888da0d17469eD2e4498Cc4415224E669Bc8888) and [BNB Chain](https://bscscan.com/address/0x8888da0d17469eD2e4498Cc4415224E669Bc8888); users activate other supported chains from the Markets app. Assets shielded into the vault are credited to the owner's Ledger on Arithmos, and Unshield releases them back from the same vault after the attestor quorum confirms.

## Robinhood Chain (4663)

Robinhood Chain was the first live source chain; V1 ran on Robinhood Chain only.

| Contract | Address |
| --- | --- |
| Market vault (V3, ownerless) | [`0x8888da0d17469eD2e4498Cc4415224E669Bc8888`](https://robinhoodchain.blockscout.com/address/0x8888da0d17469eD2e4498Cc4415224E669Bc8888) |
| Market vault (V2, retired) | [`0x6d5058b6E4AA2Ba214dC75a003250F70d4EDe482`](https://robinhoodchain.blockscout.com/address/0x6d5058b6E4AA2Ba214dC75a003250F70d4EDe482) |
| Market vault (V1, retired) | [`0x1568A6b89559f6a6D761Fa4ebf8a26cccb218773`](https://robinhoodchain.blockscout.com/address/0x1568A6b89559f6a6D761Fa4ebf8a26cccb218773) |

Why the earlier versions are retired:

- **V1** was the first release: one vault on Robinhood Chain only. V2 replaced it with multi-chain contracts, one vault per source chain and chains that users can activate themselves.
- **V2** was the mainnet test release. It kept an owner and an emergency sweep so funds could be rescued if a bug appeared. V3 replaces it with ownerless contracts: no owner, no admin, no pause and no upgrade.

The services no longer serve V1 or V2. Full V1 and V2 addresses on every chain are in [docs/ARITHMOS-MARKET-BRIDGE.md](docs/ARITHMOS-MARKET-BRIDGE.md).

The V3 vault has the same address on every source chain, so other chains that users activate from Markets get this address too. Contract source: [`contracts/v3/ArithmosSourceMarketVaultV3.sol`](contracts/v3/ArithmosSourceMarketVaultV3.sol). Chain configuration: [`services/`](services/) (chain ID `4663`).

## Repository layout

```
services/    Node.js services and their tests
contracts/   Solidity contracts for custody, gateways, market tokens and vaults
             (contracts/v3: the ownerless version 3 market contracts)
scripts/     Build script for the version 3 contracts
test/v3/     Tests for the version 3 contracts
docker/      One image per service, plus the shared entrypoints
docs/        Design notes for the market bridge and action authorization
```

## Services

| Service | What it does |
| --- | --- |
| `bridge-attestor-service.mjs` | Verifies ARITHM bridge deposits, refunds and returns against both chains, then signs them |
| `bridge-relayer-service.mjs` | Scans confirmed bridge events, collects a 2-of-3 quorum and submits the transaction |
| `market-attestor-service.mjs` | Verifies market registrations, shields and unshields before signing |
| `market-relayer-service.mjs` | Relays market deposits and returns once a quorum has signed |
| `system-b-attestor-service.mjs` | Attestor for System B market vaults on each supported source chain |
| `system-b-relayer-service.mjs` | Relayer for System B: mints market tokens on shield, releases source tokens on unshield |
| `system-b-activator-service.mjs` | Activates a vetted source chain on request: deploys the canonical vault, collects 2-of-3 approvals and adds the chain to the hub, refunding the user if anything fails first |
| `action-auth-service.mjs` | Checks ML-DSA-87 signatures on user actions before they reach the chain |

Attestors read from public RPC endpoints only and verify finality, exact transaction logs, amounts, deadlines and typed-data domains before they sign. Relayers keep their scan cursors on persistent storage, so a restart never skips or repeats an event.

## Keys

Signing keys never live in this repository or in an image. On first boot a service reads its key from a one-time `*_PRIVATE_KEY` variable, writes it to the mounted volume at `/var/lib/arithmos`, and removes it from the process environment. Service-to-service calls use bearer tokens of at least 32 characters, also supplied through the environment.

## Run the tests

Requires Node.js 22 or newer.

```bash
npm install
npm test
```

The tests compile the contracts with `solc` and run them on a local `ganache` chain. Nothing connects to a live network.

## Build an image

Build from the repository root, choosing the service's Dockerfile:

```bash
docker build -f docker/Dockerfile.market-relayer -t arithmos-market-relayer .
```

## Documentation

- [Market bridge design](docs/ARITHMOS-MARKET-BRIDGE.md)
- [Action authorization](docs/ARITHMOS-ACTION-AUTH.md)
- Docs: https://docs.arithmos.fun
- Developer docs: https://developers.arithmos.fun
- Markets API (OpenAPI 3.1): https://markets.arithmos.fun/openapi.json

## License

- The version 3 market contracts in `contracts/v3/` are under the Business Source License 1.1. See [contracts/v3/LICENSE](contracts/v3/LICENSE). You may read, test, fork and build on them, and integrate with the official Arithmos deployments, but you may not deploy them or a derivative in production before the change date. On 2028-12-18 they become available under GPL-3.0-or-later.
- Everything else in this repository is under the Apache License 2.0. See [LICENSE](LICENSE).
