// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

/// @notice Capped native ARITHM reward pool for an announced participant program.
/// @dev The recipient roster and relayer are immutable. Payout amounts are
/// selected by the relayer and are not independently verifiable randomness.
contract ArithmosCommunityDistribution {
    uint256 public constant MAX_PAYOUT_CAP = 5_000_000 ether;
    uint256 public constant MAX_WALLET_CAP = 50_000 ether;
    uint256 public constant MIN_PAYOUT = 1 ether;
    uint256 public constant MAX_PAYOUT = 10 ether;
    uint256 public constant MAX_RECIPIENTS = 100;
    uint256 public constant CLOSE_DELAY = 7 days;

    address public immutable owner;
    address public immutable worker;
    uint256 public immutable payoutCap;
    uint256 public immutable walletCap;

    address[] private recipients;
    mapping(address recipient => bool eligible) public isRecipient;
    mapping(address recipient => uint256 paid) public paidToRecipient;

    uint256 public totalPaid;
    uint256 public nextRecipientIndex;
    uint256 public lastPayoutBlock;
    uint256 public remainingRecipientCount;
    uint64 public closeRequestedAt;
    bool public started;
    bool public active;
    bool public closed;
    bool private entered;

    event ProgramFunded(address indexed funder, uint256 amount, uint256 balance);
    event ProgramActivated(uint256 fundedAmount, uint256 recipientCount);
    event ProgramPaused(address indexed caller);
    event ProgramResumed(address indexed caller);
    event ProgramClosed(address indexed caller, uint256 reclaimableAt);
    event RewardPaid(
        address indexed recipient,
        uint256 amount,
        uint256 recipientTotal,
        uint256 programTotal,
        uint256 blockNumber,
        uint256 recipientIndex
    );
    event UnusedFundsWithdrawn(address indexed owner, uint256 amount);

    error Unauthorized();
    error InvalidConfiguration();
    error ProgramNotReady();
    error ProgramInactive();
    error InvalidPayout();
    error PayoutAlreadyMadeThisBlock();
    error NoEligibleRecipient();
    error InsufficientPool();
    error TransferFailed();
    error CloseDelayNotElapsed();
    error ReentrantCall();

    modifier onlyOwner() {
        if (msg.sender != owner) revert Unauthorized();
        _;
    }

    modifier onlyWorker() {
        if (msg.sender != worker) revert Unauthorized();
        _;
    }

    modifier nonReentrant() {
        if (entered) revert ReentrantCall();
        entered = true;
        _;
        entered = false;
    }

    constructor(
        address workerAddress,
        address[] memory recipientAddresses,
        uint256 maxPayoutAmount,
        uint256 maxPerWallet
    ) payable {
        if (
            workerAddress == address(0)
                || workerAddress == msg.sender
                || recipientAddresses.length == 0
                || recipientAddresses.length > MAX_RECIPIENTS
                || maxPayoutAmount == 0
                || maxPayoutAmount > MAX_PAYOUT_CAP
                || maxPerWallet == 0
                || maxPerWallet > MAX_WALLET_CAP
                || msg.value > maxPayoutAmount
        ) revert InvalidConfiguration();

        owner = msg.sender;
        worker = workerAddress;
        payoutCap = maxPayoutAmount;
        walletCap = maxPerWallet;

        for (uint256 i = 0; i < recipientAddresses.length; i++) {
            address recipient = recipientAddresses[i];
            if (
                recipient == address(0)
                    || recipient == msg.sender
                    || recipient == workerAddress
                    || recipient.code.length != 0
                    || isRecipient[recipient]
            ) revert InvalidConfiguration();
            isRecipient[recipient] = true;
            recipients.push(recipient);
        }
        remainingRecipientCount = recipientAddresses.length;

        if (msg.value > 0) emit ProgramFunded(msg.sender, msg.value, msg.value);
    }

    receive() external payable {
        _fund();
    }

    function fund() external payable onlyOwner {
        _fund();
    }

    function recipientCount() external view returns (uint256) {
        return recipients.length;
    }

    function getRecipients() external view returns (address[] memory) {
        return recipients;
    }

    function nextEligibleRecipient() external view returns (address recipient, uint256 index) {
        return _nextEligibleRecipient();
    }

    function previewPayout(uint256 requestedAmount)
        external
        view
        returns (address recipient, uint256 amount, uint256 index)
    {
        if (requestedAmount < MIN_PAYOUT || requestedAmount > MAX_PAYOUT) revert InvalidPayout();
        (recipient, index) = _nextEligibleRecipient();
        uint256 walletRemaining = walletCap - paidToRecipient[recipient];
        uint256 poolRemaining = payoutCap - totalPaid;
        amount = requestedAmount;
        if (amount > walletRemaining) amount = walletRemaining;
        if (amount > poolRemaining) amount = poolRemaining;
    }

    function activate() external onlyOwner {
        if (
            started
                || closed
                || address(this).balance != payoutCap
                || remainingRecipientCount == 0
        ) revert ProgramNotReady();
        started = true;
        active = true;
        emit ProgramActivated(address(this).balance, recipients.length);
    }

    function pause() external onlyOwner {
        if (!active || closed) revert ProgramInactive();
        active = false;
        emit ProgramPaused(msg.sender);
    }

    function resume() external onlyOwner {
        if (!started || active || closed || totalPaid >= payoutCap) revert ProgramInactive();
        if (address(this).balance < payoutCap - totalPaid) revert InsufficientPool();
        active = true;
        emit ProgramResumed(msg.sender);
    }

    function closeProgram() external onlyOwner {
        if (closed) revert ProgramInactive();
        active = false;
        closed = true;
        closeRequestedAt = uint64(block.timestamp);
        emit ProgramClosed(msg.sender, block.timestamp + CLOSE_DELAY);
    }

    function withdrawUnusedFunds() external onlyOwner nonReentrant {
        if (!closed || block.timestamp < uint256(closeRequestedAt) + CLOSE_DELAY) {
            revert CloseDelayNotElapsed();
        }
        uint256 amount = address(this).balance;
        if (amount == 0) revert InsufficientPool();
        (bool success,) = payable(owner).call{value: amount}("");
        if (!success) revert TransferFailed();
        emit UnusedFundsWithdrawn(owner, amount);
    }

    function payoutNext(uint256 requestedAmount)
        external
        onlyWorker
        nonReentrant
        returns (address recipient, uint256 amount)
    {
        if (!active || closed) revert ProgramInactive();
        if (block.number <= lastPayoutBlock) revert PayoutAlreadyMadeThisBlock();
        if (requestedAmount < MIN_PAYOUT || requestedAmount > MAX_PAYOUT) revert InvalidPayout();

        uint256 recipientIndex;
        (recipient, recipientIndex) = _nextEligibleRecipient();

        uint256 walletRemaining = walletCap - paidToRecipient[recipient];
        uint256 poolRemaining = payoutCap - totalPaid;
        amount = requestedAmount;
        if (amount > walletRemaining) amount = walletRemaining;
        if (amount > poolRemaining) amount = poolRemaining;
        if (amount < MIN_PAYOUT || address(this).balance < amount) revert InsufficientPool();

        lastPayoutBlock = block.number;
        nextRecipientIndex = (recipientIndex + 1) % recipients.length;
        totalPaid += amount;
        paidToRecipient[recipient] += amount;

        if (paidToRecipient[recipient] == walletCap) remainingRecipientCount--;

        (bool success,) = payable(recipient).call{value: amount}("");
        if (!success) revert TransferFailed();

        emit RewardPaid(
            recipient,
            amount,
            paidToRecipient[recipient],
            totalPaid,
            block.number,
            recipientIndex
        );

        if (totalPaid == payoutCap || remainingRecipientCount == 0) active = false;
    }

    function _fund() private {
        if (msg.sender != owner || started || closed || msg.value == 0) revert ProgramNotReady();
        if (address(this).balance > payoutCap) revert InsufficientPool();
        emit ProgramFunded(msg.sender, msg.value, address(this).balance);
    }

    function _nextEligibleRecipient() private view returns (address recipient, uint256 index) {
        uint256 count = recipients.length;
        uint256 start = nextRecipientIndex;
        for (uint256 offset = 0; offset < count; offset++) {
            index = (start + offset) % count;
            recipient = recipients[index];
            if (paidToRecipient[recipient] < walletCap) return (recipient, index);
        }
        revert NoEligibleRecipient();
    }
}
