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
//  Arithmos Markets - Ledger Factory V3 (ownerless)
//  One post-quantum Ledger per wallet on Arithmos.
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

interface IUserActionAuthorizerV3 {
    /// @notice Must validate the owner wallet signature, password permit,
    /// and any required ML-DSA proof for this exact action hash.
    function verifyAction(address account, bytes32 actionHash, bytes calldata authorization)
        external
        view
        returns (bool);
}

interface IUserVaultRegistryForVaultV3 {
    function isUserVault(address account) external view returns (bool);
    function isAuthorizedVault(address account) external view returns (bool);
}

interface IMarketTokenRegistryV3 {
    function isMarketToken(address token) external view returns (bool);
}

interface IMarketTokenTransferV3 {
    function transfer(address recipient, uint256 amount) external returns (bool);
    function marketId() external view returns (bytes32);
    function balanceOf(address account) external view returns (uint256);
}

/// @notice Holds a user's Arithmos market tokens at a contract address.
/// @dev It deliberately has no direct EOA withdrawal path. Every outgoing
/// transfer needs the owner's wallet signature and ML-DSA authorization through
/// the action verifier. Version 3 has no emergency sweep: no other address can
/// ever move tokens out of a user's vault.
contract ArithmosUserVaultV3 {
    string public constant ARITHMOS_ABOUT =
        "Arithmos Ledger V3. No dev keys: no owner, no admin, no emergency withdrawal, no pause, no upgrade. The code is final. This Ledger moves tokens only with the owner's ML-DSA-87 post-quantum signature plus their wallet signature. No one else, including the developers, can move them.";
    string public constant ARITHMOS_GITHUB = "https://github.com/arithmos-labs";
    string public constant ARITHMOS_MARKETS = "https://markets.arithmos.fun";
    string public constant ARITHMOS_NETWORK = "https://network.arithmos.fun";
    string public constant ARITHMOS_WEBSITE = "https://arithmos.fun";
    string public constant ARITHMOS_X = "https://x.com/Arithmosfun";

    bytes32 private constant TRANSFER_TYPEHASH = keccak256(
        "TransferToVault(address owner,address vault,address token,address recipientVault,uint256 amount,uint256 nonce,uint256 deadline,uint256 chainId)"
    );
    bytes32 private constant UNSHIELD_TYPEHASH = keccak256(
        "Unshield(address owner,address vault,address token,bytes32 marketId,address sourceRecipient,uint256 grossAmount,uint256 nonce,uint256 deadline,uint256 chainId)"
    );

    address public immutable owner;
    address public immutable factory;
    uint256 public actionNonce;
    uint256 private entered;

    error InvalidConfiguration();
    error AuthorizationUnavailable();
    error InvalidAuthorization();
    error InvalidRecipientVault();
    error InvalidMarketToken();
    error ExpiredAction();
    error ZeroAmount();
    error TokenTransferFailed();
    error ReentrantCall();
    error Unauthorized();

    event MarketTokenTransferred(
        address indexed owner,
        address indexed token,
        address indexed recipientVault,
        uint256 amount,
        uint256 nonce,
        bytes32 actionHash
    );
    event MarketTokenUnshieldInitiated(
        address indexed owner,
        address indexed token,
        address indexed sourceRecipient,
        uint256 grossAmount,
        uint256 feeAmount,
        uint256 netAmount,
        uint256 nonce,
        bytes32 requestId
    );
    constructor(address owner_, address factory_) {
        if (owner_ == address(0) || factory_ == address(0)) revert InvalidConfiguration();
        owner = owner_;
        factory = factory_;
    }

    modifier nonReentrant() {
        if (entered != 0) revert ReentrantCall();
        entered = 1;
        _;
        entered = 0;
    }

    /// @notice Hash displayed/signed by the client for a vault-to-vault send.
    function transferActionHash(
        address token,
        address recipientVault,
        uint256 amount,
        uint256 nonce,
        uint256 deadline
    ) public view returns (bytes32) {
        return keccak256(
            abi.encode(
                TRANSFER_TYPEHASH,
                owner,
                address(this),
                token,
                recipientVault,
                amount,
                nonce,
                deadline,
                block.chainid
            )
        );
    }

    function unshieldActionHash(
        address token,
        address sourceRecipient,
        uint256 grossAmount,
        uint256 nonce,
        uint256 deadline
    ) public view returns (bytes32) {
        return keccak256(
            abi.encode(
                UNSHIELD_TYPEHASH,
                owner,
                address(this),
                token,
                IMarketTokenTransferV3(token).marketId(),
                sourceRecipient,
                grossAmount,
                nonce,
                deadline,
                block.chainid
            )
        );
    }

    /// @notice Moves a market token to another registered user's vault.
    /// @dev A relayer may submit the transaction. The authorizer must validate
    /// the owner-bound authorization and bind it to this exact transfer.
    function transferMarketToken(
        address token,
        address recipientVault,
        uint256 amount,
        uint256 deadline,
        bytes calldata authorization
    ) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        if (deadline < block.timestamp) revert ExpiredAction();

        IUserVaultRegistryForVaultV3 registry = IUserVaultRegistryForVaultV3(factory);
        if (!registry.isUserVault(recipientVault) || recipientVault == address(this)) {
            revert InvalidRecipientVault();
        }
        address tokenFactory = IArithmosUserVaultFactoryViewV3(factory).marketTokenFactory();
        if (tokenFactory == address(0) || !IMarketTokenRegistryV3(tokenFactory).isMarketToken(token)) {
            revert InvalidMarketToken();
        }

        uint256 nonce = actionNonce;
        bytes32 actionHash = transferActionHash(token, recipientVault, amount, nonce, deadline);
        actionNonce = nonce + 1;

        address verifier = IArithmosUserVaultFactoryViewV3(factory).actionVerifier();
        if (verifier == address(0)) revert AuthorizationUnavailable();
        if (!IUserActionAuthorizerV3(verifier).verifyAction(owner, actionHash, authorization)) {
            revert InvalidAuthorization();
        }
        if (!IMarketTokenTransferV3(token).transfer(recipientVault, amount)) revert TokenTransferFailed();

        emit MarketTokenTransferred(owner, token, recipientVault, amount, nonce, actionHash);
    }

    /// @notice Starts a market-token Unshield to a Robinhood EOA. The action
    /// verifier must check the wallet signature, password permit, and ML-DSA
    /// proof before tokens leave this vault.
    function requestUnshield(
        address token,
        uint256 grossAmount,
        address sourceRecipient,
        uint256 deadline,
        bytes calldata authorization
    ) external nonReentrant returns (bytes32 requestId) {
        if (grossAmount == 0 || sourceRecipient == address(0)) revert ZeroAmount();
        if (deadline < block.timestamp) revert ExpiredAction();

        address tokenFactory = IArithmosUserVaultFactoryViewV3(factory).marketTokenFactory();
        if (tokenFactory == address(0) || !IMarketTokenRegistryV3(tokenFactory).isMarketToken(token)) {
            revert InvalidMarketToken();
        }
        address bridgeGateway = IMarketTokenFactoryGatewayViewV3(tokenFactory).bridgeIssuer();
        if (bridgeGateway == address(0)) revert AuthorizationUnavailable();
        address reserve = IMarketBridgeGatewayViewV3(bridgeGateway).feeBurnReserve();
        if (reserve == address(0)) revert AuthorizationUnavailable();

        uint256 nonce = actionNonce;
        bytes32 marketId = IMarketTokenTransferV3(token).marketId();
        bytes32 actionHash = unshieldActionHash(token, sourceRecipient, grossAmount, nonce, deadline);
        actionNonce = nonce + 1;

        address verifier = IArithmosUserVaultFactoryViewV3(factory).actionVerifier();
        if (verifier == address(0)) revert AuthorizationUnavailable();
        if (!IUserActionAuthorizerV3(verifier).verifyAction(owner, actionHash, authorization)) {
            revert InvalidAuthorization();
        }

        uint256 feeAmount = grossAmount / 100;
        uint256 netAmount = grossAmount - feeAmount;
        if (netAmount == 0) revert ZeroAmount();
        if (!IMarketTokenTransferV3(token).transfer(bridgeGateway, netAmount)) revert TokenTransferFailed();
        if (feeAmount != 0 && !IMarketTokenTransferV3(token).transfer(reserve, feeAmount)) {
            revert TokenTransferFailed();
        }
        requestId = IMarketBridgeGatewayViewV3(bridgeGateway).requestUnshield(
            address(this),
            owner,
            marketId,
            token,
            sourceRecipient,
            grossAmount,
            feeAmount,
            netAmount,
            nonce,
            deadline
        );
        emit MarketTokenUnshieldInitiated(
            owner,
            token,
            sourceRecipient,
            grossAmount,
            feeAmount,
            netAmount,
            nonce,
            requestId
        );
    }

    /// @dev Native ARITHM sent here could never leave, so it is refused.
    receive() external payable {
        revert InvalidConfiguration();
    }
}

