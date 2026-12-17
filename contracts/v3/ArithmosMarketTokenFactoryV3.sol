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
//  Arithmos Markets - Market Token Factory V3 (ownerless)
//  One Arithmos token per source asset, held only in Ledgers.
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

interface IUserVaultRegistryV3 {
    function isUserVault(address account) external view returns (bool);
    function isAuthorizedVault(address account) external view returns (bool);
}

/// @notice ERC-20 representation for one source-chain token (System B).
/// @dev decimals mirror the source token so amounts are 1:1 in source units.
/// @dev Transfers are restricted so every recipient must be a registered
/// Arithmos user vault. The factory is the only minter; registered vaults can
/// only burn their own balances through an authorized vault action. Version 3
/// has no operations address: no account can receive tokens outside a vault.
contract ArithmosMarketTokenV3 {
    string public constant ARITHMOS_ABOUT =
        "Arithmos Market Token V3. No dev keys: no owner, no admin, no emergency withdrawal, no pause, no upgrade. The code is final. It is minted only for confirmed source deposits, can only sit in Ledgers and protocol vaults, and is burned only for finalized Unshields.";
    string public constant ARITHMOS_GITHUB = "https://github.com/arithmos-labs";
    string public constant ARITHMOS_MARKETS = "https://markets.arithmos.fun";
    string public constant ARITHMOS_NETWORK = "https://network.arithmos.fun";
    string public constant ARITHMOS_WEBSITE = "https://arithmos.fun";
    string public constant ARITHMOS_X = "https://x.com/Arithmosfun";

    string public name;
    string public symbol;
    uint8 public immutable decimals;
    uint256 public totalSupply;

    address public immutable factory;
    address public immutable vaultRegistry;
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
        if (!IUserVaultRegistryV3(vaultRegistry).isAuthorizedVault(msg.sender)) revert SenderNotVault();
        if (amount == 0) revert InvalidConfiguration();
        uint256 balance = balanceOf[msg.sender];
        if (balance < amount) revert InsufficientBalance();
        unchecked {
            balanceOf[msg.sender] = balance - amount;
            totalSupply -= amount;
        }
        emit Transfer(msg.sender, address(0), amount);
    }

    function _requireVault(address, address recipient) private view {
        if (!IUserVaultRegistryV3(vaultRegistry).isAuthorizedVault(recipient)) revert RecipientNotVault();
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
/// @dev The registrar can only create the token contract for a market; it can
/// never mint. Minting needs the gateway, which needs an attestor quorum over a
/// finalized source deposit. Version 3 is ownerless: the registrar is fixed at
/// deployment and the bridge issuer is set once by the deployer.
contract ArithmosMarketTokenFactoryV3 {
    string public constant ARITHMOS_ABOUT =
        "Arithmos Market Token Factory V3. No dev keys: no owner, no admin, no emergency withdrawal, no pause, no upgrade. The code is final. Market tokens are minted only for source deposits confirmed by 2 of 3 attestors and can only sit in Ledgers and protocol vaults.";
    string public constant ARITHMOS_GITHUB = "https://github.com/arithmos-labs";
    string public constant ARITHMOS_MARKETS = "https://markets.arithmos.fun";
    string public constant ARITHMOS_NETWORK = "https://network.arithmos.fun";
    string public constant ARITHMOS_WEBSITE = "https://arithmos.fun";
    string public constant ARITHMOS_X = "https://x.com/Arithmosfun";

    uint256 public immutable ARITHMOS_CHAIN_ID;

    address public immutable initializer;
    address public immutable marketRegistrar;
    address public bridgeIssuer;
    IUserVaultRegistryV3 public immutable vaultRegistry;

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
    event BridgeIssuerSet(address indexed issuer);

    constructor(uint256 arithmosChainId, address vaultFactory, address registrar) {
        if (
            arithmosChainId == 0 || block.chainid != arithmosChainId || vaultFactory == address(0)
                || vaultFactory.code.length == 0 || registrar == address(0)
        ) revert InvalidConfiguration();
        ARITHMOS_CHAIN_ID = arithmosChainId;
        vaultRegistry = IUserVaultRegistryV3(vaultFactory);
        initializer = msg.sender;
        marketRegistrar = registrar;
    }

    modifier onlyRegistrar() {
        if (msg.sender != marketRegistrar) revert Unauthorized();
        _;
    }

    /// @notice Set once, after deploying the bridge gateway that enforces
    /// finalized source deposits and per-market caps.
    function setBridgeIssuer(address issuer) external {
        if (msg.sender != initializer) revert Unauthorized();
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
            new ArithmosMarketTokenV3{salt: marketId}(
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
        ArithmosMarketTokenV3(token).mintToVault(vault, amount);
    }
}
