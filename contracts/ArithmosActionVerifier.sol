// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

interface IUserActionAuthorizer {
    function verifyAction(address account, bytes32 actionHash, bytes calldata authorization)
        external
        view
        returns (bool);
}

/// @notice Verifies wallet authorization and a short-lived off-chain permit
/// for an ML-DSA proof that was checked by the isolated action-auth service.
/// @dev ML-DSA-87 verification is intentionally not reimplemented in Solidity:
/// Arithmos has no ML-DSA EVM precompile. The action-auth signer attests that it
/// verified the registered public key and proof. This contract independently
/// checks the EOA signature, key registration, proof commitment, chain/domain,
/// expiry, and service signature. The signer key is a security trust boundary.
contract ArithmosActionVerifier is IUserActionAuthorizer {
    uint256 public constant ARITHMOS_CHAIN_ID = 7_777_002;
    uint64 public constant MAX_ACTION_PERMIT_TTL = 120;
    uint64 public constant MAX_KEY_REGISTRATION_TTL = 300;

    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant NAME_HASH = keccak256("Arithmos Action Verifier");
    bytes32 private constant VERSION_HASH = keccak256("1");
    bytes32 private constant REGISTER_KEY_TYPEHASH = keccak256(
        "RegisterMLDSAKey(address account,bytes32 publicKeyHash,uint256 nonce,uint256 deadline)"
    );
    bytes32 private constant ACTION_AUTHORIZATION_TYPEHASH = keccak256(
        "ActionAuthorization(address account,bytes32 actionHash,bytes32 publicKeyHash,bytes32 proofHash,uint64 validUntil)"
    );
    uint256 private constant SECP256K1N_HALF =
        0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;

    address public owner;
    address public pendingOwner;
    address public authorizedSigner;
    mapping(address account => bytes32 publicKeyHash) public registeredKeyHash;
    mapping(address account => uint256 nonce) public keyNonces;

    error Unauthorized();
    error InvalidConfiguration();
    error InvalidKeyHash();
    error ExpiredRegistration();
    error InvalidSignature();

    event PublicKeyRegistered(address indexed account, bytes32 indexed publicKeyHash, uint256 nonce);
    event AuthorizedSignerUpdated(address indexed previousSigner, address indexed newSigner);
    event OwnershipTransferStarted(address indexed owner, address indexed pendingOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    constructor(address initialOwner, address initialAuthorizedSigner) {
        if (
            block.chainid != ARITHMOS_CHAIN_ID
                || initialOwner == address(0)
                || initialAuthorizedSigner == address(0)
        ) revert InvalidConfiguration();
        owner = initialOwner;
        authorizedSigner = initialAuthorizedSigner;
        emit OwnershipTransferred(address(0), initialOwner);
        emit AuthorizedSignerUpdated(address(0), initialAuthorizedSigner);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert Unauthorized();
        _;
    }

    function domainSeparator() public view returns (bytes32) {
        return keccak256(
            abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, address(this))
        );
    }

    /// @notice Registers or rotates a user's ML-DSA public key commitment.
    /// @dev A relayer may submit this transaction. The EOA signs the exact
    /// account, key hash, nonce, deadline, chain and verifier address.
    function registerPublicKey(
        address account,
        bytes32 publicKeyHash,
        uint256 deadline,
        bytes calldata signature
    ) external {
        if (account == address(0)) revert InvalidConfiguration();
        if (publicKeyHash == bytes32(0)) revert InvalidKeyHash();
        if (
            deadline < block.timestamp
                || deadline > block.timestamp + MAX_KEY_REGISTRATION_TTL
        ) revert ExpiredRegistration();

        uint256 nonce = keyNonces[account];
        bytes32 structHash = keccak256(
            abi.encode(REGISTER_KEY_TYPEHASH, account, publicKeyHash, nonce, deadline)
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", domainSeparator(), structHash));
        if (_recover(digest, signature) != account) revert InvalidSignature();

        keyNonces[account] = nonce + 1;
        registeredKeyHash[account] = publicKeyHash;
        emit PublicKeyRegistered(account, publicKeyHash, nonce);
    }

    /// @notice Returns whether a complete wallet signature and auth-service
    /// permit authorize this exact action and verified ML-DSA proof.
    /// @dev authorization ABI:
    /// (bytes32 publicKeyHash, bytes32 proofHash, uint64 validUntil,
    ///  bytes walletSignature, bytes servicePermitSignature)
    function verifyAction(address account, bytes32 actionHash, bytes calldata authorization)
        external
        view
        override
        returns (bool)
    {
        if (account == address(0) || actionHash == bytes32(0)) return false;
        (
            bytes32 publicKeyHash,
            bytes32 proofHash,
            uint64 validUntil,
            bytes memory walletSignature,
            bytes memory servicePermitSignature
        ) = abi.decode(authorization, (bytes32, bytes32, uint64, bytes, bytes));

        if (registeredKeyHash[account] == bytes32(0) || publicKeyHash != registeredKeyHash[account]) {
            return false;
        }
        if (
            proofHash == bytes32(0)
                || validUntil < block.timestamp
                || validUntil > block.timestamp + MAX_ACTION_PERMIT_TTL
        ) return false;

        bytes32 structHash = keccak256(
            abi.encode(
                ACTION_AUTHORIZATION_TYPEHASH,
                account,
                actionHash,
                publicKeyHash,
                proofHash,
                validUntil
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", domainSeparator(), structHash));
        return _recover(digest, walletSignature) == account
            && _recover(digest, servicePermitSignature) == authorizedSigner;
    }

    function setAuthorizedSigner(address newSigner) external onlyOwner {
        if (newSigner == address(0)) revert InvalidConfiguration();
        address previousSigner = authorizedSigner;
        authorizedSigner = newSigner;
        emit AuthorizedSignerUpdated(previousSigner, newSigner);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert InvalidConfiguration();
        pendingOwner = newOwner;
        emit OwnershipTransferStarted(owner, newOwner);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert Unauthorized();
        address previousOwner = owner;
        owner = msg.sender;
        pendingOwner = address(0);
        emit OwnershipTransferred(previousOwner, msg.sender);
    }

    function _recover(bytes32 digest, bytes memory signature) private pure returns (address signer) {
        if (signature.length != 65) return address(0);
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly ("memory-safe") {
            r := mload(add(signature, 0x20))
            s := mload(add(signature, 0x40))
            v := byte(0, mload(add(signature, 0x60)))
        }
        if (uint256(s) > SECP256K1N_HALF || (v != 27 && v != 28)) return address(0);
        signer = ecrecover(digest, v, r, s);
    }
}
