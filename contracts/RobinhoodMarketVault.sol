// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

/// @notice Shared Robinhood Chain custody vault for Pons market source tokens.
/// @dev The Pons listing is checked off-chain by independent attestors, then
/// bound to the exact token, version, metadata, creator, and listing digest here.
/// Source tokens must use 18 decimals and transfer the exact requested amount.
contract RobinhoodMarketVault {
    uint256 public constant SOURCE_CHAIN_ID = 4_663;
    uint256 public constant DESTINATION_CHAIN_ID = 7_777_002;
    uint256 public constant SIGNER_ROTATION_DELAY = 2 days;
    uint256 public constant DEPOSIT_REFUND_DELAY = 7 days;
    uint256 public constant MAX_PROOF_WINDOW = 1 days;
    uint256 public constant FEE_BPS = 100;
    uint256 private constant BPS_DENOMINATOR = 10_000;
    uint256 private constant CREATOR_FEE_SHARE_BPS = 2_000;
    uint256 private constant BACKER_FEE_SHARE_BPS = 5_000;
    uint256 private constant FOUNDATION_FEE_SHARE_BPS = 3_000;
    uint256 private constant FEE_PRECISION = 1e18;

    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant NAME_HASH = keccak256("Arithmos Robinhood Market Vault");
    bytes32 private constant VERSION_HASH = keccak256("1");
    bytes32 private constant REGISTER_MARKET_TYPEHASH = keccak256(
        "RegisterMarket(address token,address creator,bytes32 nameHash,bytes32 symbolHash,uint8 ponsVersion,bytes32 listingHash,uint256 nonce,uint256 deadline)"
    );
    bytes32 private constant RETURN_RELEASE_TYPEHASH = keccak256(
        "ReturnRelease(bytes32 requestId,bytes32 marketId,address token,address owner,address recipient,uint256 grossAmount,uint256 feeAmount,uint8 returnKind,bytes32 arithmosTxHash,uint256 logIndex,bytes32 arithmosBlockHash,uint256 deadline,uint256 nonce)"
    );
    bytes32 private constant REFUND_DEPOSIT_TYPEHASH = keccak256(
        "RefundDeposit(bytes32 depositId,bytes32 marketId,address depositor,address destinationVault,uint256 amount,uint8 purpose,bytes32 arithmosTxHash,uint256 logIndex,bytes32 arithmosBlockHash,uint256 deadline,uint256 nonce)"
    );
    bytes32 private constant RECORD_RETURN_CANCELLATION_TYPEHASH = keccak256(
        "RecordReturnCancellation(bytes32 requestId,bytes32 marketId,address owner,address recipient,uint256 grossAmount,uint256 feeAmount,uint8 returnKind,bytes32 arithmosTxHash,uint256 logIndex,bytes32 arithmosBlockHash,uint256 deadline,uint256 nonce)"
    );
    bytes32 private constant MARKET_STATUS_TYPEHASH =
        keccak256("MarketStatus(bytes32 marketId,bool active,uint256 nonce)");
    bytes32 private constant PAUSE_TYPEHASH = keccak256("Pause(bool paused,uint256 nonce)");
    bytes32 private constant ROTATE_SIGNERS_TYPEHASH =
        keccak256("RotateSigners(bytes32 signersHash,uint8 threshold,uint256 nonce,uint256 executeAfter)");
    uint256 private constant SECP256K1N_HALF =
        0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;

    enum DepositPurpose {
        None,
        Shield,
        AddBacking
    }

    enum ReturnKind {
        None,
        Unshield,
        BackingExit
    }

    struct Market {
        address token;
        address creator;
        uint8 ponsVersion;
        uint8 decimals;
        bool active;
        uint256 lockedBalance;
        bytes32 listingHash;
    }

    struct DepositRecord {
        bytes32 marketId;
        address depositor;
        address destinationVault;
        uint256 amount;
        uint64 createdAt;
        DepositPurpose purpose;
        bool completed;
        bool refunded;
    }

    struct PendingSignerSet {
        bytes32 signersHash;
        uint8 threshold;
        uint64 executeAfter;
    }

    mapping(bytes32 marketId => Market market) public markets;
    mapping(address token => bytes32 marketId) public marketIdByToken;
    mapping(bytes32 depositId => DepositRecord depositRecord) public deposits;
    mapping(bytes32 requestId => bool processed) public processedReturns;
    mapping(bytes32 requestId => bool cancelledReturns) public cancelledReturns;
    mapping(address account => uint256 nonce) public depositNonces;
    mapping(bytes32 marketId => mapping(address account => uint256 amount)) public creatorFeesClaimable;
    mapping(bytes32 marketId => uint256 amount) public foundationFeesClaimable;
    mapping(bytes32 marketId => mapping(address account => uint256 shares)) public backingShares;
    mapping(bytes32 marketId => uint256 shares) public totalBackingShares;
    mapping(bytes32 marketId => uint256 amount) public accBackerFeesPerShare;
    mapping(bytes32 marketId => mapping(address account => uint256 amount)) public backerFeesPending;
    mapping(bytes32 marketId => mapping(address account => uint256 amount)) public backerFeeDebt;
    mapping(address account => uint256 nonce) public feeClaimNonces;
    mapping(address signer => bool authorized) public isAttestor;
    address[] private attestors;

    uint8 public threshold;
    address public immutable foundation;
    address public immutable emergencyOps;
    bool public paused;
    bool public emergencySwept;
    uint256 public attestationNonce;
    PendingSignerSet public pendingSignerSet;
    uint256 private entered;

    error InvalidConfiguration();
    error InvalidAttestation();
    error MarketUnavailable();
    error DuplicateMarket();
    error DuplicateProof();
    error InvalidDeposit();
    error DepositNotRefundable();
    error CapExceeded();
    error TokenTransferFailed();
    error ReentrantCall();
    error RotationNotReady();

    event MarketRegistered(
        bytes32 indexed marketId,
        address indexed sourceToken,
        address indexed creator,
        uint8 ponsVersion,
        bytes32 listingHash
    );
    event MarketStatusChanged(bytes32 indexed marketId, bool active);
    event MarketDeposit(
        bytes32 indexed depositId,
        bytes32 indexed marketId,
        address indexed depositor,
        address destinationVault,
        uint256 amount,
        DepositPurpose purpose,
        uint256 destinationChainId
    );
    event DepositRefunded(
        bytes32 indexed depositId,
        bytes32 indexed marketId,
        address indexed depositor,
        uint256 amount
    );
    event ReturnReleased(
        bytes32 indexed requestId,
        bytes32 indexed marketId,
        address indexed recipient,
        uint256 grossAmount,
        uint256 feeAmount,
        uint256 netAmount,
        ReturnKind returnKind
    );
    event ReturnCancellationRecorded(
        bytes32 indexed requestId,
        bytes32 indexed marketId,
        address indexed owner,
        address recipient,
        uint256 grossAmount,
        uint256 feeAmount,
        ReturnKind returnKind
    );
    event FeeClaimed(
        bytes32 indexed claimId,
        bytes32 indexed marketId,
        address indexed claimant,
        address recipient,
        uint256 amount
    );
    event EmergencySwept(address indexed token, address indexed ops, uint256 amount);
    event PauseChanged(bool paused);
    event SignerRotationScheduled(bytes32 indexed signersHash, uint8 threshold, uint64 executeAfter);
    event SignersRotated(address[] signers, uint8 threshold);

    constructor(
        address[] memory initialAttestors,
        uint8 initialThreshold,
        address foundation_,
        address emergencyOps_
    ) {
        if (
            block.chainid != SOURCE_CHAIN_ID || foundation_ == address(0)
                || emergencyOps_ == address(0)
        ) revert InvalidConfiguration();
        foundation = foundation_;
        emergencyOps = emergencyOps_;
        _setAttestors(initialAttestors, initialThreshold);
    }

    modifier nonReentrant() {
        if (entered != 0) revert ReentrantCall();
        entered = 1;
        _;
        entered = 0;
    }

    function marketIdForSource(address token) public pure returns (bytes32) {
        return keccak256(abi.encode(SOURCE_CHAIN_ID, token));
    }

    function getAttestors() external view returns (address[] memory) {
        return attestors;
    }

    /// @notice Registers one exact Robinhood token address. The market creator
    /// submits the transaction and pays Robinhood gas; quorum signatures prove
    /// that Pons listing and protocol-version checks passed off-chain.
    function registerMarket(
        address token,
        uint8 ponsVersion,
        bytes32 listingHash,
        uint256 deadline,
        bytes[] calldata signatures
    ) external returns (bytes32 marketId) {
        if (
            block.chainid != SOURCE_CHAIN_ID || token == address(0) || token.code.length == 0
                || ponsVersion < 1 || ponsVersion > 3 || listingHash == bytes32(0)
                || deadline < block.timestamp || deadline > block.timestamp + MAX_PROOF_WINDOW
        ) revert InvalidConfiguration();

        marketId = marketIdForSource(token);
        if (marketIdByToken[token] != bytes32(0)) revert DuplicateMarket();
        uint8 tokenDecimals = _readDecimals(token);
        if (tokenDecimals != 18) revert InvalidConfiguration();
        bytes32 nameHash = keccak256(_readString(token, "name()"));
        bytes32 symbolHash = keccak256(_readString(token, "symbol()"));

        bytes32 structHash = keccak256(
            abi.encode(
                REGISTER_MARKET_TYPEHASH,
                token,
                msg.sender,
                nameHash,
                symbolHash,
                ponsVersion,
                listingHash,
                attestationNonce,
                deadline
            )
        );
        _verify(_hashTypedData(structHash), signatures);
        attestationNonce++;

        markets[marketId] = Market({
            token: token,
            creator: msg.sender,
            ponsVersion: ponsVersion,
            decimals: tokenDecimals,
            active: true,
            lockedBalance: 0,
            listingHash: listingHash
        });
        marketIdByToken[token] = marketId;
        emit MarketRegistered(marketId, token, msg.sender, ponsVersion, listingHash);
    }

    /// @notice Locks exact source tokens for Shield or Add backing.
    function deposit(address token, address destinationVault, uint256 amount, DepositPurpose purpose)
        external
        nonReentrant
        returns (bytes32 depositId)
    {
        if (paused) revert MarketUnavailable();
        bytes32 marketId = marketIdByToken[token];
        Market storage market = markets[marketId];
        if (
            marketId == bytes32(0) || !market.active || destinationVault == address(0)
                || amount == 0 || (purpose != DepositPurpose.Shield && purpose != DepositPurpose.AddBacking)
        ) revert InvalidDeposit();

        uint256 beforeBalance = _balanceOf(token);
        _safeTransferFrom(token, msg.sender, address(this), amount);
        if (_balanceOf(token) - beforeBalance != amount) revert TokenTransferFailed();

        uint256 nonce = depositNonces[msg.sender]++;
        depositId = keccak256(
            abi.encode(
                SOURCE_CHAIN_ID,
                address(this),
                marketId,
                msg.sender,
                destinationVault,
                amount,
                purpose,
                nonce
            )
        );
        if (deposits[depositId].marketId != bytes32(0)) revert DuplicateProof();
        deposits[depositId] = DepositRecord({
            marketId: marketId,
            depositor: msg.sender,
            destinationVault: destinationVault,
            amount: amount,
            createdAt: uint64(block.timestamp),
            purpose: purpose,
            completed: false,
            refunded: false
        });
        market.lockedBalance += amount;
        emit MarketDeposit(depositId, marketId, msg.sender, destinationVault, amount, purpose, DESTINATION_CHAIN_ID);
    }

    /// @notice Releases source tokens only after quorum attestation of a
    /// finalized Arithmos Unshield or backing-exit request.
    function releaseReturn(
        bytes32 requestId,
        bytes32 marketId,
        address backerOrOwner,
        address recipient,
        uint256 grossAmount,
        uint256 feeAmount,
        ReturnKind returnKind,
        bytes32 arithmosTxHash,
        uint256 logIndex,
        bytes32 arithmosBlockHash,
        uint256 deadline,
        bytes[] calldata signatures
    ) external nonReentrant {
        Market storage market = markets[marketId];
        if (
            paused || requestId == bytes32(0) || recipient == address(0)
                || backerOrOwner == address(0) || grossAmount == 0 || feeAmount != grossAmount / 100
                || feeAmount >= grossAmount
                || (returnKind != ReturnKind.Unshield && returnKind != ReturnKind.BackingExit)
                || arithmosTxHash == bytes32(0) || arithmosBlockHash == bytes32(0)
                || deadline < block.timestamp || deadline > block.timestamp + MAX_PROOF_WINDOW
        ) revert MarketUnavailable();
        if (processedReturns[requestId] || cancelledReturns[requestId]) revert DuplicateProof();
        uint256 netAmount = grossAmount - feeAmount;
        if (netAmount > market.lockedBalance || grossAmount > _balanceOf(market.token)) revert CapExceeded();
        if (returnKind == ReturnKind.BackingExit && backingShares[marketId][backerOrOwner] < grossAmount) {
            revert InvalidDeposit();
        }

        bytes32 structHash = keccak256(
            abi.encode(
                RETURN_RELEASE_TYPEHASH,
                requestId,
                marketId,
                market.token,
                backerOrOwner,
                recipient,
                grossAmount,
                feeAmount,
                returnKind,
                arithmosTxHash,
                logIndex,
                arithmosBlockHash,
                deadline,
                attestationNonce
            )
        );
        _verify(_hashTypedData(structHash), signatures);
        attestationNonce++;
        processedReturns[requestId] = true;
        if (returnKind == ReturnKind.BackingExit) {
            _updateBackerFees(marketId, backerOrOwner);
            backingShares[marketId][backerOrOwner] -= grossAmount;
            totalBackingShares[marketId] -= grossAmount;
            backerFeeDebt[marketId][backerOrOwner] =
                backingShares[marketId][backerOrOwner] * accBackerFeesPerShare[marketId] / FEE_PRECISION;
        }
        _accrueFees(marketId, feeAmount);
        market.lockedBalance -= netAmount;
        _safeTransfer(market.token, recipient, netAmount);
        emit ReturnReleased(requestId, marketId, recipient, grossAmount, feeAmount, netAmount, returnKind);
    }

    /// @notice Permanently blocks a Robinhood release after an expired
    /// Arithmos return request is canceled. The destination may restore tokens
    /// only after this marker is finalized and attested back to Arithmos.
    function recordReturnCancellation(
        bytes32 requestId,
        bytes32 marketId,
        address backerOrOwner,
        address recipient,
        uint256 grossAmount,
        uint256 feeAmount,
        ReturnKind returnKind,
        bytes32 arithmosTxHash,
        uint256 logIndex,
        bytes32 arithmosBlockHash,
        uint256 deadline,
        bytes[] calldata signatures
    ) external {
        if (
            requestId == bytes32(0) || marketId == bytes32(0) || backerOrOwner == address(0)
                || recipient == address(0) || grossAmount == 0 || feeAmount != grossAmount / 100
                || feeAmount >= grossAmount
                || (returnKind != ReturnKind.Unshield && returnKind != ReturnKind.BackingExit)
                || arithmosTxHash == bytes32(0) || arithmosBlockHash == bytes32(0)
                || deadline < block.timestamp || deadline > block.timestamp + MAX_PROOF_WINDOW
        ) revert InvalidDeposit();
        if (processedReturns[requestId] || cancelledReturns[requestId]) revert DuplicateProof();

        bytes32 structHash = keccak256(
            abi.encode(
                RECORD_RETURN_CANCELLATION_TYPEHASH,
                requestId,
                marketId,
                backerOrOwner,
                recipient,
                grossAmount,
                feeAmount,
                returnKind,
                arithmosTxHash,
                logIndex,
                arithmosBlockHash,
                deadline,
                attestationNonce
            )
        );
        _verify(_hashTypedData(structHash), signatures);
        attestationNonce++;
        cancelledReturns[requestId] = true;
        emit ReturnCancellationRecorded(
            requestId,
            marketId,
            backerOrOwner,
            recipient,
            grossAmount,
            feeAmount,
            returnKind
        );
    }

    /// @notice Returns a source deposit after the delay only when attestors
    /// prove that no Arithmos credit was finalized for its deposit ID.
    function refundDeposit(
        bytes32 depositId,
        bytes32 arithmosTxHash,
        uint256 logIndex,
        bytes32 arithmosBlockHash,
        uint256 deadline,
        bytes[] calldata signatures
    ) external nonReentrant {
        DepositRecord storage depositRecord = deposits[depositId];
        if (
            depositRecord.marketId == bytes32(0) || depositRecord.completed || depositRecord.refunded
                || block.timestamp < uint256(depositRecord.createdAt) + DEPOSIT_REFUND_DELAY
                || arithmosTxHash == bytes32(0) || arithmosBlockHash == bytes32(0)
                || deadline < block.timestamp || deadline > block.timestamp + MAX_PROOF_WINDOW
        ) revert DepositNotRefundable();

        bytes32 structHash = keccak256(
            abi.encode(
                REFUND_DEPOSIT_TYPEHASH,
                depositId,
                depositRecord.marketId,
                depositRecord.depositor,
                depositRecord.destinationVault,
                depositRecord.amount,
                depositRecord.purpose,
                arithmosTxHash,
                logIndex,
                arithmosBlockHash,
                deadline,
                attestationNonce
            )
        );
        _verify(_hashTypedData(structHash), signatures);
        attestationNonce++;
        depositRecord.refunded = true;
        Market storage market = markets[depositRecord.marketId];
        market.lockedBalance -= depositRecord.amount;
        _safeTransfer(market.token, depositRecord.depositor, depositRecord.amount);
        emit DepositRefunded(depositId, depositRecord.marketId, depositRecord.depositor, depositRecord.amount);
    }

    /// @notice Marks a source deposit complete after the corresponding
    /// destination mint/backing position is finalized and attested.
    function confirmDeposit(
        bytes32 depositId,
        bytes32 arithmosTxHash,
        uint256 logIndex,
        bytes32 arithmosBlockHash,
        uint256 deadline,
        bytes[] calldata signatures
    ) external {
        DepositRecord storage depositRecord = deposits[depositId];
        if (
            depositRecord.marketId == bytes32(0) || depositRecord.completed || depositRecord.refunded
                || arithmosTxHash == bytes32(0) || arithmosBlockHash == bytes32(0)
                || deadline < block.timestamp || deadline > block.timestamp + MAX_PROOF_WINDOW
        ) revert InvalidDeposit();
        bytes32 typeHash = keccak256(
            "ConfirmDeposit(bytes32 depositId,bytes32 marketId,address depositor,address destinationVault,uint256 amount,uint8 purpose,bytes32 arithmosTxHash,uint256 logIndex,bytes32 arithmosBlockHash,uint256 deadline,uint256 nonce)"
        );
        bytes32 structHash = keccak256(
            abi.encode(
                typeHash,
                depositId,
                depositRecord.marketId,
                depositRecord.depositor,
                depositRecord.destinationVault,
                depositRecord.amount,
                depositRecord.purpose,
                arithmosTxHash,
                logIndex,
                arithmosBlockHash,
                deadline,
                attestationNonce
            )
        );
        _verify(_hashTypedData(structHash), signatures);
        attestationNonce++;
        depositRecord.completed = true;
        _accrueFees(depositRecord.marketId, depositRecord.amount / 100);
        if (depositRecord.purpose == DepositPurpose.AddBacking) {
            uint256 backingAmount = depositRecord.amount - depositRecord.amount / 100;
            _updateBackerFees(depositRecord.marketId, depositRecord.depositor);
            backingShares[depositRecord.marketId][depositRecord.depositor] += backingAmount;
            totalBackingShares[depositRecord.marketId] += backingAmount;
            backerFeeDebt[depositRecord.marketId][depositRecord.depositor] =
                backingShares[depositRecord.marketId][depositRecord.depositor]
                    * accBackerFeesPerShare[depositRecord.marketId] / FEE_PRECISION;
        }
    }

    function claimCreatorFees(bytes32 marketId, uint256 amount) external nonReentrant returns (bytes32 claimId) {
        Market storage market = markets[marketId];
        if (market.token == address(0) || market.creator != msg.sender) revert InvalidDeposit();
        uint256 available = creatorFeesClaimable[marketId][msg.sender];
        if (amount == 0 || amount > available) revert InvalidDeposit();
        creatorFeesClaimable[marketId][msg.sender] = available - amount;
        claimId = _createFeeClaim(marketId, msg.sender, amount);
    }

    function claimFoundationFees(bytes32 marketId, uint256 amount)
        external
        nonReentrant
        returns (bytes32 claimId)
    {
        if (msg.sender != foundation) revert InvalidDeposit();
        uint256 available = foundationFeesClaimable[marketId];
        if (amount == 0 || amount > available) revert InvalidDeposit();
        foundationFeesClaimable[marketId] = available - amount;
        claimId = _createFeeClaim(marketId, msg.sender, amount);
    }

    function claimBackerFees(bytes32 marketId, uint256 amount)
        external
        nonReentrant
        returns (bytes32 claimId)
    {
        _updateBackerFees(marketId, msg.sender);
        uint256 available = backerFeesPending[marketId][msg.sender];
        if (amount == 0 || amount > available) revert InvalidDeposit();
        backerFeesPending[marketId][msg.sender] = available - amount;
        claimId = _createFeeClaim(marketId, msg.sender, amount);
    }

    function claimableBackerFees(bytes32 marketId, address backer) external view returns (uint256 amount) {
        amount = backerFeesPending[marketId][backer];
        uint256 shares = backingShares[marketId][backer];
        uint256 accrued = shares * accBackerFeesPerShare[marketId] / FEE_PRECISION;
        uint256 debt = backerFeeDebt[marketId][backer];
        if (accrued > debt) amount += accrued - debt;
    }

    function setMarketStatus(bytes32 marketId, bool active, bytes[] calldata signatures) external {
        if (markets[marketId].token == address(0)) revert MarketUnavailable();
        bytes32 structHash = keccak256(abi.encode(MARKET_STATUS_TYPEHASH, marketId, active, attestationNonce));
        _verify(_hashTypedData(structHash), signatures);
        attestationNonce++;
        markets[marketId].active = active;
        emit MarketStatusChanged(marketId, active);
    }

    function setPaused(bool nextPaused, bytes[] calldata signatures) external {
        if (emergencySwept && !nextPaused) revert MarketUnavailable();
        bytes32 structHash = keccak256(abi.encode(PAUSE_TYPEHASH, nextPaused, attestationNonce));
        _verify(_hashTypedData(structHash), signatures);
        attestationNonce++;
        paused = nextPaused;
        emit PauseChanged(nextPaused);
    }

    /// @notice Immediately sweeps the full source-token balance to the fixed
    /// operations EOA and permanently pauses the shared market vault.
    function emergencySweep(address token) external nonReentrant {
        if (msg.sender != emergencyOps || marketIdByToken[token] == bytes32(0)) revert MarketUnavailable();
        uint256 amount = _balanceOf(token);
        if (amount == 0) revert InvalidDeposit();
        emergencySwept = true;
        paused = true;
        _safeTransfer(token, emergencyOps, amount);
        emit PauseChanged(true);
        emit EmergencySwept(token, emergencyOps, amount);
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

    function _accrueFees(bytes32 marketId, uint256 feeAmount) private {
        if (feeAmount == 0) return;
        Market storage market = markets[marketId];
        uint256 creatorShare = feeAmount * CREATOR_FEE_SHARE_BPS / BPS_DENOMINATOR;
        uint256 backerShare = feeAmount * BACKER_FEE_SHARE_BPS / BPS_DENOMINATOR;
        uint256 foundationShare = feeAmount - creatorShare - backerShare;
        creatorFeesClaimable[marketId][market.creator] += creatorShare;
        foundationFeesClaimable[marketId] += foundationShare;

        uint256 shares = totalBackingShares[marketId];
        if (shares == 0) {
            foundationFeesClaimable[marketId] += backerShare;
        } else {
            uint256 accumulatorDelta = backerShare * FEE_PRECISION / shares;
            uint256 distributed = accumulatorDelta * shares / FEE_PRECISION;
            accBackerFeesPerShare[marketId] += accumulatorDelta;
            // Assign division dust to the Foundation so source custody and
            // fee-mirror liabilities remain exactly balanced.
            foundationFeesClaimable[marketId] += backerShare - distributed;
        }
    }

    function _updateBackerFees(bytes32 marketId, address backer) private {
        uint256 shares = backingShares[marketId][backer];
        uint256 accrued = shares * accBackerFeesPerShare[marketId] / FEE_PRECISION;
        uint256 debt = backerFeeDebt[marketId][backer];
        if (accrued > debt) backerFeesPending[marketId][backer] += accrued - debt;
        backerFeeDebt[marketId][backer] = accrued;
    }

    function _createFeeClaim(bytes32 marketId, address claimant, uint256 amount)
        private
        returns (bytes32 claimId)
    {
        Market storage market = markets[marketId];
        if (
            market.token == address(0) || amount == 0 || amount > market.lockedBalance
                || amount > _balanceOf(market.token)
        ) revert CapExceeded();
        uint256 nonce = feeClaimNonces[claimant]++;
        claimId = keccak256(abi.encode(SOURCE_CHAIN_ID, address(this), marketId, claimant, amount, nonce));
        market.lockedBalance -= amount;
        _safeTransfer(market.token, claimant, amount);
        emit FeeClaimed(claimId, marketId, claimant, claimant, amount);
    }

    function _readDecimals(address token) private view returns (uint8 tokenDecimals) {
        (bool success, bytes memory result) = token.staticcall(abi.encodeWithSignature("decimals()"));
        if (!success || result.length < 32) revert InvalidConfiguration();
        uint256 decoded = abi.decode(result, (uint256));
        if (decoded > type(uint8).max) revert InvalidConfiguration();
        tokenDecimals = uint8(decoded);
    }

    function _readString(address token, string memory signature) private view returns (bytes memory value) {
        (bool success, bytes memory result) = token.staticcall(abi.encodeWithSignature(signature));
        if (!success || result.length < 64) revert InvalidConfiguration();
        value = abi.decode(result, (bytes));
        if (value.length == 0) revert InvalidConfiguration();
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
        if (!success || (result.length != 0 && !abi.decode(result, (bool)))) revert TokenTransferFailed();
    }

    function _safeTransfer(address token, address to, uint256 amount) private {
        (bool success, bytes memory result) =
            token.call(abi.encodeWithSignature("transfer(address,uint256)", to, amount));
        if (!success || (result.length != 0 && !abi.decode(result, (bool)))) revert TokenTransferFailed();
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
