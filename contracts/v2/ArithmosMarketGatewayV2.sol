// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

interface IMarketFactoryForGateway {
    function isMarketToken(address token) external view returns (bool);
    function marketIdForSource(uint256 sourceChainId, address sourceToken) external pure returns (bytes32);
    function marketTokenById(bytes32 marketId) external view returns (address);
    function mintToVault(bytes32 marketId, address vault, uint256 amount) external;
    function emergencyOps() external view returns (address);
}

interface IUserVaultFactoryForGateway {
    function isUserVault(address account) external view returns (bool);
    function ownerOfVault(address vault) external view returns (address);
}

interface IMarketTokenForGateway {
    function sourceChainId() external view returns (uint256);
    function burnFromVault(uint256 amount) external;
    function transfer(address recipient, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

interface IFeeReserveForGateway {
    function burnClaim(bytes32 claimId, bytes32 marketId, uint256 amount) external;
    function returnMirror(bytes32 requestId, bytes32 marketId, address recipient, uint256 amount) external;
}

interface IBackingVaultForGateway {
    function recordBackingPosition(
        bytes32 depositId,
        bytes32 marketId,
        address owner,
        address userVault,
        uint256 amount
    ) external;
    function restoreExit(bytes32 positionId, uint256 amount) external;
}

/// @notice Arithmos-side finality gateway (System B) for market deposits,
/// Unshield, Add backing, backing exits, and source fee-claim mirror burns
/// across many EVM source chains. Each source chain has exactly one source
/// vault. New chains are added only with an attestor quorum that verified the
/// vault, and an existing chain's vault can never be replaced.
/// @dev This contract does not verify source consensus. It requires an attestor
/// quorum over exact event data, chain IDs, block hashes, and transaction logs.
contract ArithmosMarketGatewayV2 {
    uint256 public constant ARITHMOS_CHAIN_ID = 7_777_002;
    uint256 public constant MINIMUM_RETURN_CANCEL_DELAY = 7 days;
    uint256 public constant MAX_PROOF_WINDOW = 1 days;
    uint256 public constant SIGNER_ROTATION_DELAY = 2 days;

    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant NAME_HASH = keccak256("Arithmos Market Gateway");
    bytes32 private constant VERSION_HASH = keccak256("2");
    bytes32 private constant COMPLETE_DEPOSIT_TYPEHASH = keccak256(
        "CompleteDeposit(bytes32 depositId,bytes32 marketId,address sourceToken,address depositor,address destinationVault,uint256 amount,uint8 purpose,uint256 sourceChainId,uint256 destinationChainId,address sourceVault,bytes32 sourceTxHash,uint256 logIndex,bytes32 sourceBlockHash,uint256 deadline,uint256 nonce)"
    );
    bytes32 private constant CANCEL_DEPOSIT_TYPEHASH = keccak256(
        "CancelDeposit(bytes32 depositId,bytes32 marketId,address sourceToken,address depositor,address destinationVault,uint256 amount,uint8 purpose,uint256 sourceChainId,uint256 destinationChainId,address sourceVault,bytes32 sourceTxHash,uint256 logIndex,bytes32 sourceBlockHash,uint256 deadline,uint256 nonce)"
    );
    bytes32 private constant FINALIZE_RETURN_TYPEHASH = keccak256(
        "FinalizeReturn(bytes32 requestId,bytes32 marketId,address token,address owner,address sourceRecipient,uint256 grossAmount,uint256 feeAmount,uint256 netAmount,uint8 returnKind,uint256 sourceChainId,address sourceVault,bytes32 sourceTxHash,uint256 logIndex,bytes32 sourceBlockHash,uint256 deadline,uint256 nonce)"
    );
    bytes32 private constant FEE_CLAIM_PAID_TYPEHASH = keccak256(
        "FeeClaimPaid(bytes32 claimId,bytes32 marketId,address token,address claimant,uint256 amount,uint256 sourceChainId,address sourceVault,bytes32 sourceTxHash,uint256 logIndex,bytes32 sourceBlockHash,uint256 deadline,uint256 nonce)"
    );
    bytes32 private constant CANCEL_RETURN_TYPEHASH = keccak256(
        "CancelReturn(bytes32 requestId,bytes32 marketId,address token,address owner,address sourceRecipient,uint256 grossAmount,uint256 feeAmount,uint256 netAmount,uint8 returnKind,uint256 sourceChainId,address sourceVault,bytes32 sourceTxHash,uint256 logIndex,bytes32 sourceBlockHash,uint256 deadline,uint256 nonce)"
    );
    bytes32 private constant PAUSE_TYPEHASH = keccak256("Pause(bool paused,uint256 nonce)");
    bytes32 private constant ADD_SOURCE_CHAIN_TYPEHASH =
        keccak256("AddSourceChain(uint256 sourceChainId,address sourceVault,uint256 nonce)");
    bytes32 private constant ROTATE_SIGNERS_TYPEHASH =
        keccak256("RotateSigners(bytes32 signersHash,uint8 threshold,uint256 nonce,uint256 executeAfter)");
    uint256 private constant SECP256K1N_HALF =
        0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;

    enum ReturnKind {
        None,
        Unshield,
        BackingExit
    }

    enum ReturnStatus {
        None,
        Pending,
        Finalized,
        Cancelled
    }

    struct DepositProof {
        bytes32 depositId;
        bytes32 marketId;
        address sourceToken;
        address depositor;
        address destinationVault;
        uint256 amount;
        uint8 purpose;
        uint256 sourceChainId;
        uint256 destinationChainId;
        address sourceVault;
        bytes32 sourceTxHash;
        uint256 logIndex;
        bytes32 sourceBlockHash;
        uint256 deadline;
    }

    struct PendingReturn {
        bytes32 marketId;
        bytes32 positionId;
        address token;
        address owner;
        address userVault;
        address sourceRecipient;
        uint128 grossAmount;
        uint128 feeAmount;
        uint128 netAmount;
        uint64 createdAt;
        ReturnKind kind;
        ReturnStatus status;
    }

    struct PendingSignerSet {
        bytes32 signersHash;
        uint8 threshold;
        uint64 executeAfter;
    }

    address public owner;
    address public immutable marketTokenFactory;
    address public immutable userVaultFactory;
    address public backingVault;
    address public feeBurnReserve;

    mapping(bytes32 depositId => bool completed) public processedDeposits;
    mapping(bytes32 depositId => bool cancelledDeposits) public cancelledDeposits;
    mapping(bytes32 requestId => PendingReturn request) public pendingReturns;
    mapping(bytes32 claimId => bool processed) public processedFeeClaims;
    mapping(address signer => bool authorized) public isAttestor;
    address[] private attestors;
    mapping(uint256 sourceChainId => address vault) public sourceVaultByChain;
    uint256[] private sourceChainIds;

    uint8 public threshold;
    uint256 public attestationNonce;
    bool public paused;
    bool public emergencySwept;
    bool public systemModulesSet;
    PendingSignerSet public pendingSignerSet;

    error Unauthorized();
    error InvalidConfiguration();
    error InvalidAttestation();
    error InvalidDeposit();
    error InvalidReturn();
    error DuplicateProof();
    error MarketNotFound();
    error ModuleUnavailable();
    error TokenActionFailed();
    error RotationNotReady();

    event SystemModulesSet(address indexed backingVault, address indexed feeBurnReserve);
    event SourceDepositCompleted(
        bytes32 indexed depositId,
        bytes32 indexed marketId,
        address indexed owner,
        address userVault,
        uint256 grossAmount,
        uint256 feeAmount,
        uint256 netAmount,
        uint8 purpose
    );
    event DepositCancelled(
        bytes32 indexed depositId,
        bytes32 indexed marketId,
        address indexed owner,
        address userVault,
        uint256 grossAmount,
        uint8 purpose
    );
    event ReturnRequested(
        bytes32 indexed requestId,
        bytes32 indexed marketId,
        address indexed owner,
        address sourceRecipient,
        uint256 grossAmount,
        uint256 feeAmount,
        uint256 netAmount,
        ReturnKind kind
    );
    event ReturnFinalized(bytes32 indexed requestId, bytes32 indexed marketId, uint256 burnedAmount);
    event ReturnCancelled(bytes32 indexed requestId, bytes32 indexed marketId, address indexed restoredVault);
    event FeeClaimMirrorBurned(bytes32 indexed claimId, bytes32 indexed marketId, address indexed claimant, uint256 amount);
    event EmergencySweep(bytes32 indexed marketId, address indexed token, address indexed ops, uint256 amount);
    event PauseChanged(bool paused);
    event SignerRotationScheduled(bytes32 indexed signersHash, uint8 threshold, uint64 executeAfter);
    event SignersRotated(address[] signers, uint8 threshold);
    event SourceChainAdded(uint256 indexed sourceChainId, address indexed sourceVault);

    constructor(
        uint256[] memory initialSourceChainIds,
        address[] memory initialSourceVaults,
        address marketTokenFactory_,
        address userVaultFactory_,
        address initialOwner,
        address[] memory initialAttestors,
        uint8 initialThreshold
    ) {
        if (
            block.chainid != ARITHMOS_CHAIN_ID || initialSourceChainIds.length == 0
                || initialSourceChainIds.length != initialSourceVaults.length
                || marketTokenFactory_ == address(0) || marketTokenFactory_.code.length == 0
                || userVaultFactory_ == address(0) || userVaultFactory_.code.length == 0
                || initialOwner == address(0)
        ) revert InvalidConfiguration();
        for (uint256 i = 0; i < initialSourceChainIds.length; i++) {
            _addSourceChain(initialSourceChainIds[i], initialSourceVaults[i]);
        }
        marketTokenFactory = marketTokenFactory_;
        userVaultFactory = userVaultFactory_;
        owner = initialOwner;
        _setAttestors(initialAttestors, initialThreshold);
    }

    function getAttestors() external view returns (address[] memory) {
        return attestors;
    }

    function getSourceChainIds() external view returns (uint256[] memory) {
        return sourceChainIds;
    }

    /// @notice Adds a new source chain once an attestor quorum has verified its
    /// vault (exact bytecode and parameters). Existing chains are final.
    function addSourceChain(uint256 sourceChainId, address sourceVault_, bytes[] calldata signatures) external {
        bytes32 structHash =
            keccak256(abi.encode(ADD_SOURCE_CHAIN_TYPEHASH, sourceChainId, sourceVault_, attestationNonce));
        _verify(_hashTypedData(structHash), signatures);
        attestationNonce++;
        _addSourceChain(sourceChainId, sourceVault_);
    }

    function _addSourceChain(uint256 sourceChainId, address sourceVault_) private {
        if (
            sourceChainId == 0 || sourceChainId == ARITHMOS_CHAIN_ID || sourceVault_ == address(0)
                || sourceVaultByChain[sourceChainId] != address(0)
        ) revert InvalidConfiguration();
        sourceVaultByChain[sourceChainId] = sourceVault_;
        sourceChainIds.push(sourceChainId);
        emit SourceChainAdded(sourceChainId, sourceVault_);
    }

    function _sourceVaultForToken(address token) private view returns (uint256 chainId, address vault) {
        chainId = IMarketTokenForGateway(token).sourceChainId();
        vault = sourceVaultByChain[chainId];
        if (vault == address(0)) revert MarketNotFound();
    }

    function setSystemModules(address backingVault_, address feeBurnReserve_) external {
        if (msg.sender != owner) revert Unauthorized();
        if (
            systemModulesSet || backingVault_ == address(0) || backingVault_.code.length == 0
                || feeBurnReserve_ == address(0) || feeBurnReserve_.code.length == 0
        ) revert InvalidConfiguration();
        backingVault = backingVault_;
        feeBurnReserve = feeBurnReserve_;
        systemModulesSet = true;
        emit SystemModulesSet(backingVault_, feeBurnReserve_);
    }

    function completeDeposit(DepositProof calldata proof, bytes[] calldata signatures) external {
        if (paused || !systemModulesSet) revert ModuleUnavailable();
        if (
            proof.depositId == bytes32(0) || processedDeposits[proof.depositId] || cancelledDeposits[proof.depositId]
                || proof.marketId == bytes32(0) || proof.depositor == address(0)
                || proof.destinationVault == address(0) || proof.amount == 0
                || (proof.purpose != 1 && proof.purpose != 2)
                || proof.destinationChainId != ARITHMOS_CHAIN_ID || proof.sourceVault == address(0)
                || proof.sourceVault != sourceVaultByChain[proof.sourceChainId] || proof.sourceTxHash == bytes32(0)
                || proof.sourceBlockHash == bytes32(0) || proof.deadline < block.timestamp
                || proof.deadline > block.timestamp + MAX_PROOF_WINDOW
        ) revert InvalidDeposit();

        bytes32 expectedMarketId =
            IMarketFactoryForGateway(marketTokenFactory).marketIdForSource(proof.sourceChainId, proof.sourceToken);
        address marketToken = IMarketFactoryForGateway(marketTokenFactory).marketTokenById(proof.marketId);
        if (
            expectedMarketId != proof.marketId || marketToken == address(0)
                || !IMarketFactoryForGateway(marketTokenFactory).isMarketToken(marketToken)
                || !IUserVaultFactoryForGateway(userVaultFactory).isUserVault(proof.destinationVault)
                || IUserVaultFactoryForGateway(userVaultFactory).ownerOfVault(proof.destinationVault) != proof.depositor
        ) revert InvalidDeposit();

        bytes32 structHash = keccak256(
            abi.encode(
                COMPLETE_DEPOSIT_TYPEHASH,
                proof.depositId,
                proof.marketId,
                proof.sourceToken,
                proof.depositor,
                proof.destinationVault,
                proof.amount,
                proof.purpose,
                proof.sourceChainId,
                proof.destinationChainId,
                proof.sourceVault,
                proof.sourceTxHash,
                proof.logIndex,
                proof.sourceBlockHash,
                proof.deadline,
                attestationNonce
            )
        );
        _verify(_hashTypedData(structHash), signatures);
        attestationNonce++;
        processedDeposits[proof.depositId] = true;

        uint256 feeAmount = proof.amount / 100;
        uint256 netAmount = proof.amount - feeAmount;
        address destination = proof.purpose == 1 ? proof.destinationVault : backingVault;
        IMarketFactoryForGateway(marketTokenFactory).mintToVault(proof.marketId, destination, netAmount);
        if (feeAmount != 0) {
            IMarketFactoryForGateway(marketTokenFactory).mintToVault(proof.marketId, feeBurnReserve, feeAmount);
        }
        if (proof.purpose == 2) {
            IBackingVaultForGateway(backingVault).recordBackingPosition(
                proof.depositId,
                proof.marketId,
                proof.depositor,
                proof.destinationVault,
                netAmount
            );
        }
        emit SourceDepositCompleted(
            proof.depositId,
            proof.marketId,
            proof.depositor,
            proof.destinationVault,
            proof.amount,
            feeAmount,
            netAmount,
            proof.purpose
        );
    }

    /// @notice Tombstones an expired source deposit before Robinhood refunds it.
    /// @dev The source deposit proof is checked by independent attestors. A
    /// tombstone prevents an already-issued credit proof from minting later.
    function cancelDeposit(DepositProof calldata proof, bytes[] calldata signatures) external {
        if (
            proof.depositId == bytes32(0) || processedDeposits[proof.depositId]
                || cancelledDeposits[proof.depositId] || proof.marketId == bytes32(0)
                || proof.sourceToken == address(0) || proof.depositor == address(0)
                || proof.destinationVault == address(0) || proof.amount == 0
                || (proof.purpose != 1 && proof.purpose != 2)
                || proof.destinationChainId != ARITHMOS_CHAIN_ID || proof.sourceVault == address(0)
                || proof.sourceVault != sourceVaultByChain[proof.sourceChainId] || proof.sourceTxHash == bytes32(0)
                || proof.sourceBlockHash == bytes32(0) || proof.deadline < block.timestamp
                || proof.deadline > block.timestamp + MAX_PROOF_WINDOW
        ) revert InvalidDeposit();

        bytes32 expectedMarketId =
            IMarketFactoryForGateway(marketTokenFactory).marketIdForSource(proof.sourceChainId, proof.sourceToken);
        address marketToken = IMarketFactoryForGateway(marketTokenFactory).marketTokenById(proof.marketId);
        if (
            expectedMarketId != proof.marketId || marketToken == address(0)
                || !IMarketFactoryForGateway(marketTokenFactory).isMarketToken(marketToken)
                || !IUserVaultFactoryForGateway(userVaultFactory).isUserVault(proof.destinationVault)
                || IUserVaultFactoryForGateway(userVaultFactory).ownerOfVault(proof.destinationVault) != proof.depositor
        ) revert InvalidDeposit();

        bytes32 structHash = keccak256(
            abi.encode(
                CANCEL_DEPOSIT_TYPEHASH,
                proof.depositId,
                proof.marketId,
                proof.sourceToken,
                proof.depositor,
                proof.destinationVault,
                proof.amount,
                proof.purpose,
                proof.sourceChainId,
                proof.destinationChainId,
                proof.sourceVault,
                proof.sourceTxHash,
                proof.logIndex,
                proof.sourceBlockHash,
                proof.deadline,
                attestationNonce
            )
        );
        _verify(_hashTypedData(structHash), signatures);
        attestationNonce++;
        cancelledDeposits[proof.depositId] = true;
        emit DepositCancelled(
            proof.depositId,
            proof.marketId,
            proof.depositor,
            proof.destinationVault,
            proof.amount,
            proof.purpose
        );
    }

    /// @notice Called only by a UserVault after its action authorizer accepted
    /// the user's password, wallet signature, and ML-DSA proof.
    function requestUnshield(
        address userVault,
        address account,
        bytes32 marketId,
        address token,
        address sourceRecipient,
        uint256 grossAmount,
        uint256 feeAmount,
        uint256 netAmount,
        uint256 nonce,
        uint256 deadline
    ) external returns (bytes32 requestId) {
        if (msg.sender != userVault || !IUserVaultFactoryForGateway(userVaultFactory).isUserVault(userVault)) {
            revert Unauthorized();
        }
        if (IUserVaultFactoryForGateway(userVaultFactory).ownerOfVault(userVault) != account) {
            revert InvalidReturn();
        }
        if (!IMarketFactoryForGateway(marketTokenFactory).isMarketToken(token)) revert MarketNotFound();
        if (
            IMarketFactoryForGateway(marketTokenFactory).marketTokenById(marketId) != token
                || sourceRecipient == address(0) || grossAmount == 0 || feeAmount != grossAmount / 100
                || netAmount != grossAmount - feeAmount || netAmount == 0 || deadline < block.timestamp
        ) revert InvalidReturn();
        if (paused || !systemModulesSet) revert ModuleUnavailable();
        if (
            IMarketTokenForGateway(token).balanceOf(address(this)) < netAmount
                || (feeAmount != 0 && IMarketTokenForGateway(token).balanceOf(feeBurnReserve) < feeAmount)
        ) revert InvalidReturn();
        requestId = _createReturn(
            marketId,
            bytes32(0),
            token,
            account,
            userVault,
            sourceRecipient,
            grossAmount,
            feeAmount,
            netAmount,
            nonce,
            deadline,
            ReturnKind.Unshield
        );
    }

    /// @notice Called only by the backing vault after an owner-authorized exit.
    function requestBackingExit(
        bytes32 positionId,
        bytes32 marketId,
        address account,
        address userVault,
        address token,
        address sourceRecipient,
        uint256 grossAmount,
        uint256 feeAmount,
        uint256 netAmount,
        uint256 nonce,
        uint256 deadline
    ) external returns (bytes32 requestId) {
        if (msg.sender != backingVault || !systemModulesSet) revert Unauthorized();
        if (
            IMarketFactoryForGateway(marketTokenFactory).marketTokenById(marketId) != token
                || !IUserVaultFactoryForGateway(userVaultFactory).isUserVault(userVault)
                || IUserVaultFactoryForGateway(userVaultFactory).ownerOfVault(userVault) != account
                || sourceRecipient == address(0) || grossAmount == 0
                || feeAmount != grossAmount / 100 || netAmount != grossAmount - feeAmount
                || netAmount == 0 || deadline < block.timestamp
                || IMarketTokenForGateway(token).balanceOf(address(this)) < netAmount
                || (feeAmount != 0 && IMarketTokenForGateway(token).balanceOf(feeBurnReserve) < feeAmount)
        ) revert InvalidReturn();
        if (paused) revert ModuleUnavailable();
        requestId = _createReturn(
            marketId,
            positionId,
            token,
            account,
            userVault,
            sourceRecipient,
            grossAmount,
            feeAmount,
            netAmount,
            nonce,
            deadline,
            ReturnKind.BackingExit
        );
    }

    function finalizeReturn(
        bytes32 requestId,
        bytes32 sourceTxHash,
        uint256 logIndex,
        bytes32 sourceBlockHash,
        uint256 deadline,
        bytes[] calldata signatures
    ) external {
        PendingReturn storage request = pendingReturns[requestId];
        if (
            emergencySwept || request.status != ReturnStatus.Pending || sourceTxHash == bytes32(0)
                || sourceBlockHash == bytes32(0) || deadline < block.timestamp
                || deadline > block.timestamp + MAX_PROOF_WINDOW
        ) revert InvalidReturn();
        (uint256 sourceChainId, address sourceVault) = _sourceVaultForToken(request.token);
        bytes32 structHash = keccak256(
            abi.encode(
                FINALIZE_RETURN_TYPEHASH,
                requestId,
                request.marketId,
                request.token,
                request.owner,
                request.sourceRecipient,
                request.grossAmount,
                request.feeAmount,
                request.netAmount,
                request.kind,
                sourceChainId,
                sourceVault,
                sourceTxHash,
                logIndex,
                sourceBlockHash,
                deadline,
                attestationNonce
            )
        );
        _verify(_hashTypedData(structHash), signatures);
        attestationNonce++;
        request.status = ReturnStatus.Finalized;
        IMarketTokenForGateway(request.token).burnFromVault(request.netAmount);
        emit ReturnFinalized(requestId, request.marketId, request.netAmount);
    }

    function burnFeeClaim(
        bytes32 claimId,
        bytes32 marketId,
        address claimant,
        uint256 amount,
        bytes32 sourceTxHash,
        uint256 logIndex,
        bytes32 sourceBlockHash,
        uint256 deadline,
        bytes[] calldata signatures
    ) external {
        if (emergencySwept || !systemModulesSet || claimId == bytes32(0) || processedFeeClaims[claimId] || claimant == address(0) || amount == 0) {
            revert DuplicateProof();
        }
        if (
            sourceTxHash == bytes32(0) || sourceBlockHash == bytes32(0) || deadline < block.timestamp
                || deadline > block.timestamp + MAX_PROOF_WINDOW
        ) revert InvalidAttestation();
        address token = IMarketFactoryForGateway(marketTokenFactory).marketTokenById(marketId);
        if (token == address(0)) revert MarketNotFound();
        (uint256 sourceChainId, address sourceVault) = _sourceVaultForToken(token);
        bytes32 structHash = keccak256(
            abi.encode(
                FEE_CLAIM_PAID_TYPEHASH,
                claimId,
                marketId,
                token,
                claimant,
                amount,
                sourceChainId,
                sourceVault,
                sourceTxHash,
                logIndex,
                sourceBlockHash,
                deadline,
                attestationNonce
            )
        );
        _verify(_hashTypedData(structHash), signatures);
        attestationNonce++;
        processedFeeClaims[claimId] = true;
        IFeeReserveForGateway(feeBurnReserve).burnClaim(claimId, marketId, amount);
        emit FeeClaimMirrorBurned(claimId, marketId, claimant, amount);
    }

    function cancelReturn(
        bytes32 requestId,
        bytes32 sourceTxHash,
        uint256 logIndex,
        bytes32 sourceBlockHash,
        uint256 deadline,
        bytes[] calldata signatures
    ) external {
        PendingReturn storage request = pendingReturns[requestId];
        if (
            request.status != ReturnStatus.Pending
                || emergencySwept
                || block.timestamp < uint256(request.createdAt) + MINIMUM_RETURN_CANCEL_DELAY
                || sourceTxHash == bytes32(0) || sourceBlockHash == bytes32(0)
                || deadline < block.timestamp || deadline > block.timestamp + MAX_PROOF_WINDOW
        ) revert InvalidReturn();
        (uint256 sourceChainId, address sourceVault) = _sourceVaultForToken(request.token);
        bytes32 structHash = keccak256(
            abi.encode(
                CANCEL_RETURN_TYPEHASH,
                requestId,
                request.marketId,
                request.token,
                request.owner,
                request.sourceRecipient,
                request.grossAmount,
                request.feeAmount,
                request.netAmount,
                request.kind,
                sourceChainId,
                sourceVault,
                sourceTxHash,
                logIndex,
                sourceBlockHash,
                deadline,
                attestationNonce
            )
        );
        _verify(_hashTypedData(structHash), signatures);
        attestationNonce++;
        request.status = ReturnStatus.Cancelled;
        address restoreVault = request.kind == ReturnKind.BackingExit ? backingVault : request.userVault;
        if (!IMarketTokenForGateway(request.token).transfer(restoreVault, request.netAmount)) {
            revert TokenActionFailed();
        }
        if (request.feeAmount != 0) {
            IFeeReserveForGateway(feeBurnReserve).returnMirror(
                requestId,
                request.marketId,
                restoreVault,
                request.feeAmount
            );
        }
        if (request.kind == ReturnKind.BackingExit) {
            IBackingVaultForGateway(backingVault).restoreExit(request.positionId, request.grossAmount);
        }
        emit ReturnCancelled(requestId, request.marketId, request.userVault);
    }

    function setPaused(bool nextPaused, bytes[] calldata signatures) external {
        if (emergencySwept && !nextPaused) revert ModuleUnavailable();
        bytes32 structHash = keccak256(abi.encode(PAUSE_TYPEHASH, nextPaused, attestationNonce));
        _verify(_hashTypedData(structHash), signatures);
        attestationNonce++;
        paused = nextPaused;
        emit PauseChanged(nextPaused);
    }

    /// @notice Sweeps a market's gateway-held Arithmos tokens to the fixed
    /// operations EOA and permanently pauses bridge activity.
    function emergencySweep(bytes32 marketId) external {
        address ops = IMarketFactoryForGateway(marketTokenFactory).emergencyOps();
        if (msg.sender != ops) revert Unauthorized();
        address token = IMarketFactoryForGateway(marketTokenFactory).marketTokenById(marketId);
        if (token == address(0)) revert MarketNotFound();
        uint256 amount = IMarketTokenForGateway(token).balanceOf(address(this));
        if (amount == 0 || !IMarketTokenForGateway(token).transfer(ops, amount)) revert TokenActionFailed();
        emergencySwept = true;
        paused = true;
        emit PauseChanged(true);
        emit EmergencySweep(marketId, token, ops, amount);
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

    function _createReturn(
        bytes32 marketId,
        bytes32 positionId,
        address token,
        address account,
        address userVault,
        address sourceRecipient,
        uint256 grossAmount,
        uint256 feeAmount,
        uint256 netAmount,
        uint256 nonce,
        uint256 deadline,
        ReturnKind kind
    ) private returns (bytes32 requestId) {
        requestId = keccak256(
            abi.encode(
                ARITHMOS_CHAIN_ID,
                address(this),
                marketId,
                token,
                account,
                userVault,
                sourceRecipient,
                grossAmount,
                feeAmount,
                netAmount,
                nonce,
                kind
            )
        );
        if (pendingReturns[requestId].status != ReturnStatus.None) revert DuplicateProof();
        if (
            grossAmount > type(uint128).max || feeAmount > type(uint128).max
                || netAmount > type(uint128).max || deadline > type(uint64).max
        ) revert InvalidReturn();
        pendingReturns[requestId] = PendingReturn({
            marketId: marketId,
            positionId: positionId,
            token: token,
            owner: account,
            userVault: userVault,
            sourceRecipient: sourceRecipient,
            grossAmount: uint128(grossAmount),
            feeAmount: uint128(feeAmount),
            netAmount: uint128(netAmount),
            createdAt: uint64(block.timestamp),
            kind: kind,
            status: ReturnStatus.Pending
        });
        emit ReturnRequested(requestId, marketId, account, sourceRecipient, grossAmount, feeAmount, netAmount, kind);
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
        if (
            candidates.length < 3 || candidates.length > 20 || candidateThreshold < 2
                || candidateThreshold > candidates.length
        ) revert InvalidConfiguration();
        address previous;
        for (uint256 i = 0; i < candidates.length; i++) {
            if (candidates[i] == address(0) || candidates[i] <= previous) revert InvalidConfiguration();
            previous = candidates[i];
        }
    }

    function _verify(bytes32 digest, bytes[] calldata signatures) private view {
        if (signatures.length < threshold || signatures.length > attestors.length) revert InvalidAttestation();
        address previous;
        for (uint256 i = 0; i < signatures.length; i++) {
            address recovered = _recover(digest, signatures[i]);
            if (recovered <= previous || !isAttestor[recovered]) revert InvalidAttestation();
            previous = recovered;
        }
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
