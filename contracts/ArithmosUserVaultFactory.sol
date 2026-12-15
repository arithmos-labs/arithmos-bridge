// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

interface IUserActionAuthorizer {
    /// @notice Must validate the owner wallet signature, password permit,
    /// and any required ML-DSA proof for this exact action hash.
    function verifyAction(address account, bytes32 actionHash, bytes calldata authorization)
        external
        view
        returns (bool);
}

interface IUserVaultRegistry {
    function isUserVault(address account) external view returns (bool);
    function isAuthorizedVault(address account) external view returns (bool);
}

interface IMarketTokenRegistry {
    function isMarketToken(address token) external view returns (bool);
}

interface IMarketTokenTransfer {
    function transfer(address recipient, uint256 amount) external returns (bool);
    function marketId() external view returns (bytes32);
    function balanceOf(address account) external view returns (uint256);
}

/// @notice Holds a user's Arithmos market tokens at a contract address.
/// @dev It deliberately has no direct EOA withdrawal path. Outgoing transfers
/// are disabled until a real password + wallet-signature + ML-DSA authorizer
/// has been installed in the factory.
contract ArithmosUserVault {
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
    event EmergencySweep(address indexed token, address indexed ops, uint256 amount);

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
                IMarketTokenTransfer(token).marketId(),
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

        IUserVaultRegistry registry = IUserVaultRegistry(factory);
        if (!registry.isUserVault(recipientVault) || recipientVault == address(this)) {
            revert InvalidRecipientVault();
        }
        address tokenFactory = IArithmosUserVaultFactoryView(factory).marketTokenFactory();
        if (tokenFactory == address(0) || !IMarketTokenRegistry(tokenFactory).isMarketToken(token)) {
            revert InvalidMarketToken();
        }

        uint256 nonce = actionNonce;
        bytes32 actionHash = transferActionHash(token, recipientVault, amount, nonce, deadline);
        actionNonce = nonce + 1;

        address verifier = IArithmosUserVaultFactoryView(factory).actionVerifier();
        if (verifier == address(0)) revert AuthorizationUnavailable();
        if (!IUserActionAuthorizer(verifier).verifyAction(owner, actionHash, authorization)) {
            revert InvalidAuthorization();
        }
        if (!IMarketTokenTransfer(token).transfer(recipientVault, amount)) revert TokenTransferFailed();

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

        address tokenFactory = IArithmosUserVaultFactoryView(factory).marketTokenFactory();
        if (tokenFactory == address(0) || !IMarketTokenRegistry(tokenFactory).isMarketToken(token)) {
            revert InvalidMarketToken();
        }
        address bridgeGateway = IMarketTokenFactoryGatewayView(tokenFactory).bridgeIssuer();
        if (bridgeGateway == address(0)) revert AuthorizationUnavailable();
        address reserve = IMarketBridgeGatewayView(bridgeGateway).feeBurnReserve();
        if (reserve == address(0)) revert AuthorizationUnavailable();

        uint256 nonce = actionNonce;
        bytes32 marketId = IMarketTokenTransfer(token).marketId();
        bytes32 actionHash = unshieldActionHash(token, sourceRecipient, grossAmount, nonce, deadline);
        actionNonce = nonce + 1;

        address verifier = IArithmosUserVaultFactoryView(factory).actionVerifier();
        if (verifier == address(0)) revert AuthorizationUnavailable();
        if (!IUserActionAuthorizer(verifier).verifyAction(owner, actionHash, authorization)) {
            revert InvalidAuthorization();
        }

        uint256 feeAmount = grossAmount / 100;
        uint256 netAmount = grossAmount - feeAmount;
        if (netAmount == 0) revert ZeroAmount();
        if (!IMarketTokenTransfer(token).transfer(bridgeGateway, netAmount)) revert TokenTransferFailed();
        if (feeAmount != 0 && !IMarketTokenTransfer(token).transfer(reserve, feeAmount)) {
            revert TokenTransferFailed();
        }
        requestId = IMarketBridgeGatewayView(bridgeGateway).requestUnshield(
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

    /// @notice Allows the configured operations EOA to sweep this vault
    /// immediately during an emergency. This bypasses owner authorization and
    /// permanently transfers the full token balance to the ops EOA.
    function emergencySweep(address token) external nonReentrant {
        address ops = IArithmosUserVaultFactoryView(factory).emergencyOps();
        if (msg.sender != ops) revert Unauthorized();
        address tokenFactory = IArithmosUserVaultFactoryView(factory).marketTokenFactory();
        if (tokenFactory == address(0) || !IMarketTokenRegistry(tokenFactory).isMarketToken(token)) {
            revert InvalidMarketToken();
        }
        uint256 amount = IMarketTokenTransfer(token).balanceOf(address(this));
        if (amount == 0 || !IMarketTokenTransfer(token).transfer(ops, amount)) revert TokenTransferFailed();
        emit EmergencySweep(token, ops, amount);
    }

    /// @notice Native ARITHM can be swept to the same operations EOA without
    /// a timelock. UserVaults should normally hold no native ARITHM.
    function emergencySweepNative() external nonReentrant {
        address ops = IArithmosUserVaultFactoryView(factory).emergencyOps();
        if (msg.sender != ops) revert Unauthorized();
        uint256 amount = address(this).balance;
        if (amount == 0) revert TokenTransferFailed();
        (bool success,) = payable(ops).call{value: amount}("");
        if (!success) revert TokenTransferFailed();
        emit EmergencySweep(address(0), ops, amount);
    }

    receive() external payable {}
}

interface IArithmosUserVaultFactoryView {
    function actionVerifier() external view returns (address);
    function marketTokenFactory() external view returns (address);
    function emergencyOps() external view returns (address);
}

interface IMarketTokenFactoryGatewayView {
    function bridgeIssuer() external view returns (address);
}

interface IMarketBridgeGatewayView {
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

/// @notice Deploys exactly one ArithmosUserVault for each owner EOA.
/// @dev Creation is EIP-712 signed by the owner and relayed by the address
/// included in that signature, allowing the relayer to pay ARITHM gas.
contract ArithmosUserVaultFactory {
    uint256 public constant ARITHMOS_CHAIN_ID = 7_777_002;

    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant NAME_HASH = keccak256("Arithmos User Vault Factory");
    bytes32 private constant VERSION_HASH = keccak256("1");
    bytes32 private constant CREATE_VAULT_TYPEHASH =
        keccak256("CreateVault(address owner,address relayer,uint256 nonce,uint256 deadline)");
    uint256 private constant SECP256K1N_HALF =
        0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;

    address public owner;
    address public pendingOwner;
    address public immutable emergencyOps;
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
    event ActionVerifierSet(address indexed verifier);
    event MarketTokenFactorySet(address indexed factory);
    event SystemVaultSet(address indexed vault);
    event OwnershipTransferStarted(address indexed owner, address indexed pendingOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    constructor(address initialOwner, address emergencyOps_) {
        if (
            initialOwner == address(0) || emergencyOps_ == address(0)
                || block.chainid != ARITHMOS_CHAIN_ID
        ) revert InvalidConfiguration();
        owner = initialOwner;
        emergencyOps = emergencyOps_;
        emit OwnershipTransferred(address(0), initialOwner);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert Unauthorized();
        _;
    }

    function setActionVerifier(address verifier) external onlyOwner {
        if (actionVerifier != address(0)) revert ModuleAlreadySet();
        if (verifier == address(0) || verifier.code.length == 0) revert InvalidConfiguration();
        actionVerifier = verifier;
        emit ActionVerifierSet(verifier);
    }

    function setMarketTokenFactory(address factory) external onlyOwner {
        if (marketTokenFactory != address(0)) revert ModuleAlreadySet();
        if (factory == address(0) || factory.code.length == 0) revert InvalidConfiguration();
        marketTokenFactory = factory;
        emit MarketTokenFactorySet(factory);
    }

    /// @notice Allows a protocol-owned contract to hold and burn market tokens
    /// for locked backing positions or the fee mirror. User transfers remain
    /// restricted to per-owner UserVaults.
    function setSystemVault(address vault) external onlyOwner {
        if (
            vault == address(0) || vault.code.length == 0 || isUserVault[vault]
                || isSystemVault[vault]
        ) revert InvalidConfiguration();
        isSystemVault[vault] = true;
        emit SystemVaultSet(vault);
    }

    function isAuthorizedVault(address account) external view returns (bool) {
        return isUserVault[account] || isSystemVault[account];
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

    function domainSeparator() public view returns (bytes32) {
        return keccak256(
            abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, address(this))
        );
    }

    function createVault(address account, address relayer, uint256 deadline, bytes calldata signature)
        external
        returns (address vault)
    {
        if (block.chainid != ARITHMOS_CHAIN_ID || account == address(0) || relayer == address(0)) {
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
        vault = address(new ArithmosUserVault{salt: salt}(account, address(this)));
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
                type(ArithmosUserVault).creationCode,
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
