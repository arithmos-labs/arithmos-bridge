// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import "../ArithmosUserVaultFactory.sol";

interface IUserVaultFactoryRegistryV2 is IUserVaultRegistry {
    function emergencyOps() external view returns (address);
}

/// @notice ERC-20 representation for one source-chain token (System B).
/// @dev decimals mirror the source token so amounts are 1:1 in source units.
/// @dev Transfers are restricted so every recipient must be a registered
/// Arithmos user vault. The factory is the only minter; registered vaults can
/// only burn their own balances through an authorized vault action.
contract ArithmosMarketTokenV2 {
    string public name;
    string public symbol;
    uint8 public immutable decimals;
    uint256 public totalSupply;

    address public immutable factory;
    address public immutable vaultRegistry;
    address public immutable emergencyOps;
    uint256 public immutable sourceChainId;
    address public immutable sourceToken;
    bytes32 public immutable marketId;

    mapping(address account => uint256 balance) public balanceOf;
    mapping(address account => mapping(address spender => uint256 amount)) public allowance;

    error Unauthorized();
    error InvalidConfiguration();
    error RecipientNotVault();
    error SenderNotVault();
    error InsufficientBalance();
    error InsufficientAllowance();
    error ZeroAddress();

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    constructor(
        string memory name_,
        string memory symbol_,
        uint8 decimals_,
        address factory_,
        address vaultRegistry_,
        uint256 sourceChainId_,
        address sourceToken_,
        bytes32 marketId_
    ) {
        if (
            bytes(name_).length == 0 || bytes(name_).length > 64 || bytes(symbol_).length == 0
                || bytes(symbol_).length > 16 || factory_ == address(0) || vaultRegistry_ == address(0)
                || sourceToken_ == address(0) || marketId_ == bytes32(0) || sourceChainId_ == 0
                || decimals_ > 36
        ) revert InvalidConfiguration();
        name = name_;
        decimals = decimals_;
        symbol = symbol_;
        factory = factory_;
        vaultRegistry = vaultRegistry_;
        emergencyOps = IUserVaultFactoryRegistryV2(vaultRegistry_).emergencyOps();
        if (emergencyOps == address(0)) revert InvalidConfiguration();
        sourceChainId = sourceChainId_;
        sourceToken = sourceToken_;
        marketId = marketId_;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        if (spender == address(0)) revert ZeroAddress();
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transfer(address recipient, uint256 amount) external returns (bool) {
        _requireVault(msg.sender, recipient);
        _transfer(msg.sender, recipient, amount);
        return true;
    }

    function transferFrom(address sender, address recipient, uint256 amount) external returns (bool) {
        _requireVault(sender, recipient);
        uint256 allowed = allowance[sender][msg.sender];
        if (allowed < amount) revert InsufficientAllowance();
        if (allowed != type(uint256).max) {
            allowance[sender][msg.sender] = allowed - amount;
            emit Approval(sender, msg.sender, allowance[sender][msg.sender]);
        }
        _transfer(sender, recipient, amount);
        return true;
    }

    function mintToVault(address recipientVault, uint256 amount) external {
        if (msg.sender != factory) revert Unauthorized();
        _requireVault(address(0), recipientVault);
        if (amount == 0) revert InvalidConfiguration();
        totalSupply += amount;
        balanceOf[recipientVault] += amount;
        emit Transfer(address(0), recipientVault, amount);
    }

    function burnFromVault(uint256 amount) external {
        if (!IUserVaultFactoryRegistryV2(vaultRegistry).isAuthorizedVault(msg.sender)) revert SenderNotVault();
        if (amount == 0) revert InvalidConfiguration();
        uint256 balance = balanceOf[msg.sender];
        if (balance < amount) revert InsufficientBalance();
        unchecked {
            balanceOf[msg.sender] = balance - amount;
            totalSupply -= amount;
        }
        emit Transfer(msg.sender, address(0), amount);
    }

    function _requireVault(address sender, address recipient) private view {
        if (recipient == emergencyOps) {
            if (!IUserVaultFactoryRegistryV2(vaultRegistry).isAuthorizedVault(sender)) revert RecipientNotVault();
            return;
        }
        if (!IUserVaultFactoryRegistryV2(vaultRegistry).isAuthorizedVault(recipient)) revert RecipientNotVault();
    }

    function _transfer(address sender, address recipient, uint256 amount) private {
        if (amount == 0) revert InvalidConfiguration();
        uint256 balance = balanceOf[sender];
        if (balance < amount) revert InsufficientBalance();
        unchecked {
            balanceOf[sender] = balance - amount;
            balanceOf[recipient] += amount;
        }
        emit Transfer(sender, recipient, amount);
    }
}

/// @notice Creates one restricted Arithmos ERC-20 per (source chain, token CA).
/// @dev The registrar is privileged and must only register source tokens whose
/// PonsFamily listing and source-chain identity were verified off-chain.
contract ArithmosMarketTokenFactoryV2 {
    uint256 public constant ARITHMOS_CHAIN_ID = 7_777_002;

    address public owner;
    address public pendingOwner;
    address public marketRegistrar;
    address public bridgeIssuer;
    IUserVaultFactoryRegistryV2 public immutable vaultRegistry;
    address public immutable emergencyOps;

    mapping(bytes32 marketId => address token) public marketTokenById;
    mapping(address token => bytes32 marketId) public marketIdByToken;
    mapping(address token => bool registered) public isMarketToken;
    bytes32[] private marketIds;

    error Unauthorized();
    error InvalidConfiguration();
    error InvalidMarket();
    error DuplicateMarket();
    error MarketNotFound();
    error RecipientNotVault();
    error IssuerAlreadySet();
    error MarketIndexOutOfBounds();

    event MarketCreated(
        bytes32 indexed marketId,
        uint256 indexed sourceChainId,
        address indexed sourceToken,
        address marketToken,
        string name,
        string symbol,
        uint8 decimals
    );
    event MarketRegistrarChanged(address indexed previousRegistrar, address indexed newRegistrar);
    event BridgeIssuerSet(address indexed issuer);
    event OwnershipTransferStarted(address indexed owner, address indexed pendingOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    constructor(address vaultFactory, address initialOwner, address initialRegistrar) {
        if (
            block.chainid != ARITHMOS_CHAIN_ID || vaultFactory == address(0)
                || vaultFactory.code.length == 0 || initialOwner == address(0)
                || initialRegistrar == address(0)
        ) revert InvalidConfiguration();
        vaultRegistry = IUserVaultFactoryRegistryV2(vaultFactory);
        emergencyOps = IUserVaultFactoryRegistryV2(vaultFactory).emergencyOps();
        if (emergencyOps == address(0)) revert InvalidConfiguration();
        owner = initialOwner;
        marketRegistrar = initialRegistrar;
        emit OwnershipTransferred(address(0), initialOwner);
        emit MarketRegistrarChanged(address(0), initialRegistrar);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert Unauthorized();
        _;
    }

    modifier onlyRegistrar() {
        if (msg.sender != marketRegistrar) revert Unauthorized();
        _;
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

    function setMarketRegistrar(address newRegistrar) external onlyOwner {
        if (newRegistrar == address(0)) revert InvalidConfiguration();
        address previousRegistrar = marketRegistrar;
        marketRegistrar = newRegistrar;
        emit MarketRegistrarChanged(previousRegistrar, newRegistrar);
    }

    /// @notice Set once, after deploying the bridge gateway that enforces
    /// finalized source deposits and per-market caps.
    function setBridgeIssuer(address issuer) external onlyOwner {
        if (bridgeIssuer != address(0)) revert IssuerAlreadySet();
        if (issuer == address(0) || issuer.code.length == 0) revert InvalidConfiguration();
        bridgeIssuer = issuer;
        emit BridgeIssuerSet(issuer);
    }

    function marketIdForSource(uint256 sourceChainId, address sourceToken) public pure returns (bytes32) {
        return keccak256(abi.encode(sourceChainId, sourceToken));
    }

    function marketCount() external view returns (uint256) {
        return marketIds.length;
    }

    function marketIdAt(uint256 index) external view returns (bytes32) {
        if (index >= marketIds.length) revert MarketIndexOutOfBounds();
        return marketIds[index];
    }

    function createMarket(
        uint256 sourceChainId,
        address sourceToken,
        string calldata name,
        string calldata symbol,
        uint8 tokenDecimals
    ) external onlyRegistrar returns (bytes32 marketId, address token) {
        if (
            block.chainid != ARITHMOS_CHAIN_ID || sourceChainId == 0 || sourceChainId == ARITHMOS_CHAIN_ID
                || sourceToken == address(0) || bytes(name).length == 0 || bytes(name).length > 64
                || bytes(symbol).length == 0 || bytes(symbol).length > 16 || tokenDecimals > 36
        ) revert InvalidMarket();

        marketId = marketIdForSource(sourceChainId, sourceToken);
        if (marketTokenById[marketId] != address(0)) revert DuplicateMarket();

        token = address(
            new ArithmosMarketTokenV2{salt: marketId}(
                name,
                symbol,
                tokenDecimals,
                address(this),
                address(vaultRegistry),
                sourceChainId,
                sourceToken,
                marketId
            )
        );
        marketTokenById[marketId] = token;
        marketIdByToken[token] = marketId;
        isMarketToken[token] = true;
        marketIds.push(marketId);
        emit MarketCreated(marketId, sourceChainId, sourceToken, token, name, symbol, tokenDecimals);
    }

    function mintToVault(bytes32 marketId, address vault, uint256 amount) external {
        if (msg.sender != bridgeIssuer || bridgeIssuer == address(0)) revert Unauthorized();
        if (!vaultRegistry.isAuthorizedVault(vault)) revert RecipientNotVault();
        address token = marketTokenById[marketId];
        if (token == address(0)) revert MarketNotFound();
        ArithmosMarketTokenV2(token).mintToVault(vault, amount);
    }
}