interface IArithmosUserVaultFactoryViewV3 {
    function actionVerifier() external view returns (address);
    function marketTokenFactory() external view returns (address);
}

interface IMarketTokenFactoryGatewayViewV3 {
    function bridgeIssuer() external view returns (address);
}

interface IMarketBridgeGatewayViewV3 {
    function feeBurnReserve() external view returns (address);
    function requestUnshield(
        address userVault,
        address owner,
        bytes32 marketId,
        address token,
        address sourceRecipient,
        uint256 grossAmount,
        uint256 feeAmount,
        uint256 netAmount,
        uint256 nonce,
        uint256 deadline
    ) external returns (bytes32 requestId);
}

/// @notice Deploys exactly one ArithmosUserVaultV3 for each owner EOA.
/// @dev Creation is EIP-712 signed by the owner and relayed by the address
/// included in that signature, allowing the relayer to pay ARITHM gas.
/// Version 3 is ownerless: the deployer wires the action verifier, token
/// factory and system vaults once with initialize, and nothing can change after.
contract ArithmosUserVaultFactoryV3 {
    string public constant ARITHMOS_ABOUT =
        "Arithmos Ledger Factory V3. No dev keys: no owner, no admin, no emergency withdrawal, no pause, no upgrade. The code is final. Each Ledger moves tokens only with the owner's ML-DSA-87 post-quantum signature plus their wallet signature. No one else, including the developers, can move them.";
    string public constant ARITHMOS_GITHUB = "https://github.com/arithmos-labs";
    string public constant ARITHMOS_MARKETS = "https://markets.arithmos.fun";
    string public constant ARITHMOS_NETWORK = "https://network.arithmos.fun";
    string public constant ARITHMOS_WEBSITE = "https://arithmos.fun";
    string public constant ARITHMOS_X = "https://x.com/Arithmosfun";

    uint256 public immutable ARITHMOS_CHAIN_ID;

    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant NAME_HASH = keccak256("Arithmos User Vault Factory");
    bytes32 private constant VERSION_HASH = keccak256("3");
    bytes32 private constant CREATE_VAULT_TYPEHASH =
        keccak256("CreateVault(address owner,address relayer,uint256 nonce,uint256 deadline)");
    uint256 private constant SECP256K1N_HALF =
        0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;

    address public immutable initializer;
    bool public initialized;
    address public actionVerifier;
    address public marketTokenFactory;
    mapping(address account => address vault) public vaultOf;
    mapping(address vault => address account) public ownerOfVault;
    mapping(address account => uint256 nonce) public nonces;
    mapping(address account => bool registered) public isUserVault;
    mapping(address account => bool registered) public isSystemVault;

    error Unauthorized();
    error InvalidConfiguration();
    error InvalidSignature();
    error ExpiredRequest();
    error VaultAlreadyExists();
    error VaultNotDeployed();
    error ModuleAlreadySet();

    event VaultCreated(address indexed account, address indexed vault, address indexed relayer);
    event Initialized(address indexed actionVerifier, address indexed marketTokenFactory, address[] systemVaults);

    constructor(uint256 arithmosChainId) {
        if (arithmosChainId == 0 || block.chainid != arithmosChainId) revert InvalidConfiguration();
        ARITHMOS_CHAIN_ID = arithmosChainId;
        initializer = msg.sender;
    }

    /// @notice One-time wiring by the deployer: the action verifier, the market
    /// token factory and the protocol vaults (gateway, backing vault, fee
    /// reserve) that may hold market tokens. After this call nothing in the
    /// factory can change and the deployer has no power.
    function initialize(address verifier, address tokenFactory, address[] calldata systemVaults) external {
        if (msg.sender != initializer) revert Unauthorized();
        if (initialized) revert ModuleAlreadySet();
        if (
            verifier == address(0) || verifier.code.length == 0 || tokenFactory == address(0)
                || tokenFactory.code.length == 0 || systemVaults.length == 0
        ) revert InvalidConfiguration();
        for (uint256 i = 0; i < systemVaults.length; i++) {
            address vault = systemVaults[i];
            if (vault == address(0) || vault.code.length == 0 || isSystemVault[vault]) revert InvalidConfiguration();
            isSystemVault[vault] = true;
        }
        actionVerifier = verifier;
        marketTokenFactory = tokenFactory;
        initialized = true;
        emit Initialized(verifier, tokenFactory, systemVaults);
    }

    function isAuthorizedVault(address account) external view returns (bool) {
        return isUserVault[account] || isSystemVault[account];
    }

    function domainSeparator() public view returns (bytes32) {
        return keccak256(
            abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, address(this))
        );
    }

    function createVault(address account, address relayer, uint256 deadline, bytes calldata signature)
        external
        returns (address vault)
    {
        if (account == address(0) || relayer == address(0)) {
            revert InvalidConfiguration();
        }
        if (msg.sender != relayer) revert Unauthorized();
        if (block.timestamp > deadline) revert ExpiredRequest();
        if (vaultOf[account] != address(0)) revert VaultAlreadyExists();

        uint256 nonce = nonces[account];
        bytes32 structHash = keccak256(
            abi.encode(CREATE_VAULT_TYPEHASH, account, relayer, nonce, deadline)
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", domainSeparator(), structHash));
        if (_recover(digest, signature) != account) revert InvalidSignature();
        nonces[account] = nonce + 1;

        bytes32 salt = keccak256(abi.encode(account));
        vault = address(new ArithmosUserVaultV3{salt: salt}(account, address(this)));
        if (vault.code.length == 0) revert VaultNotDeployed();

        vaultOf[account] = vault;
        ownerOfVault[vault] = account;
        isUserVault[vault] = true;
        emit VaultCreated(account, vault, relayer);
    }

    function predictVaultAddress(address account) external view returns (address predicted) {
        if (account == address(0)) revert InvalidConfiguration();
        bytes32 salt = keccak256(abi.encode(account));
        bytes32 initCodeHash = keccak256(
            abi.encodePacked(
                type(ArithmosUserVaultV3).creationCode,
                abi.encode(account, address(this))
            )
        );
        predicted = address(
            uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), salt, initCodeHash))))
        );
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
