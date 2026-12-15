// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

/// @notice Holds the pre-funded native ARITHM bridge pool and releases it only
/// after a quorum attests to a finalized source-chain deposit.
/// @dev Source-chain finality is vouched for by the configured bridge attestors;
/// this contract does not pretend to verify another chain's consensus itself.
contract ArithmosBridgeReserve {
    uint256 public constant BRIDGE_CAP = 650_000_000 ether;
    uint256 public constant TEST_CAP = 10_000 ether;
    uint256 public constant SIGNER_ROTATION_DELAY = 2 days;
    uint256 public constant RETURN_CANCEL_DELAY = 7 days;
    uint256 public constant MAX_RELEASE_WINDOW = 1 days;
    bytes32 public constant ARITHM_ASSET_ID = keccak256("ARITHM");

    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant NAME_HASH = keccak256("Arithmos Bridge Reserve");
    bytes32 private constant VERSION_HASH = keccak256("1");
    bytes32 private constant REGISTER_ASSET_TYPEHASH = keccak256(
        "RegisterAsset(bytes32 entryId,uint256 sourceChainId,address sourceVault,address sourceToken,uint8 sourceDecimals,uint256 cap,bool isTestAsset,uint256 nonce)"
    );
    bytes32 private constant RELEASE_TYPEHASH = keccak256(
        "Release(bytes32 entryId,bytes32 sourceDepositId,bytes32 sourceTxHash,uint256 logIndex,bytes32 sourceBlockHash,address sourceSender,address recipient,uint256 amount,uint256 deadline)"
    );
    bytes32 private constant CANCEL_RETURN_TYPEHASH = keccak256(
        "CancelReturn(bytes32 returnId,bytes32 entryId,address sender,address sourceRecipient,uint256 amount,bytes32 arithmosTxHash,uint256 logIndex,bytes32 arithmosBlockHash,uint256 deadline)"
    );
    bytes32 private constant PAUSE_TYPEHASH = keccak256("Pause(bool paused,uint256 nonce)");
    bytes32 private constant ROTATE_SIGNERS_TYPEHASH =
        keccak256("RotateSigners(bytes32 signersHash,uint8 threshold,uint256 nonce,uint256 executeAfter)");
    uint256 private constant SECP256K1N_HALF =
        0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;

    struct AssetEntry {
        uint256 sourceChainId;
        address sourceVault;
        address sourceToken;
        uint256 cap;
        uint256 outstanding;
        uint8 sourceDecimals;
        bool isTestAsset;
        bool active;
    }

    struct PendingSignerSet {
        bytes32 signersHash;
        uint8 threshold;
        uint64 executeAfter;
    }

    struct ReturnLock {
        bytes32 entryId;
        address sender;
        address sourceRecipient;
        uint256 amount;
        uint64 createdAt;
        bool cancelled;
    }

    bytes32 public expectedAttestorConfigHash;
    bool public initialized;
    mapping(bytes32 entryId => AssetEntry) public assets;
    mapping(bytes32 proofId => bool) public processedProofs;
    mapping(bytes32 returnId => ReturnLock) public returnLocks;
    mapping(address signer => bool) public isAttestor;
    mapping(address account => uint256 nonce) public returnNonces;

    address[] private attestors;
    uint8 public threshold;
    uint256 public registeredCap;
    uint256 public totalOutstanding;
    uint256 public attestationNonce;
    bytes32 public testEntryId;
    bool public testEntryRegistered;
    bool public paused;
    PendingSignerSet public pendingSignerSet;

    uint256 private entered;

    event AssetRegistered(
        bytes32 indexed entryId,
        bytes32 indexed assetId,
        uint256 indexed sourceChainId,
        address sourceVault,
        address sourceToken,
        uint256 cap,
        bool isTestAsset
    );
    event AssetStatusChanged(bytes32 indexed entryId, bool active);
    event Released(
        bytes32 indexed entryId,
        bytes32 indexed proofId,
        address indexed recipient,
        uint256 amount,
        bytes32 sourceTxHash,
        uint256 logIndex
    );
    event ReturnLocked(
        bytes32 indexed entryId,
        bytes32 indexed returnId,
        address indexed sender,
        address sourceRecipient,
        uint256 amount
    );
    event ReturnCancelled(bytes32 indexed entryId, bytes32 indexed returnId, address indexed sender, uint256 amount);
    event PauseChanged(bool paused);
    event SignerRotationScheduled(bytes32 indexed signersHash, uint8 threshold, uint64 executeAfter);
    event SignersRotated(address[] signers, uint8 threshold);

    error InvalidConfiguration();
    error InvalidAttestation();
    error AssetUnavailable();
    error CapExceeded();
    error DuplicateProof();
    error TransferFailed();
    error ReentrantCall();
    error RotationNotReady();

    constructor(bytes32 initialAttestorConfigHash) {
        if (initialAttestorConfigHash == bytes32(0)) revert InvalidConfiguration();
        expectedAttestorConfigHash = initialAttestorConfigHash;
    }

    receive() external payable {
        revert InvalidConfiguration();
    }

    modifier nonReentrant() {
        if (entered != 0) revert ReentrantCall();
        entered = 1;
        _;
        entered = 0;
    }

    function attestorCount() external view returns (uint256) {
        return attestors.length;
    }

    /// @notice One-time setup. The expected hash is compiled into the genesis
    /// state; a public call is safe because only that exact signer set matches.
    function initialize(address[] calldata initialAttestors, uint8 initialThreshold) external {
        if (
            initialized
                || keccak256(abi.encode(initialAttestors, initialThreshold)) != expectedAttestorConfigHash
        ) revert InvalidConfiguration();
        _setAttestors(initialAttestors, initialThreshold);
        initialized = true;
    }

    function getAttestors() external view returns (address[] memory) {
        return attestors;
    }

    function assetEntryId(uint256 sourceChainId, address sourceVault, address sourceToken)
        public
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(sourceChainId, sourceVault, sourceToken));
    }

    /// @notice Registers one source-token entry under the shared ARITHM asset ID.
    /// @dev Attestors must independently verify token code, decimals, vault,
    /// chain ID, ownership, and finality before signing this configuration.
    function registerAsset(
        bytes32 entryId,
        uint256 sourceChainId,
        address sourceVault,
        address sourceToken,
        uint8 sourceDecimals,
        uint256 cap,
        bool isTestAsset,
        bytes[] calldata signatures
    ) external {
        if (paused) revert AssetUnavailable();
        if (
            entryId != assetEntryId(sourceChainId, sourceVault, sourceToken) || sourceChainId == 0
                || sourceVault == address(0) || sourceToken == address(0) || sourceDecimals != 18
                || cap == 0 || assets[entryId].sourceToken != address(0)
        ) revert InvalidConfiguration();
        if (registeredCap + cap > BRIDGE_CAP) revert CapExceeded();
        if (isTestAsset && (testEntryRegistered || cap > TEST_CAP)) revert CapExceeded();

        bytes32 structHash = keccak256(
            abi.encode(
                REGISTER_ASSET_TYPEHASH,
                entryId,
                sourceChainId,
                sourceVault,
                sourceToken,
                sourceDecimals,
                cap,
                isTestAsset,
                attestationNonce
            )
        );
        _verify(_hashTypedData(structHash), signatures);
        attestationNonce++;

        assets[entryId] = AssetEntry({
            sourceChainId: sourceChainId,
            sourceVault: sourceVault,
            sourceToken: sourceToken,
            cap: cap,
            outstanding: 0,
            sourceDecimals: sourceDecimals,
            isTestAsset: isTestAsset,
            active: true
        });
        registeredCap += cap;
        if (isTestAsset) {
            testEntryRegistered = true;
            testEntryId = entryId;
        }
        emit AssetRegistered(entryId, ARITHM_ASSET_ID, sourceChainId, sourceVault, sourceToken, cap, isTestAsset);
    }

    /// @notice Releases existing native reserve after a quorum attests to a
    /// finalized source-vault deposit. This function does not mint native ARITHM.
    function release(
        bytes32 entryId,
        bytes32 sourceDepositId,
        bytes32 sourceTxHash,
        uint256 logIndex,
        bytes32 sourceBlockHash,
        address sourceSender,
        address recipient,
        uint256 amount,
        uint256 deadline,
        bytes[] calldata signatures
    ) external nonReentrant {
        if (paused) revert AssetUnavailable();
        AssetEntry storage asset = assets[entryId];
        if (
            !asset.active || asset.sourceToken == address(0) || sourceDepositId == bytes32(0)
                || sourceTxHash == bytes32(0)
                || sourceBlockHash == bytes32(0) || sourceSender == address(0) || recipient == address(0)
                || amount == 0 || deadline < block.timestamp
                || deadline > block.timestamp + MAX_RELEASE_WINDOW
        ) revert AssetUnavailable();

        bytes32 proofId = keccak256(
            abi.encode(asset.sourceChainId, asset.sourceVault, asset.sourceToken, sourceTxHash, logIndex)
        );
        if (processedProofs[proofId]) revert DuplicateProof();

        bytes32 structHash = keccak256(
            abi.encode(
                RELEASE_TYPEHASH,
                entryId,
                sourceDepositId,
                sourceTxHash,
                logIndex,
                sourceBlockHash,
                sourceSender,
                recipient,
                amount,
                deadline
            )
        );
        _verify(_hashTypedData(structHash), signatures);

        if (asset.outstanding + amount > asset.cap || totalOutstanding + amount > BRIDGE_CAP) {
            revert CapExceeded();
        }
        if (address(this).balance < amount) revert CapExceeded();

        processedProofs[proofId] = true;
        asset.outstanding += amount;
        totalOutstanding += amount;

        (bool success,) = payable(recipient).call{value: amount}("");
        if (!success) revert TransferFailed();
        emit Released(entryId, proofId, recipient, amount, sourceTxHash, logIndex);
    }

    /// @notice Locks native ARITHM for a return bridge. Robinhood vault
    /// attestors can release only the registered source-token balance.
    function lockForReturn(bytes32 entryId, address sourceRecipient)
        external
        payable
        nonReentrant
        returns (bytes32 returnId)
    {
        AssetEntry storage asset = assets[entryId];
        if (!asset.active || sourceRecipient == address(0) || msg.value == 0) {
            revert AssetUnavailable();
        }
        if (msg.value > asset.outstanding || msg.value > totalOutstanding) revert CapExceeded();

        asset.outstanding -= msg.value;
        totalOutstanding -= msg.value;
        uint256 nonce = returnNonces[msg.sender]++;
        returnId = keccak256(
            abi.encode(block.chainid, address(this), entryId, msg.sender, sourceRecipient, msg.value, nonce)
        );
        returnLocks[returnId] = ReturnLock({
            entryId: entryId,
            sender: msg.sender,
            sourceRecipient: sourceRecipient,
            amount: msg.value,
            createdAt: uint64(block.timestamp),
            cancelled: false
        });
        emit ReturnLocked(entryId, returnId, msg.sender, sourceRecipient, msg.value);
    }

    /// @notice Returns a native lock when attestors confirm no matching source
    /// token release occurred and any old release authorization has expired.
    function cancelReturnLock(
        bytes32 returnId,
        bytes32 arithmosTxHash,
        uint256 logIndex,
        bytes32 arithmosBlockHash,
        uint256 deadline,
        bytes[] calldata signatures
    ) external nonReentrant {
        ReturnLock storage returnLock = returnLocks[returnId];
        if (
            returnLock.entryId == bytes32(0) || returnLock.cancelled
                || block.timestamp < uint256(returnLock.createdAt) + RETURN_CANCEL_DELAY
                || arithmosTxHash == bytes32(0) || arithmosBlockHash == bytes32(0)
                || deadline < block.timestamp || deadline > block.timestamp + MAX_RELEASE_WINDOW
        ) revert AssetUnavailable();

        bytes32 structHash = keccak256(
            abi.encode(
                CANCEL_RETURN_TYPEHASH,
                returnId,
                returnLock.entryId,
                returnLock.sender,
                returnLock.sourceRecipient,
                returnLock.amount,
                arithmosTxHash,
                logIndex,
                arithmosBlockHash,
                deadline
            )
        );
        _verify(_hashTypedData(structHash), signatures);

        returnLock.cancelled = true;
        AssetEntry storage asset = assets[returnLock.entryId];
        asset.outstanding += returnLock.amount;
        totalOutstanding += returnLock.amount;
        (bool success,) = payable(returnLock.sender).call{value: returnLock.amount}("");
        if (!success) revert TransferFailed();
        emit ReturnCancelled(returnLock.entryId, returnId, returnLock.sender, returnLock.amount);
    }

    function setAssetStatus(bytes32 entryId, bool active, bytes[] calldata signatures) external {
        if (assets[entryId].sourceToken == address(0)) revert AssetUnavailable();
        bytes32 structHash = keccak256(abi.encode(keccak256("AssetStatus(bytes32 entryId,bool active,uint256 nonce)"), entryId, active, attestationNonce));
        _verify(_hashTypedData(structHash), signatures);
        attestationNonce++;
        assets[entryId].active = active;
        emit AssetStatusChanged(entryId, active);
    }

    function setPaused(bool nextPaused, bytes[] calldata signatures) external {
        bytes32 structHash = keccak256(abi.encode(PAUSE_TYPEHASH, nextPaused, attestationNonce));
        _verify(_hashTypedData(structHash), signatures);
        attestationNonce++;
        paused = nextPaused;
        emit PauseChanged(nextPaused);
    }

    function scheduleAttestorRotation(
        address[] calldata nextAttestors,
        uint8 nextThreshold,
        bytes[] calldata signatures
    ) external {
        bytes32 signersHash = keccak256(abi.encode(nextAttestors));
        uint64 executeAfter = uint64(block.timestamp + SIGNER_ROTATION_DELAY);
        bytes32 structHash =
            keccak256(abi.encode(ROTATE_SIGNERS_TYPEHASH, signersHash, nextThreshold, attestationNonce, executeAfter));
        _verify(_hashTypedData(structHash), signatures);
        _validateAttestors(nextAttestors, nextThreshold);
        attestationNonce++;
        pendingSignerSet = PendingSignerSet(signersHash, nextThreshold, executeAfter);
        emit SignerRotationScheduled(signersHash, nextThreshold, executeAfter);
    }

    function executeAttestorRotation(address[] calldata nextAttestors) external {
        PendingSignerSet memory pending = pendingSignerSet;
        if (
            pending.signersHash == bytes32(0) || block.timestamp < pending.executeAfter
                || keccak256(abi.encode(nextAttestors)) != pending.signersHash
        ) revert RotationNotReady();
        _setAttestors(nextAttestors, pending.threshold);
        delete pendingSignerSet;
        emit SignersRotated(nextAttestors, pending.threshold);
    }

    function _setAttestors(address[] memory nextAttestors, uint8 nextThreshold) private {
        _validateAttestors(nextAttestors, nextThreshold);
        for (uint256 i = 0; i < attestors.length; i++) {
            isAttestor[attestors[i]] = false;
        }
        delete attestors;
        for (uint256 i = 0; i < nextAttestors.length; i++) {
            attestors.push(nextAttestors[i]);
            isAttestor[nextAttestors[i]] = true;
        }
        threshold = nextThreshold;
    }

    function _validateAttestors(address[] memory candidates, uint8 candidateThreshold) private pure {
        if (candidates.length < 3 || candidates.length > 20 || candidateThreshold < 2 || candidateThreshold > candidates.length) {
            revert InvalidConfiguration();
        }
        address previous;
        for (uint256 i = 0; i < candidates.length; i++) {
            if (candidates[i] == address(0) || candidates[i] <= previous) revert InvalidConfiguration();
            previous = candidates[i];
        }
    }

    function _verify(bytes32 digest, bytes[] calldata signatures) private view {
        if (!initialized) revert InvalidConfiguration();
        if (signatures.length < threshold || signatures.length > attestors.length) revert InvalidAttestation();
        address previous;
        uint256 valid;
        for (uint256 i = 0; i < signatures.length; i++) {
            address recovered = _recover(digest, signatures[i]);
            if (recovered <= previous || !isAttestor[recovered]) revert InvalidAttestation();
            previous = recovered;
            valid++;
        }
        if (valid < threshold) revert InvalidAttestation();
    }

    function _recover(bytes32 digest, bytes calldata signature) private pure returns (address signer) {
        if (signature.length != 65) revert InvalidAttestation();
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := calldataload(signature.offset)
            s := calldataload(add(signature.offset, 32))
            v := byte(0, calldataload(add(signature.offset, 64)))
        }
        if (uint256(s) > SECP256K1N_HALF || (v != 27 && v != 28)) revert InvalidAttestation();
        signer = ecrecover(digest, v, r, s);
        if (signer == address(0)) revert InvalidAttestation();
    }

    function _hashTypedData(bytes32 structHash) private view returns (bytes32) {
        bytes32 domainSeparator = keccak256(
            abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, address(this))
        );
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator, structHash));
    }
}
