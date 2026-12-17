// Tests for the ownerless version 3 market contracts. Every contract is
// compiled with the pinned settings from scripts/build-v3.mjs and run on local
// ganache chains. Nothing connects to a live network.
import assert from "node:assert/strict";
import test from "node:test";
import ganache from "ganache";
import solc from "solc";
import {
  AbiCoder,
  BrowserProvider,
  Contract,
  ContractFactory,
  Interface,
  Wallet,
  getCreate2Address,
  keccak256,
  parseEther,
  toUtf8Bytes,
  zeroPadValue,
} from "ethers";
import { compileV3, SETTINGS } from "../../scripts/build-v3.mjs";

const ARITHMOS = 7_777_002;
const ROBINHOOD = 4_663;
const BNB = 56;
const NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
const coder = AbiCoder.defaultAbiCoder();

const keys = {
  deployer: `0x${"11".repeat(32)}`,
  relayer: `0x${"22".repeat(32)}`,
  foundation: `0x${"33".repeat(32)}`,
  service: `0x${"44".repeat(32)}`,
  alice: `0x${"55".repeat(32)}`,
  bob: `0x${"66".repeat(32)}`,
  stranger: `0x${"77".repeat(32)}`,
  attestorA: `0x${"a1".repeat(32)}`,
  attestorB: `0x${"b2".repeat(32)}`,
  attestorC: `0x${"c3".repeat(32)}`,
};
const attestorWallets = [keys.attestorA, keys.attestorB, keys.attestorC]
  .map((key) => new Wallet(key))
  .sort((a, b) => (a.address.toLowerCase() < b.address.toLowerCase() ? -1 : 1));
const attestors = attestorWallets.map((wallet) => wallet.address);

const artifacts = compileV3();

// Small helpers compiled only for the tests.
const helperOutput = JSON.parse(solc.compile(JSON.stringify({
  language: "Solidity",
  sources: {
    "Helpers.sol": {
      content: `
        pragma solidity ^0.8.30;
        contract TestToken {
          string public name = "Test Dollar";
          string public symbol = "TUSD";
          uint8 public decimals = 6;
          mapping(address => uint256) public balanceOf;
          mapping(address => mapping(address => uint256)) public allowance;
          function mint(address to, uint256 amount) external { balanceOf[to] += amount; }
          function approve(address spender, uint256 amount) external returns (bool) { allowance[msg.sender][spender] = amount; return true; }
          function transfer(address to, uint256 amount) external returns (bool) { balanceOf[msg.sender] -= amount; balanceOf[to] += amount; return true; }
          function transferFrom(address from, address to, uint256 amount) external returns (bool) {
            allowance[from][msg.sender] -= amount; balanceOf[from] -= amount; balanceOf[to] += amount; return true;
          }
        }
        contract Create2Deployer {
          event Deployed(address deployed);
          function deploy(bytes32 salt, bytes calldata code) external returns (address deployed) {
            bytes memory initCode = code;
            assembly { deployed := create2(0, add(initCode, 0x20), mload(initCode), salt) }
            require(deployed != address(0), "deploy failed");
            emit Deployed(deployed);
          }
        }`,
    },
  },
  settings: { ...SETTINGS, outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } },
})));
const helper = (name) => {
  const entry = helperOutput.contracts["Helpers.sol"][name];
  return { abi: entry.abi, bytecode: `0x${entry.evm.bytecode.object}` };
};

async function chain(chainId) {
  const raw = ganache.provider({
    chain: { chainId, hardfork: "london", vmErrorsOnRPCResponse: true },
    wallet: { accounts: Object.values(keys).map((secretKey) => ({ secretKey, balance: parseEther("1000") })) },
    logging: { quiet: true },
  });
  // Ganache puts revert data in error.data.result; ethers expects error.data.
  const eip1193 = {
    request: async (args) => {
      try {
        return await raw.request(args);
      } catch (error) {
        if (error?.data && typeof error.data === "object" && typeof error.data.result === "string") {
          throw Object.assign(new Error(error.message), { code: 3, data: error.data.result });
        }
        throw error;
      }
    },
  };
  const provider = new BrowserProvider(eip1193, chainId, { cacheTimeout: -1 });
  const signers = Object.fromEntries(Object.entries(keys).map(([name, key]) => [name, new Wallet(key, provider)]));
  return { provider, signers, chainId };
}

