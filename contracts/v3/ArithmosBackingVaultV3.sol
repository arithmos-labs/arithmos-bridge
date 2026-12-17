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
//  Arithmos Markets - Backing Vault V3 (ownerless)
//  Holds backing positions for Arithmos markets.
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

interface IArithmosMarketTokenFactoryViewV3 {
    function marketTokenById(bytes32 marketId) external view returns (address);
    function isMarketToken(address token) external view returns (bool);
}

interface IArithmosOwnerVaultRegistryV3 {
    function isUserVault(address account) external view returns (bool);
    function ownerOfVault(address vault) external view returns (address);
    function actionVerifier() external view returns (address);
}

interface IArithmosActionVerifierV3 {
    function verifyAction(address account, bytes32 actionHash, bytes calldata authorization)
        external
        view
        returns (bool);
}

interface IArithmosMarketTokenForBackingV3 {
    function transfer(address recipient, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

interface IArithmosMarketBridgeForBackingV3 {
    function feeBurnReserve() external view returns (address);
    function requestBackingExit(
        bytes32 positionId,
        bytes32 marketId,
        address owner,
        address userVault,
        address token,
        address sourceRecipient,
        uint256 grossAmount,
        uint256 feeAmount,
        uint256 netAmount,
        uint256 nonce,
        uint256 deadline
    ) external returns (bytes32 requestId);
}

/// @notice Holds market tokens backing one locked position per source deposit.
/// @dev The source-token withdrawal is completed only through the bridge
/// gateway; a canceled source request restores the position and token mirrors.
/// Version 3 has no emergency sweep: positions leave only through their owner.
contract ArithmosBackingVaultV3 {
    string public constant ARITHMOS_ABOUT =
        "Arithmos Markets Backing Vault V3. No dev keys: no owner, no admin, no emergency withdrawal, no pause, no upgrade. The code is final. A backing position leaves only with the owner's ML-DSA-87 post-quantum signature plus their wallet signature.";
    string public constant ARITHMOS_GITHUB = "https://github.com/arithmos-labs";
    string public constant ARITHMOS_MARKETS = "https://markets.arithmos.fun";
    string public constant ARITHMOS_NETWORK = "https://network.arithmos.fun";
    string public constant ARITHMOS_WEBSITE = "https://arithmos.fun";
    string public constant ARITHMOS_X = "https://x.com/Arithmosfun";

    uint256 public immutable ARITHMOS_CHAIN_ID;
    uint256 public constant MINIMUM_LOCK = 7 days;

    bytes32 private constant BACKING_EXIT_TYPEHASH = keccak256(
        "BackingExit(address owner,address backingVault,bytes32 positionId,bytes32 marketId,address token,uint256 amount,address recipient,uint256 nonce,uint256 deadline,uint256 chainId)"
    );

    struct Position {
        bytes32 marketId;
        address owner;
        address userVault;
        uint128 amount;
        uint64 unlockAt;
    }

    address public immutable marketTokenFactory;
    address public immutable userVaultFactory;
    address public immutable gateway;
    address public immutable feeBurnReserve;

    mapping(bytes32 positionId => Position position) public positions;
    mapping(address owner => uint256 nonce) public actionNonces;

    error Unauthorized();
    error InvalidConfiguration();
    error InvalidPosition();
    error Locked();
    error InvalidAuthorization();
    error ModuleUnavailable();
    error TokenActionFailed();

    event BackingPositionCreated(
        bytes32 indexed positionId,
        bytes32 indexed marketId,
        address indexed owner,
        address userVault,
        uint256 amount,
        uint256 unlockAt
    );
    event BackingExitRequested(
        bytes32 indexed positionId,
        bytes32 indexed requestId,
        address indexed owner,
        uint256 grossAmount,
        uint256 feeAmount,
        uint256 netAmount
    );
    event BackingExitRestored(bytes32 indexed positionId, uint256 amount);

    constructor(
        uint256 arithmosChainId,
        address marketTokenFactory_,
        address userVaultFactory_,
        address gateway_,
        address feeBurnReserve_
    ) {
        if (
            arithmosChainId == 0 || block.chainid != arithmosChainId || marketTokenFactory_ == address(0)
                || marketTokenFactory_.code.length == 0 || userVaultFactory_ == address(0)
                || userVaultFactory_.code.length == 0 || gateway_ == address(0)
                || gateway_.code.length == 0 || feeBurnReserve_ == address(0)
                || feeBurnReserve_.code.length == 0
        ) revert InvalidConfiguration();
        ARITHMOS_CHAIN_ID = arithmosChainId;
        marketTokenFactory = marketTokenFactory_;
        userVaultFactory = userVaultFactory_;
        gateway = gateway_;
        feeBurnReserve = feeBurnReserve_;
    }

    function recordBackingPosition(
        bytes32 depositId,
        bytes32 marketId,
        address owner,
        address userVault,
        uint256 amount
    ) external {
        if (msg.sender != gateway) revert Unauthorized();
        if (
            depositId == bytes32(0) || positions[depositId].owner != address(0)
                || owner == address(0) || userVault == address(0) || amount == 0
                || amount > type(uint128).max
        ) revert InvalidPosition();
        if (
            !IArithmosOwnerVaultRegistryV3(userVaultFactory).isUserVault(userVault)
                || IArithmosOwnerVaultRegistryV3(userVaultFactory).ownerOfVault(userVault) != owner
        ) revert InvalidPosition();
        address token = IArithmosMarketTokenFactoryViewV3(marketTokenFactory).marketTokenById(marketId);
        if (
            token == address(0) || IArithmosMarketTokenForBackingV3(token).balanceOf(address(this)) < amount
        ) revert InvalidPosition();

        uint64 unlockAt = uint64(block.timestamp + MINIMUM_LOCK);
        positions[depositId] = Position(marketId, owner, userVault, uint128(amount), unlockAt);
        emit BackingPositionCreated(depositId, marketId, owner, userVault, amount, unlockAt);
    }

    function exitActionHash(
        bytes32 positionId,
        uint256 amount,
        address sourceRecipient,
        uint256 nonce,
        uint256 deadline
    ) public view returns (bytes32) {
        Position memory position = positions[positionId];
        address token = IArithmosMarketTokenFactoryViewV3(marketTokenFactory).marketTokenById(position.marketId);
        return keccak256(
            abi.encode(
                BACKING_EXIT_TYPEHASH,
                position.owner,
                address(this),
                positionId,
                position.marketId,
                token,
                amount,
                sourceRecipient,
                nonce,
                deadline,
                block.chainid
            )
        );
    }

    function requestExit(
        bytes32 positionId,
        uint256 grossAmount,
        address sourceRecipient,
        uint256 deadline,
        bytes calldata authorization
    ) external returns (bytes32 requestId) {
        Position storage position = positions[positionId];
        if (
            position.owner == address(0) || grossAmount == 0 || grossAmount > position.amount
                || sourceRecipient == address(0) || block.timestamp < position.unlockAt
                || deadline < block.timestamp
        ) revert InvalidPosition();

        address verifier = IArithmosOwnerVaultRegistryV3(userVaultFactory).actionVerifier();
        if (verifier == address(0)) revert ModuleUnavailable();
        address token = IArithmosMarketTokenFactoryViewV3(marketTokenFactory).marketTokenById(position.marketId);
        if (
            token == address(0) || !IArithmosMarketTokenFactoryViewV3(marketTokenFactory).isMarketToken(token)
        ) revert InvalidPosition();

        uint256 nonce = actionNonces[position.owner];
        bytes32 actionHash = exitActionHash(positionId, grossAmount, sourceRecipient, nonce, deadline);
        if (!IArithmosActionVerifierV3(verifier).verifyAction(position.owner, actionHash, authorization)) {
            revert InvalidAuthorization();
        }

        uint256 feeAmount = grossAmount / 100;
        uint256 netAmount = grossAmount - feeAmount;
        if (
            netAmount == 0
                || !IArithmosMarketTokenForBackingV3(token).transfer(gateway, netAmount)
                || (feeAmount != 0 && !IArithmosMarketTokenForBackingV3(token).transfer(feeBurnReserve, feeAmount))
        ) revert TokenActionFailed();

        actionNonces[position.owner] = nonce + 1;
        position.amount -= uint128(grossAmount);
        requestId = IArithmosMarketBridgeForBackingV3(gateway).requestBackingExit(
            positionId,
            position.marketId,
            position.owner,
            position.userVault,
            token,
            sourceRecipient,
            grossAmount,
            feeAmount,
            netAmount,
            nonce,
            deadline
        );
        emit BackingExitRequested(positionId, requestId, position.owner, grossAmount, feeAmount, netAmount);
    }

    function restoreExit(bytes32 positionId, uint256 amount) external {
        if (msg.sender != gateway) revert Unauthorized();
        Position storage position = positions[positionId];
        if (
            position.owner == address(0) || amount == 0
                || uint256(position.amount) + amount > type(uint128).max
        ) revert InvalidPosition();
        position.amount += uint128(amount);
        emit BackingExitRestored(positionId, amount);
    }
}
