# Arithmos action authorization

## Current phase boundary

This document covers authorization only. It does not implement market registration, relaying, shielding, unshielding, backing, claims, faucet calls, Railway deployment, or mainnet contract deployment. Those remain locked until this authorization phase is implemented and verified.

The new verifier and authorization service are source code only. They are not deployed, and no live contract address is configured.

## Password and local ML-DSA credential

- A password must contain at least eight characters. No character-class rules apply.
- The password stays in the browser. It is never sent to the authorization service, an RPC, a transaction, or a contract.
- The browser uses scrypt (`N=32768`, `r=8`, `p=1`) and AES-256-GCM to encrypt the user's ML-DSA-87 secret key. The credential contains the public key and encrypted secret-key bytes only.
- The user enters the password locally to decrypt the secret key in memory and sign the exact UserVault action hash. The implementation clears temporary byte arrays on a best-effort basis after use.
- The key is ML-DSA-87 under FIPS 204. The current JavaScript implementation documents variable signing time and JavaScript memory-handling limits. It is not independently audited for this product and must not be described as hardware-backed, side-channel-proof, or independently certified. A separate security review is required before mainnet use.

## Wallet signature and permit

1. The wallet signs an EIP-712 authorization binding the EOA, exact UserVault action hash, registered ML-DSA public-key hash, ML-DSA proof commitment, chain ID `7777002`, verifier address, and short expiry.
2. The browser submits the public key, ML-DSA signature, and wallet signature to the private action-auth service. The request schema rejects password and secret-key fields.
3. The service reads the registered public-key hash from the verifier contract, validates the ML-DSA public key and signature, and validates the wallet's EIP-712 signature.
4. The service signs the same typed authorization using a dedicated action-auth key. This key must remain separate from the bridge/market relayer key and the operations key.
5. The UserVault passes the wallet signature, public-key hash, proof commitment, expiry, and service signature to `ArithmosActionVerifier`. The contract checks the EOA signature, the currently registered key hash, exact action hash, chain/domain, expiry, and service signature. Any invalid or missing part fails closed.

The current Arithmos Besu/EVM configuration has no ML-DSA precompile. Therefore, the contract does **not** perform ML-DSA mathematics on-chain. The action-auth service verifies the ML-DSA proof and the contract verifies the service's short-lived attestation. Do not describe this as native on-chain ML-DSA verification. Native verification would require a protocol/precompile change or a separately reviewed smart-account implementation.

## Key registration

The EOA signs a one-use `RegisterMLDSAKey` EIP-712 message. A relayer may submit that signature in a later phase. The contract stores only `keccak256(publicKey)`, not the public key, password, secret key, or ML-DSA signature. A registration nonce prevents replay. Re-registering a key immediately invalidates authorizations for the prior key.

## Service configuration

The service refuses to start unless all required values are set and the RPC reports Chain ID `7777002` with bytecode present at the configured verifier:

- `ARITHMOS_ACTION_AUTH_SIGNER_PRIVATE_KEY`
- `ARITHMOS_ACTION_AUTH_API_TOKEN`
- `ARITHMOS_ACTION_VERIFIER_ADDRESS`
- `ARITHMOS_RPC_URL` (defaults to `https://rpc.arithmos.fun`)
- `ARITHMOS_CHAIN_ID` (must be `7777002`)

The service requires a bearer token, limits authorization requests per wallet, bounds request size, and exposes only a minimal health response. The token and signing key must be provisioned through the deployment secrets manager; never put them in source control or browser code.

## Verification requirements before unlocking transactions

- Compile and test the verifier against the exact `UserVault` authorization encoding.
- Run integration tests against a deployed verifier and factory on the intended chain.
- Independently review ML-DSA implementation, key generation, key backup/recovery, browser memory handling, signing UI, action-hash construction, and action-auth signer operations.
- Confirm the action-auth signing key is isolated from relayer and operations keys.
- Keep UserVault outflows locked until the verifier address is configured and the full authorization path passes the final release test.
