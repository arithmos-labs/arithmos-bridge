// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

/// @notice Relayer-sponsored, one-time native ARITHM gas claim for EOAs.
/// @dev Fund the contract with the exact approved claim budget. There is no
/// owner withdrawal path; the hard claim ceiling bounds total liability.
contract ArithmosNativeFaucet {
    uint256 public constant ARITHMOS_CHAIN_ID = 7_777_002;
    uint256 public constant CLAIM_AMOUNT = 10 ether;

    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant NAME_HASH = keccak256("Arithmos Native Faucet");
    bytes32 private constant VERSION_HASH = keccak256("1");
    bytes32 private constant CLAIM_TYPEHASH =
        keccak256("FaucetClaim(address account,uint256 deadline)");
    uint256 private constant SECP256K1N_HALF =
        0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;

    address public immutable owner;
    address public immutable relayer;
    uint256 public immutable maxClaims;
    uint256 public totalClaims;
    bool public paused;
    uint256 private entered;
    mapping(address account => bool claimed) public hasClaimed;

    error Unauthorized();
    error InvalidConfiguration();
    error InvalidClaim();
    error ExpiredSignature();
    error InvalidSignature();
    error FaucetPaused();
    error FaucetEmpty();
    error ReentrantCall();
    error TransferFailed();

    event Claimed(address indexed account, address indexed relayer, uint256 amount);
    event PauseChanged(bool paused);

    constructor(address owner_, address relayer_, uint256 maxClaims_) {
        if (
            block.chainid != ARITHMOS_CHAIN_ID || owner_ == address(0)
                || relayer_ == address(0) || maxClaims_ == 0
        ) revert InvalidConfiguration();
        owner = owner_;
        relayer = relayer_;
        maxClaims = maxClaims_;
    }

    modifier nonReentrant() {
        if (entered != 0) revert ReentrantCall();
        entered = 1;
        _;
        entered = 0;
    }

    receive() external payable {}

    function domainSeparator() public view returns (bytes32) {
        return keccak256(
            abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, address(this))
        );
    }

    function claim(address account, uint256 deadline, bytes calldata signature)
        external
        nonReentrant
    {
        if (msg.sender != relayer) revert Unauthorized();
        if (paused) revert FaucetPaused();
        if (
            account == address(0) || account.code.length != 0 || hasClaimed[account]
                || totalClaims >= maxClaims
        ) revert InvalidClaim();
        if (deadline < block.timestamp) revert ExpiredSignature();

        bytes32 structHash = keccak256(abi.encode(CLAIM_TYPEHASH, account, deadline));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", domainSeparator(), structHash));
        if (_recover(digest, signature) != account) revert InvalidSignature();
        if (address(this).balance < CLAIM_AMOUNT) revert FaucetEmpty();

        hasClaimed[account] = true;
        totalClaims += 1;
        (bool success,) = payable(account).call{value: CLAIM_AMOUNT}("");
        if (!success) revert TransferFailed();
        emit Claimed(account, msg.sender, CLAIM_AMOUNT);
    }

    function setPaused(bool nextPaused) external {
        if (msg.sender != owner) revert Unauthorized();
        paused = nextPaused;
        emit PauseChanged(nextPaused);
    }

    function _recover(bytes32 digest, bytes calldata signature) private pure returns (address signer) {
        if (signature.length != 65) revert InvalidSignature();
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := calldataload(signature.offset)
            s := calldataload(add(signature.offset, 32))
            v := byte(0, calldataload(add(signature.offset, 64)))
        }
        if (uint256(s) > SECP256K1N_HALF || (v != 27 && v != 28)) revert InvalidSignature();
        signer = ecrecover(digest, v, r, s);
        if (signer == address(0)) revert InvalidSignature();
    }
}