async function deploy(signer, artifact, ...args) {
  const contract = await new ContractFactory(artifact.abi, artifact.bytecode, signer).deploy(...args);
  await contract.waitForDeployment();
  return contract;
}

async function now(provider) {
  return (await provider.getBlock("latest")).timestamp;
}

async function quorum(domain, types, value, count = 2) {
  const signatures = [];
  for (const wallet of attestorWallets.slice(0, count)) signatures.push(await wallet.signTypedData(domain, types, value));
  return signatures;
}

const errorInterface = new Interface([...new Map(Object.values(artifacts)
  .flatMap((artifact) => artifact.abi.filter((entry) => entry.type === "error"))
  .map((entry) => [`${entry.name}(${entry.inputs.map((input) => input.type).join(",")})`, entry])).values()]);

function revertName(error) {
  const data = typeof error?.data === "string" ? error.data : error?.info?.error?.data;
  if (typeof data !== "string" || data.length < 10) return null;
  try {
    return errorInterface.parseError(data)?.name || data.slice(0, 10);
  } catch {
    return data.slice(0, 10);
  }
}

async function expectRevert(promise, errorName) {
  let caught = null;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, `expected a revert${errorName ? ` with ${errorName}` : ""}`);
  if (errorName) assert.equal(revertName(caught), errorName);
}

const FORBIDDEN = [
  "owner()", "pendingOwner()", "transferOwnership(address)", "acceptOwnership()", "renounceOwnership()",
  "emergencyOps()", "emergencySweep(address)", "emergencySweep(bytes32)", "emergencySweepNative()",
  "paused()", "setPaused(bool,bytes[])", "setMarketStatus(bytes32,bool,bytes[])",
  "scheduleAttestorRotation(address[],uint8,bytes[])", "executeAttestorRotation(address[])",
  "setAuthorizedSigner(address)", "setMarketRegistrar(address)", "setSystemVault(address)",
  "setActionVerifier(address)", "setMarketTokenFactory(address)", "upgradeTo(address)",
];

test("no V3 contract has an owner, emergency, pause, rotation or upgrade function", () => {
  for (const artifact of Object.values(artifacts)) {
    const iface = new Interface(artifact.abi);
    const signatures = iface.fragments.filter((fragment) => fragment.type === "function").map((fragment) => fragment.format("sighash"));
    // A Ledger's owner() is the user who holds it, not an admin.
    const allowed = artifact.contract === "ArithmosUserVaultV3" ? ["owner()"] : [];
    for (const forbidden of FORBIDDEN.filter((entry) => !allowed.includes(entry))) {
      assert.ok(!signatures.includes(forbidden), `${artifact.contract} must not have ${forbidden}`);
    }
    for (const fragment of iface.fragments.filter((entry) => entry.type === "function")) {
      if (allowed.length && fragment.name === "owner") continue;
      assert.doesNotMatch(fragment.name, /emergency|pause|rotat|upgrade|renounce|transferOwnership|^owner$/i, `${artifact.contract}.${fragment.name}`);
    }
  }
});

test("every V3 contract carries the project description and links on-chain, at the top of Read Contract", () => {
  for (const artifact of Object.values(artifacts)) {
    const names = new Interface(artifact.abi).fragments.filter((fragment) => fragment.type === "function").map((fragment) => fragment.name).sort();
    // Explorers list functions in ABI order, which is alphabetical, so the
    // ARITHMOS_ block comes first (with ARITHMOS_CHAIN_ID where it exists).
    const top = names.slice(0, names.filter((name) => name.startsWith("ARITHMOS_")).length);
    assert.ok(top.every((name) => name.startsWith("ARITHMOS_")), artifact.contract);
    assert.equal(top[0], "ARITHMOS_ABOUT", artifact.contract);
    for (const link of ["ARITHMOS_GITHUB", "ARITHMOS_MARKETS", "ARITHMOS_NETWORK", "ARITHMOS_WEBSITE", "ARITHMOS_X"]) {
      assert.ok(top.includes(link), `${artifact.contract} ${link}`);
    }
  }
});

