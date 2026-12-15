// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

/// @notice Locks registered Robinhood-chain ARITHM assets and releases them
/// only after bridge attestors prove a matching native-ARITHM return lock.
/// @dev Source-chain deposits are finalized and attested off-chain; the vault
/// does not claim to verify Arithmos consensus itself.
contract RobinhoodBridgeVault {
    uint256 public constant BRIDGE_CAP = 650_000_000 ether;
    uint256 public constant TEST_CAP = 10_000 ether;
    uint256 public constant SIGNER_ROTATION_DELAY = 2 days;
    uint256 public constant DEPOSIT_REFUND_DELAY = 7 days;
    uint256 public constant MAX_RELEASE_WINDOW = 1 days;
    bytes32 public constant ARITHM_ASSET_ID = keccak256("ARITHM");

    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant NAME_HASH = keccak256("Robinhood ARITHM Bridge Vault");
    bytes32 private constant VERSION_HASH = keccak256("1");
    bytes32 private constant REGISTER_ASSET_TYPEHASH = keccak256(
        "RegisterAsset(bytes32 entryId,bytes32 assetId,uint256 sourceChainId,address vault,address token,uint8 sourceDecimals,uint256 cap,bool isTestAsset,uint256 nonce)"
    );
    bytes32 private constant RETURN_RELEASE_TYPEHASH = keccak256(
        "ReturnRelease(bytes32 entryId,bytes32 returnId,address recipient,uint256 amount,bytes32 arithmosTxHash,uint256 logIndex,bytes32 arithmosBlockHash,uint256 deadline)"
    );
    bytes32 private constant REFUND_DEPOSIT_TYPEHASH = keccak256(
        "RefundDeposit(bytes32 depositId,bytes32 entryId,address depositor,address destinationRecipient,uint256 amount,bytes32 sourceTxHash,uint256 logIndex,bytes32 sourceBlockHash,uint256 deadline)"
    );
    bytes32 private constant PAUSE_TYPEHASH = keccak256("Pause(bool paused,uint256 nonce)");
    bytes32 private constant ROTATE_SIGNERS_TYPEHASH =
        keccak256("RotateSigners(bytes32 signersHash,uint8 threshold,uint256 nonce,uint256 executeAfter)");
    uint256 private constant SECP256K1N_HALF =
        0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;

    struct AssetEntry {
        address token;
        uint256 cap;
        uint256 lockedBalance;
        uint8 decimals;
        bool isTestAsset;
        bool active;
    }

    struct PendingSignerSet {
        bytes32 signersHash;
        uint8 threshold;
        uint64 executeAfter;
    }

    struct DepositRecord {
        bytes32 entryId;
        address depositor;
        address destinationRecipient;
        uint256 amount;
        uint64 createdAt;
        bool refunded;
    }

    bytes32 public expectedAttestorConfigHash;
    bool public initialized;
    mapping(bytes32 entryId => AssetEntry) public assets;
    mapping(bytes32 returnId => bool) public processedReturns;
    mapping(bytes32 depositId => DepositRecord) public deposits;
    mapping(address signer => bool) public isAttestor;
    mapping(address account => uint256 nonce) public depositNonces;
    address[] private attestors;
    uint8 public threshold;
    uint256 public registeredCap;
    uint256 public totalLockedBalance;
    uint256 public attestationNonce;
    bytes32 public testEntryId;
    bool public testEntryRegistered;
    bool public paused;
    PendingSignerSet public pendingSignerSet;
    uint256 private entered;

    event AssetRegistered(
        bytes32 indexed entryId,
        bytes32 indexed assetId,
        address indexed token,
        uint256 cap,
        bool isTestAsset
    );
    event Deposited(
        bytes32 indexed entryId,
        bytes32 indexed assetId,
        bytes32 indexed depositId,
        address sender,
        address destinationRecipient,
        uint256 amount,
        uint256 sourceChainId
    );
    event DepositRefunded(bytes32 indexed entryId, bytes32 indexed depositId, address indexed depositor, uint256 amount);
    event ReturnReleased(
        bytes32 indexed entryId,
        bytes32 indexed returnId,
        address indexed recipient,
        uint256 amount
    );
    event AssetStatusChanged(bytes32 indexed entryId, bool active);
    event PauseChanged(bool paused);
    event SignerRotationScheduled(bytes32 indexed signersHash, uint8 threshold, uint64 executeAfter);
    event SignersRotated(address[] signers, uint8 threshold);

    error InvalidConfiguration();
    error InvalidAttestation();
    error AssetUnavailable();
    error CapExceeded();
    error DuplicateProof();
    error TokenTransferFailed();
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

    function initialize(address[] calldata initialAttestors, uint8 initialThreshold) external {
        if (
            initialized
                || keccak256(abi.encode(initialAttestors, initialThreshold)) != expectedAttestorConfigHash
        ) revert InvalidConfiguration();
        _setAttestors(initialAttestors, initialThreshold);
        initialized = true;
    }

    function attestorCount() external view returns (uint256) {
        return attestors.length;
    }

    function getAttestors() external view returns (address[] memory) {
        return attestors;
    }

    function assetEntryId(address token) public view returns (bytes32) {
        return keccak256(abi.encode(block.chainid, address(this), token));
    }

    function registerAsset(
        bytes32 entryId,
        address token,
        uint256 cap,
        bool isTestAsset,
        bytes[] calldata signatures
    ) external {
        if (paused) revert AssetUnavailable();
        uint8 tokenDecimals = _readDecimals(token);
        if (
            token == address(0) || entryId != assetEntryId(token) || tokenDecimals != 18
                || cap == 0 || assets[entryId].token != address(0)
        ) revert InvalidConfiguration();
        if (registeredCap + cap > BRIDGE_CAP) revert CapExceeded();
        if (isTestAsset && (testEntryRegistered || cap > TEST_CAP)) revert CapExceeded();

        bytes32 structHash = keccak256(
            abi.encode(
                REGISTER_ASSET_TYPEHASH,
                entryId,
                ARITHM_ASSET_ID,
                block.chainid,
                address(this),
                token,
                tokenDecimals,
                cap,
                isTestAsset,
                attestationNonce
            )
        );
        _verify(_hashTypedData(structHash), signatures);
        attestationNonce++;

        assets[entryId] = AssetEntry({
            token: token,
            cap: cap,
            lockedBalance: 0,
            decimals: tokenDecimals,
            isTestAsset: isTestAsset,
            active: true
        });
        registeredCap += cap;
        if (isTestAsset) {
            testEntryRegistered = true;
            testEntryId = entryId;
        }
        emit AssetRegistered(entryId, ARITHM_ASSET_ID, token, cap, isTestAsset);
    }

    /// @notice Locks an exact amount of an approved 18-decimal token.
    function deposit(bytes32 entryId, uint256 amount, address destinationRecipient) external nonReentrant {
        if (paused) revert AssetUnavailable();
        AssetEntry storage asset = assets[entryId];
        if (!asset.active || amount == 0 || destinationRecipient == address(0)) {
            revert AssetUnavailable();
        }
        if (
            asset.lockedBalance + amount > asset.cap
                || totalLockedBalance + amount > BRIDGE_CAP
        ) revert CapExceeded();

        uint256 beforeBalance = _balanceOf(asset.token);
        _safeTransferFrom(asset.token, msg.sender, address(this), amount);
        if (_balanceOf(asset.token) - beforeBalance != amount) revert TokenTransferFailed();

        uint256 nonce = depositNonces[msg.sender]++;
        bytes32 depositId = keccak256(
            abi.encode(
                block.chainid,
                address(this),
                entryId,
                msg.sender,
                destinationRecipient,
                amount,
                nonce
            )
        );
        deposits[depositId] = DepositRecord({
            entryId: entryId,
            depositor: msg.sender,
            destinationRecipient: destinationRecipient,
            amount: amount,
            createdAt: uint64(block.timestamp),
            refunded: false
        });
        asset.lockedBalance += amount;
        totalLockedBalance += amount;
        emit Deposited(entryId, ARITHM_ASSET_ID, depositId, msg.sender, destinationRecipient, amount, block.chainid);
    }

    /// @notice Refunds a source deposit after seven days only when the attestor
    /// quorum confirms no native release finalized and all release signatures expired.
    function refundDeposit(
        bytes32 depositId,
        bytes32 sourceTxHash,
        uint256 logIndex,
        bytes32 sourceBlockHash,
        uint256 deadline,
        bytes[] calldata signatures
    ) external nonReentrant {
        DepositRecord storage depositRecord = deposits[depositId];
        if (
            depositRecord.entryId == bytes32(0) || depositRecord.refunded
                || block.timestamp < uint256(depositRecord.createdAt) + DEPOSIT_REFUND_DELAY
                || sourceTxHash == bytes32(0) || sourceBlockHash == bytes32(0)
                || deadline < block.timestamp || deadline > block.timestamp + MAX_RELEASE_WINDOW
        ) revert AssetUnavailable();

        bytes32 structHash = keccak256(
            abi.encode(
                REFUND_DEPOSIT_TYPEHASH,
                depositId,
                depositRecord.entryId,
                depositRecord.depositor,
                depositRecord.destinationRecipient,
                depositRecord.amount,
                sourceTxHash,
                logIndex,
                sourceBlockHash,
                deadline
            )
        );
        _verify(_hashTypedData(structHash), signatures);

        depositRecord.refunded = true;
        AssetEntry storage asset = assets[depositRecord.entryId];
        asset.lockedBalance -= depositRecord.amount;
        totalLockedBalance -= depositRecord.amount;
        _safeTransfer(asset.token, depositRecord.depositor, depositRecord.amount);
        emit DepositRefunded(
            depositRecord.entryId,
            depositId,
            depositRecord.depositor,
            depositRecord.amount
        );
    }

    /// @notice Releases source-chain tokens after attestors verify an Arithmos
    /// ReturnLocked event and its finality.
    function releaseReturn(
        bytes32 entryId,
        bytes32 returnId,
        address recipient,
        uint256 amount,
        bytes32 arithmosTxHash,
        uint256 logIndex,
        bytes32 arithmosBlockHash,
        uint256 deadline,
        bytes[] calldata signatures
    ) external nonReentrant {
        if (paused) revert AssetUnavailable();
        AssetEntry storage asset = assets[entryId];
        if (
            !asset.active || returnId == bytes32(0) || recipient == address(0) || amount == 0
                || arithmosTxHash == bytes32(0) || arithmosBlockHash == bytes32(0)
                || deadline < block.timestamp || deadline > block.timestamp + MAX_RELEASE_WINDOW
        ) revert AssetUnavailable();
        if (processedReturns[returnId]) revert DuplicateProof();
        if (amount > asset.lockedBalance || amount > totalLockedBalance) revert CapExceeded();

        bytes32 structHash = keccak256(
            abi.encode(
                RETURN_RELEASE_TYPEHASH,
                entryId,
                returnId,
                recipient,
                amount,
                arithmosTxHash,
                logIndex,
                arithmosBlockHash,
                deadline
            )
        );
        _verify(_hashTypedData(structHash), signatures);
        processedReturns[returnId] = true;
        asset.lockedBalance -= amount;
        totalLockedBalance -= amount;
        _safeTransfer(asset.token, recipient, amount);
        emit ReturnReleased(entryId, returnId, recipient, amount);
    }

    function setAssetStatus(bytes32 entryId, bool active, bytes[] calldata signatures) external {
        if (assets[entryId].token == address(0)) revert AssetUnavailable();
        bytes32 typeHash = keccak256("AssetStatus(bytes32 entryId,bool active,uint256 nonce)");
        bytes32 structHash = keccak256(abi.encode(typeHash, entryId, active, attestationNonce));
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

    function _readDecimals(address token) private view returns (uint8 tokenDecimals) {
        if (token == address(0)) revert InvalidConfiguration();
        (bool success, bytes memory result) = token.staticcall(abi.encodeWithSignature("decimals()"));
        if (!success || result.length < 32) revert InvalidConfiguration();
        uint256 decoded = abi.decode(result, (uint256));
        if (decoded > type(uint8).max) revert InvalidConfiguration();
        tokenDecimals = uint8(decoded);
    }

    function _balanceOf(address token) private view returns (uint256 balance) {
        (bool success, bytes memory result) =
            token.staticcall(abi.encodeWithSignature("balanceOf(address)", address(this)));
        if (!success || result.length < 32) revert TokenTransferFailed();
        balance = abi.decode(result, (uint256));
    }

    function _safeTransferFrom(address token, address from, address to, uint256 amount) private {
        (bool success, bytes memory result) =
            token.call(abi.encodeWithSignature("transferFrom(address,address,uint256)", from, to, amount));
        if (!success || (result.length != 0 && !abi.decode(result, (bool)))) {
            revert TokenTransferFailed();
        }
    }

    function _safeTransfer(address token, address to, uint256 amount) private {
        (bool success, bytes memory result) =
            token.call(abi.encodeWithSignature("transfer(address,uint256)", to, amount));
        if (!success || (result.length != 0 && !abi.decode(result, (bool)))) {
            revert TokenTransferFailed();
        }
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
