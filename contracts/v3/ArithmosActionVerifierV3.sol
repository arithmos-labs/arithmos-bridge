// SPDX-License-Identifier: BUSL-1.1
//
//            ________________________________
//           |  ____________________________  |
//           | |                            | |
//           | |           .-""-.           | |
//           | |          / .--. \          | |
//           | |         | |    | |         | |
//           | |       .-'-'----'-'-.       | |
//           | |       |     __     |       | |
//           | |       |    (  )    |       | |
//           | |       |     ||     |       | |
//           | |       '------------'       | |
//           | |                            | |
//           | |  ARITHMOS  ·  POST-QUANTUM | |
//           | |____________________________| |
//           |________________________________|
//                  \____________________/
//             ______________||______________
//            | [][][][][][][][][][][][][][] |
//            | [][][][][][][][][][][][][][] |
//            |______________________________|
//
//  Arithmos Markets - Action Verifier V3 (ownerless)
//  Post-quantum authorization for every Ledger action.
//  No owner. No emergency withdrawal. No pause. No signer rotation.
//
//  Website   https://arithmos.fun
//  Markets   https://markets.arithmos.fun
//  Network   https://network.arithmos.fun
//  GitHub    https://github.com/arithmos-labs
//  X         https://x.com/Arithmosfun
//
//  License   Business Source License 1.1, see contracts/v3/LICENSE.
//            Becomes GPL-3.0-or-later on 2028-12-18.
pragma solidity ^0.8.30;

interface IUserActionAuthorizerForVerifierV3 {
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
/// Version 3 is ownerless: the service signer is fixed at deployment. A stolen
/// service key alone cannot move funds, because every action also needs the
/// owner's own wallet signature.
contract ArithmosActionVerifierV3 is IUserActionAuthorizerForVerifierV3 {
    string public constant ARITHMOS_ABOUT =
        "Arithmos Action Verifier V3. No dev keys: no owner, no admin, no emergency withdrawal, no pause, no upgrade. The code is final. Every Ledger action needs the owner's ML-DSA-87 post-quantum signature plus their wallet signature, checked here for the exact action.";
    string public constant ARITHMOS_GITHUB = "https://github.com/arithmos-labs";
    string public constant ARITHMOS_MARKETS = "https://markets.arithmos.fun";
    string public constant ARITHMOS_NETWORK = "https://network.arithmos.fun";
    string public constant ARITHMOS_WEBSITE = "https://arithmos.fun";
    string public constant ARITHMOS_X = "https://x.com/Arithmosfun";

    uint256 public immutable ARITHMOS_CHAIN_ID;
    uint64 public constant MAX_ACTION_PERMIT_TTL = 120;
    uint64 public constant MAX_KEY_REGISTRATION_TTL = 300;

    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant NAME_HASH = keccak256("Arithmos Action Verifier");
    bytes32 private constant VERSION_HASH = keccak256("3");
    bytes32 private constant REGISTER_KEY_TYPEHASH = keccak256(
        "RegisterMLDSAKey(address account,bytes32 publicKeyHash,uint256 nonce,uint256 deadline)"
    );
    bytes32 private constant ACTION_AUTHORIZATION_TYPEHASH = keccak256(
        "ActionAuthorization(address account,bytes32 actionHash,bytes32 publicKeyHash,bytes32 proofHash,uint64 validUntil)"
    );
    uint256 private constant SECP256K1N_HALF =
        0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;

    address public immutable authorizedSigner;
    mapping(address account => bytes32 publicKeyHash) public registeredKeyHash;
    mapping(address account => uint256 nonce) public keyNonces;

    error InvalidConfiguration();
    error InvalidKeyHash();
    error ExpiredRegistration();
    error InvalidSignature();

    event PublicKeyRegistered(address indexed account, bytes32 indexed publicKeyHash, uint256 nonce);

    constructor(uint256 arithmosChainId, address serviceSigner) {
        if (arithmosChainId == 0 || block.chainid != arithmosChainId || serviceSigner == address(0)) {
            revert InvalidConfiguration();
        }
        ARITHMOS_CHAIN_ID = arithmosChainId;
        authorizedSigner = serviceSigner;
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