test("the source vault deploys to the same CREATE2 address on every chain, with the chain read from the block", async () => {
  const vaultArtifact = artifacts.ArithmosSourceMarketVaultV3;
  const deployerArtifact = helper("Create2Deployer");
  const args = coder.encode(["uint256", "address[]", "uint8", "address", "address"], [
    ARITHMOS, attestors, 2, new Wallet(keys.foundation).address, new Wallet(keys.relayer).address,
  ]);
  const initCode = `${vaultArtifact.bytecode}${args.slice(2)}`;
  const salt = zeroPadValue("0x8888", 32);
  const addresses = [];
  for (const chainId of [ROBINHOOD, BNB, 1]) {
    const { signers } = await chain(chainId);
    const create2 = await deploy(signers.deployer, deployerArtifact);
    const expected = getCreate2Address(await create2.getAddress(), salt, keccak256(initCode));
    await (await create2.deploy(salt, initCode)).wait();
    const vault = new Contract(expected, vaultArtifact.abi, signers.deployer);
    assert.equal(await vault.SOURCE_CHAIN_ID(), BigInt(chainId));
    assert.equal(await vault.DESTINATION_CHAIN_ID(), BigInt(ARITHMOS));
    assert.match(await vault.ARITHMOS_ABOUT(), /^Arithmos Markets Source Vault V3\. No dev keys/);
    assert.match(await vault.ARITHMOS_ABOUT(), /ML-DSA-87/);
    assert.deepEqual([...(await vault.getAttestors())], attestors);
    addresses.push(expected);
  }
  assert.equal(new Set(addresses).size, 1, "one address on every chain");
});

test("the source vault refuses to deploy on the destination chain or with a bad attestor set", async () => {
  const { signers } = await chain(ARITHMOS);
  const artifact = artifacts.ArithmosSourceMarketVaultV3;
  const foundation = signers.foundation.address;
  const relayer = signers.relayer.address;
  await expectRevert(deploy(signers.deployer, artifact, ARITHMOS, attestors, 2, foundation, relayer));
  const { signers: source } = await chain(ROBINHOOD);
  await expectRevert(deploy(source.deployer, artifact, ARITHMOS, attestors.slice(0, 2), 2, foundation, relayer));
  await expectRevert(deploy(source.deployer, artifact, ARITHMOS, [...attestors].reverse(), 2, foundation, relayer));
  await expectRevert(deploy(source.deployer, artifact, ARITHMOS, attestors, 1, foundation, relayer));
});

async function sourceSetup() {
  const env = await chain(ROBINHOOD);
  const { signers } = env;
  const vault = await deploy(signers.deployer, artifacts.ArithmosSourceMarketVaultV3,
    ARITHMOS, attestors, 2, signers.foundation.address, signers.relayer.address);
  const token = await deploy(signers.deployer, helper("TestToken"));
  const domain = { name: "Arithmos Source Market Vault", version: "3", chainId: ROBINHOOD, verifyingContract: await vault.getAddress() };
  return { ...env, vault, token, domain };
}

const REGISTER_TYPES = {
  RegisterMarket: [
    { name: "token", type: "address" }, { name: "creator", type: "address" }, { name: "nameHash", type: "bytes32" },
    { name: "symbolHash", type: "bytes32" }, { name: "ponsVersion", type: "uint8" }, { name: "listingHash", type: "bytes32" },
    { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" },
  ],
};
const QUOTE_TYPES = { RelayQuote: [{ name: "fee", type: "uint256" }, { name: "deadline", type: "uint256" }] };
const RELEASE_TYPES = {
  ReturnRelease: [
    { name: "requestId", type: "bytes32" }, { name: "marketId", type: "bytes32" }, { name: "token", type: "address" },
    { name: "owner", type: "address" }, { name: "recipient", type: "address" }, { name: "grossAmount", type: "uint256" },
    { name: "feeAmount", type: "uint256" }, { name: "returnKind", type: "uint8" }, { name: "arithmosTxHash", type: "bytes32" },
    { name: "logIndex", type: "uint256" }, { name: "arithmosBlockHash", type: "bytes32" }, { name: "deadline", type: "uint256" },
    { name: "nonce", type: "uint256" },
  ],
};

async function registerToken({ vault, token, domain, signers, provider }) {
  const deadline = (await now(provider)) + 600;
  const listingHash = keccak256(toUtf8Bytes("listing"));
  const value = {
    token: await token.getAddress(), creator: signers.alice.address, nameHash: keccak256(toUtf8Bytes("Test Dollar")),
    symbolHash: keccak256(toUtf8Bytes("TUSD")), ponsVersion: 1, listingHash, nonce: await vault.attestationNonce(), deadline,
  };
  const signatures = await quorum(domain, REGISTER_TYPES, value);
  await (await vault.connect(signers.alice).registerMarket(value.token, 1, listingHash, deadline, signatures)).wait();
  return vault.marketIdForSource(value.token);
}

async function relayQuote({ domain, signers, provider }, fee) {
  const deadline = (await now(provider)) + 600;
  return { fee, deadline, signature: await signers.relayer.signTypedData(domain, QUOTE_TYPES, { fee, deadline }) };
}

test("source vault: register, shield and an attested Unshield release", async () => {
  const env = await sourceSetup();
  const { vault, token, signers, domain, provider } = env;
  const marketId = await registerToken(env);
  assert.equal((await vault.markets(marketId)).creator, signers.alice.address);

  // The same token can never be registered twice.
  await expectRevert(registerToken({ ...env, vault }), "DuplicateMarket");

  await (await token.mint(signers.alice.address, 1_000_000n)).wait();
  await (await token.connect(signers.alice).approve(await vault.getAddress(), 1_000_000n)).wait();
  const quote = await relayQuote(env, 1000n);
  const relayerBefore = await provider.getBalance(signers.relayer.address);
  await (await vault.connect(signers.alice).deposit(await token.getAddress(), signers.alice.address, 1_000_000n, 1,
    quote.fee, quote.deadline, quote.signature, { value: quote.fee })).wait();
  assert.equal(await token.balanceOf(await vault.getAddress()), 1_000_000n);
  assert.equal(await provider.getBalance(signers.relayer.address), relayerBefore + 1000n);

  const deadline = (await now(provider)) + 600;
  const value = {
    requestId: keccak256(toUtf8Bytes("unshield-1")), marketId, token: await token.getAddress(), owner: signers.alice.address,
    recipient: signers.bob.address, grossAmount: 500_000n, feeAmount: 5_000n, returnKind: 1,
    arithmosTxHash: keccak256(toUtf8Bytes("tx")), logIndex: 0n, arithmosBlockHash: keccak256(toUtf8Bytes("block")),
    deadline, nonce: await vault.attestationNonce(),
  };
  const args = [value.requestId, marketId, value.owner, value.recipient, value.grossAmount, value.feeAmount, 1,
    value.arithmosTxHash, 0, value.arithmosBlockHash, deadline];

  const single = await quorum(domain, RELEASE_TYPES, value, 1);
  await expectRevert(vault.connect(signers.stranger).releaseReturn(...args, single), "InvalidAttestation");
  const forged = [await new Wallet(keys.stranger).signTypedData(domain, RELEASE_TYPES, value), ...single];
  await expectRevert(vault.connect(signers.stranger).releaseReturn(...args, forged), "InvalidAttestation");

  const signatures = await quorum(domain, RELEASE_TYPES, value);
  await (await vault.connect(signers.stranger).releaseReturn(...args, signatures)).wait();
  assert.equal(await token.balanceOf(signers.bob.address), 495_000n);
  await expectRevert(vault.connect(signers.stranger).releaseReturn(...args, signatures), "DuplicateProof");
});

test("source vault: the native coin market binds its name and symbol through the quorum", async () => {
  const env = await sourceSetup();
  const { vault, signers, domain, provider } = env;
  const deadline = (await now(provider)) + 600;
  const listingHash = keccak256(toUtf8Bytes("native"));
  const value = {
    token: NATIVE, creator: signers.alice.address, nameHash: keccak256(toUtf8Bytes("Ether")),
    symbolHash: keccak256(toUtf8Bytes("ETH")), ponsVersion: 1, listingHash, nonce: 0n, deadline,
  };
  const signatures = await quorum(domain, REGISTER_TYPES, value);
  await expectRevert(vault.connect(signers.alice).registerNativeMarket(
    keccak256(toUtf8Bytes("Fake")), value.symbolHash, 1, listingHash, deadline, signatures), "InvalidAttestation");
  await expectRevert(vault.connect(signers.alice).registerMarket(NATIVE, 1, listingHash, deadline, signatures), "InvalidConfiguration");
  await (await vault.connect(signers.alice).registerNativeMarket(value.nameHash, value.symbolHash, 1, listingHash, deadline, signatures)).wait();
  const marketId = await vault.marketIdByToken(NATIVE);
  assert.equal((await vault.markets(marketId)).decimals, 18n);

  const quote = await relayQuote(env, 7n);
  await (await vault.connect(signers.alice).deposit(NATIVE, signers.alice.address, parseEther("1"), 1,
    quote.fee, quote.deadline, quote.signature, { value: parseEther("1") + 7n })).wait();
  assert.equal(await provider.getBalance(await vault.getAddress()), parseEther("1"));
  await expectRevert(signers.alice.sendTransaction({ to: await vault.getAddress(), value: 1n }));
});

const CREATE_VAULT_TYPES = {
  CreateVault: [
    { name: "owner", type: "address" }, { name: "relayer", type: "address" },
    { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" },
  ],
};
const REGISTER_KEY_TYPES = {
  RegisterMLDSAKey: [
    { name: "account", type: "address" }, { name: "publicKeyHash", type: "bytes32" },
    { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" },
  ],
};
const ACTION_TYPES = {
  ActionAuthorization: [
    { name: "account", type: "address" }, { name: "actionHash", type: "bytes32" }, { name: "publicKeyHash", type: "bytes32" },
    { name: "proofHash", type: "bytes32" }, { name: "validUntil", type: "uint64" },
  ],
};
const DEPOSIT_FIELDS = [
  { name: "depositId", type: "bytes32" }, { name: "marketId", type: "bytes32" }, { name: "sourceToken", type: "address" },
  { name: "depositor", type: "address" }, { name: "destinationVault", type: "address" }, { name: "amount", type: "uint256" },
  { name: "purpose", type: "uint8" }, { name: "sourceChainId", type: "uint256" }, { name: "destinationChainId", type: "uint256" },
  { name: "sourceVault", type: "address" }, { name: "sourceTxHash", type: "bytes32" }, { name: "logIndex", type: "uint256" },
  { name: "sourceBlockHash", type: "bytes32" }, { name: "deadline", type: "uint256" }, { name: "nonce", type: "uint256" },
];
const FINALIZE_TYPES = {
  FinalizeReturn: [
    { name: "requestId", type: "bytes32" }, { name: "marketId", type: "bytes32" }, { name: "token", type: "address" },
    { name: "owner", type: "address" }, { name: "sourceRecipient", type: "address" }, { name: "grossAmount", type: "uint256" },
    { name: "feeAmount", type: "uint256" }, { name: "netAmount", type: "uint256" }, { name: "returnKind", type: "uint8" },
    { name: "sourceChainId", type: "uint256" }, { name: "sourceVault", type: "address" }, { name: "sourceTxHash", type: "bytes32" },
    { name: "logIndex", type: "uint256" }, { name: "sourceBlockHash", type: "bytes32" }, { name: "deadline", type: "uint256" },
    { name: "nonce", type: "uint256" },
  ],
};

async function arithmosSetup() {
  const env = await chain(ARITHMOS);
  const { signers } = env;
  const d = signers.deployer;
  const verifier = await deploy(d, artifacts.ArithmosActionVerifierV3, ARITHMOS, signers.service.address);
  const userVaultFactory = await deploy(d, artifacts.ArithmosUserVaultFactoryV3, ARITHMOS);
  const tokenFactory = await deploy(d, artifacts.ArithmosMarketTokenFactoryV3, ARITHMOS, await userVaultFactory.getAddress(), signers.relayer.address);
  const reserve = await deploy(d, artifacts.ArithmosFeeBurnReserveV3, ARITHMOS, await tokenFactory.getAddress());
  const sourceVault = new Wallet(`0x${"88".repeat(32)}`).address;
  const gateway = await deploy(d, artifacts.ArithmosMarketGatewayV3, ARITHMOS, [ROBINHOOD], [sourceVault],
    await tokenFactory.getAddress(), await userVaultFactory.getAddress(), attestors, 2);
  const backing = await deploy(d, artifacts.ArithmosBackingVaultV3, ARITHMOS, await tokenFactory.getAddress(),
    await userVaultFactory.getAddress(), await gateway.getAddress(), await reserve.getAddress());
  const addresses = {
    verifier: await verifier.getAddress(), userVaultFactory: await userVaultFactory.getAddress(),
    tokenFactory: await tokenFactory.getAddress(), reserve: await reserve.getAddress(),
    gateway: await gateway.getAddress(), backing: await backing.getAddress(),
  };
  return { ...env, verifier, userVaultFactory, tokenFactory, reserve, gateway, backing, addresses, sourceVault };
}

async function initialize(env) {
  const { userVaultFactory, tokenFactory, reserve, gateway, addresses } = env;
  await (await userVaultFactory.initialize(addresses.verifier, addresses.tokenFactory, [addresses.gateway, addresses.backing, addresses.reserve])).wait();
  await (await tokenFactory.setBridgeIssuer(addresses.gateway)).wait();
  await (await reserve.setGateway(addresses.gateway)).wait();
  await (await gateway.setSystemModules(addresses.backing, addresses.reserve)).wait();
}

test("Arithmos side: one-time wiring only by the deployer, then nobody can change anything", async () => {
  const env = await arithmosSetup();
  const { signers, userVaultFactory, tokenFactory, reserve, gateway, addresses } = env;
  const s = signers.stranger;
  await expectRevert(userVaultFactory.connect(s).initialize(addresses.verifier, addresses.tokenFactory, [addresses.gateway]), "Unauthorized");
  await expectRevert(tokenFactory.connect(s).setBridgeIssuer(addresses.gateway), "Unauthorized");
  await expectRevert(reserve.connect(s).setGateway(addresses.gateway), "Unauthorized");
  await expectRevert(gateway.connect(s).setSystemModules(addresses.backing, addresses.reserve), "Unauthorized");
  await initialize(env);
  await expectRevert(userVaultFactory.initialize(addresses.verifier, addresses.tokenFactory, [addresses.verifier]), "ModuleAlreadySet");
  await expectRevert(tokenFactory.setBridgeIssuer(addresses.gateway), "IssuerAlreadySet");
  await expectRevert(reserve.setGateway(addresses.gateway), "InvalidConfiguration");
  await expectRevert(gateway.setSystemModules(addresses.backing, addresses.reserve), "InvalidConfiguration");
  assert.equal(await env.verifier.authorizedSigner(), signers.service.address);
  assert.equal(await tokenFactory.marketRegistrar(), signers.relayer.address);
});

test("Arithmos side: Shield credit, then an Unshield that needs the owner's wallet and ML-DSA permit", async () => {
  const env = await arithmosSetup();
  await initialize(env);
  const { signers, provider, verifier, userVaultFactory, tokenFactory, gateway, addresses, sourceVault } = env;
  const alice = signers.alice;
  const sourceToken = new Wallet(`0x${"99".repeat(32)}`).address;

  // Market token, created by the fixed registrar only.
  await expectRevert(tokenFactory.connect(signers.stranger).createMarket(ROBINHOOD, sourceToken, "Test Dollar", "TUSD", 6), "Unauthorized");
  await (await tokenFactory.connect(signers.relayer).createMarket(ROBINHOOD, sourceToken, "Test Dollar", "TUSD", 6)).wait();
  const marketId = await tokenFactory.marketIdForSource(ROBINHOOD, sourceToken);
  const token = new Contract(await tokenFactory.marketTokenById(marketId), artifacts.ArithmosMarketTokenV3.abi, alice);
  assert.match(await token.ARITHMOS_ABOUT(), /^Arithmos Market Token V3\. No dev keys/);

  // Alice's Ledger, relayed with her signature.
  const vaultDomain = { name: "Arithmos User Vault Factory", version: "3", chainId: ARITHMOS, verifyingContract: addresses.userVaultFactory };
  const createDeadline = (await now(provider)) + 600;
  const createSig = await alice.signTypedData(vaultDomain, CREATE_VAULT_TYPES,
    { owner: alice.address, relayer: signers.relayer.address, nonce: 0n, deadline: createDeadline });
  await (await userVaultFactory.connect(signers.relayer).createVault(alice.address, signers.relayer.address, createDeadline, createSig)).wait();
  const ledgerAddress = await userVaultFactory.vaultOf(alice.address);
  const ledger = new Contract(ledgerAddress, artifacts.ArithmosUserVaultV3.abi, signers.relayer);
  assert.match(await ledger.ARITHMOS_ABOUT(), /ML-DSA-87/);
  await expectRevert(alice.sendTransaction({ to: ledgerAddress, value: 1n }));

  // Shield credit, attested by 2 of 3.
  const gatewayDomain = { name: "Arithmos Market Gateway", version: "3", chainId: ARITHMOS, verifyingContract: addresses.gateway };
  const proof = {
    depositId: keccak256(toUtf8Bytes("deposit-1")), marketId, sourceToken, depositor: alice.address,
    destinationVault: ledgerAddress, amount: 1_000_000n, purpose: 1, sourceChainId: ROBINHOOD, destinationChainId: ARITHMOS,
    sourceVault, sourceTxHash: keccak256(toUtf8Bytes("src-tx")), logIndex: 3n,
    sourceBlockHash: keccak256(toUtf8Bytes("src-block")), deadline: (await now(provider)) + 600,
  };
  const depositSigs = await quorum(gatewayDomain, { CompleteDeposit: DEPOSIT_FIELDS }, { ...proof, nonce: await gateway.attestationNonce() });
  await (await gateway.connect(signers.stranger).completeDeposit(proof, depositSigs)).wait();
  assert.equal(await token.balanceOf(ledgerAddress), 990_000n);
  assert.equal(await token.balanceOf(addresses.reserve), 10_000n);
  await expectRevert(gateway.connect(signers.stranger).completeDeposit(proof, depositSigs), "InvalidDeposit");

  // Market tokens can never go to a plain wallet.
  await expectRevert(token.connect(alice).transfer(signers.bob.address, 1n), "RecipientNotVault");

  // Register Alice's ML-DSA key commitment.
  const verifierDomain = { name: "Arithmos Action Verifier", version: "3", chainId: ARITHMOS, verifyingContract: addresses.verifier };
  const publicKeyHash = keccak256(toUtf8Bytes("alice-mldsa-87-public-key"));
  const keyDeadline = (await now(provider)) + 200;
  const keySig = await alice.signTypedData(verifierDomain, REGISTER_KEY_TYPES,
    { account: alice.address, publicKeyHash, nonce: 0n, deadline: keyDeadline });
  await (await verifier.connect(signers.relayer).registerPublicKey(alice.address, publicKeyHash, keyDeadline, keySig)).wait();

  const gross = 500_000n;
  const recipient = signers.bob.address;
  const deadline = (await now(provider)) + 600;
  const actionHash = await ledger.unshieldActionHash(await token.getAddress(), recipient, gross, 0n, deadline);
  const proofHash = keccak256(toUtf8Bytes("verified-mldsa-proof"));
  const validUntil = (await now(provider)) + 100;
  const permit = { account: alice.address, actionHash, publicKeyHash, proofHash, validUntil };
  const encode = (walletSig, serviceSig) => coder.encode(["bytes32", "bytes32", "uint64", "bytes", "bytes"],
    [publicKeyHash, proofHash, validUntil, walletSig, serviceSig]);
  const walletSig = await alice.signTypedData(verifierDomain, ACTION_TYPES, permit);
  const serviceSig = await signers.service.signTypedData(verifierDomain, ACTION_TYPES, permit);
  const strangerSig = await signers.stranger.signTypedData(verifierDomain, ACTION_TYPES, permit);

  // The service key alone, or the wallet alone, cannot move Alice's tokens.
  await expectRevert(ledger.requestUnshield(await token.getAddress(), gross, recipient, deadline, encode(strangerSig, serviceSig)), "InvalidAuthorization");
  await expectRevert(ledger.requestUnshield(await token.getAddress(), gross, recipient, deadline, encode(walletSig, strangerSig)), "InvalidAuthorization");

  const receipt = await (await ledger.requestUnshield(await token.getAddress(), gross, recipient, deadline, encode(walletSig, serviceSig))).wait();
  const requested = receipt.logs.map((log) => { try { return gateway.interface.parseLog(log); } catch { return null; } })
    .find((entry) => entry?.name === "ReturnRequested");
  const requestId = requested.args.requestId;
  assert.equal(await token.balanceOf(ledgerAddress), 490_000n);
  assert.equal(await token.balanceOf(addresses.gateway), 495_000n);

  const finalize = {
    requestId, marketId, token: await token.getAddress(), owner: alice.address, sourceRecipient: recipient,
    grossAmount: gross, feeAmount: 5_000n, netAmount: 495_000n, returnKind: 1, sourceChainId: ROBINHOOD, sourceVault,
    sourceTxHash: keccak256(toUtf8Bytes("release-tx")), logIndex: 1n, sourceBlockHash: keccak256(toUtf8Bytes("release-block")),
    deadline: (await now(provider)) + 600, nonce: await gateway.attestationNonce(),
  };
  const finalizeSigs = await quorum(gatewayDomain, FINALIZE_TYPES, finalize);
  const supplyBefore = await token.totalSupply();
  await (await gateway.connect(signers.stranger).finalizeReturn(requestId, finalize.sourceTxHash, 1, finalize.sourceBlockHash,
    finalize.deadline, finalizeSigs)).wait();
  assert.equal(await token.balanceOf(addresses.gateway), 0n);
  assert.equal(await token.totalSupply(), supplyBefore - 495_000n);
});

test("Arithmos side: a new source chain is added only with an attestor quorum, and never replaced", async () => {
  const env = await arithmosSetup();
  const { gateway, addresses, signers } = env;
  const domain = { name: "Arithmos Market Gateway", version: "3", chainId: ARITHMOS, verifyingContract: addresses.gateway };
  const types = { AddSourceChain: [{ name: "sourceChainId", type: "uint256" }, { name: "sourceVault", type: "address" }, { name: "nonce", type: "uint256" }] };
  const vault = new Wallet(`0x${"8a".repeat(32)}`).address;
  const value = { sourceChainId: BNB, sourceVault: vault, nonce: await gateway.attestationNonce() };
  await expectRevert(gateway.connect(signers.stranger).addSourceChain(BNB, vault, await quorum(domain, types, value, 1)), "InvalidAttestation");
  await (await gateway.connect(signers.stranger).addSourceChain(BNB, vault, await quorum(domain, types, value))).wait();
  assert.equal(await gateway.sourceVaultByChain(BNB), vault);
  const again = { sourceChainId: BNB, sourceVault: signers.stranger.address, nonce: await gateway.attestationNonce() };
  await expectRevert(gateway.connect(signers.stranger).addSourceChain(BNB, again.sourceVault, await quorum(domain, types, again)), "InvalidConfiguration");
});

test("deployed bytecode stays under the 24,576-byte limit", () => {
  for (const artifact of Object.values(artifacts)) {
    assert.ok(artifact.deployedSize <= 24_576, `${artifact.contract} is ${artifact.deployedSize} bytes`);
  }
});

