// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

interface IMarketTokenFactoryForFees {
    function marketTokenById(bytes32 marketId) external view returns (address);
    function emergencyOps() external view returns (address);
}

interface IMarketTokenForFees {
    function burnFromVault(uint256 amount) external;
    function transfer(address recipient, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

/// @notice Holds Arithmos mirror tokens for Robinhood-side fee liabilities.
/// @dev A mirror is burned only after a quorum proves that the corresponding
/// Robinhood fee claim was paid. Failed bridge requests can return the mirror
/// to the originating registered vault through the gateway.
contract ArithmosFeeBurnReserve {
    uint256 public constant ARITHMOS_CHAIN_ID = 7_777_002;

    address public owner;
    address public immutable marketTokenFactory;
    address public gateway;
    mapping(bytes32 claimId => bool processed) public processedClaims;

    error Unauthorized();
    error InvalidConfiguration();
    error DuplicateClaim();
    error MarketNotFound();
    error TokenActionFailed();

    event GatewaySet(address indexed gateway);
    event FeeMirrorBurned(bytes32 indexed claimId, bytes32 indexed marketId, uint256 amount);
    event FeeMirrorReturned(bytes32 indexed requestId, bytes32 indexed marketId, address indexed recipient, uint256 amount);
    event EmergencySweep(bytes32 indexed marketId, address indexed token, address indexed ops, uint256 amount);

    constructor(address marketTokenFactory_, address owner_) {
        if (
            block.chainid != ARITHMOS_CHAIN_ID || marketTokenFactory_ == address(0)
                || marketTokenFactory_.code.length == 0 || owner_ == address(0)
        ) revert InvalidConfiguration();
        marketTokenFactory = marketTokenFactory_;
        owner = owner_;
    }

    function setGateway(address gateway_) external {
        if (msg.sender != owner) revert Unauthorized();
        if (gateway != address(0)) revert InvalidConfiguration();
        if (gateway_ == address(0) || gateway_.code.length == 0) revert InvalidConfiguration();
        gateway = gateway_;
        emit GatewaySet(gateway_);
    }

    function burnClaim(bytes32 claimId, bytes32 marketId, uint256 amount) external {
        if (msg.sender != gateway || gateway == address(0)) revert Unauthorized();
        if (claimId == bytes32(0) || amount == 0) revert InvalidConfiguration();
        if (processedClaims[claimId]) revert DuplicateClaim();
        address token = IMarketTokenFactoryForFees(marketTokenFactory).marketTokenById(marketId);
        if (token == address(0)) revert MarketNotFound();

        processedClaims[claimId] = true;
        IMarketTokenForFees(token).burnFromVault(amount);
        emit FeeMirrorBurned(claimId, marketId, amount);
    }

    function returnMirror(bytes32 requestId, bytes32 marketId, address recipient, uint256 amount) external {
        if (msg.sender != gateway || gateway == address(0)) revert Unauthorized();
        if (requestId == bytes32(0) || recipient == address(0) || amount == 0) {
            revert InvalidConfiguration();
        }
        address token = IMarketTokenFactoryForFees(marketTokenFactory).marketTokenById(marketId);
        if (token == address(0)) revert MarketNotFound();
        if (!IMarketTokenForFees(token).transfer(recipient, amount)) revert TokenActionFailed();
        emit FeeMirrorReturned(requestId, marketId, recipient, amount);
    }

    /// @notice Immediately sweeps one market's fee mirrors to the operations
    /// EOA. This bypasses all pending fee-claim liabilities.
    function emergencySweep(bytes32 marketId) external {
        address ops = IMarketTokenFactoryForFees(marketTokenFactory).emergencyOps();
        if (msg.sender != ops) revert Unauthorized();
        address token = IMarketTokenFactoryForFees(marketTokenFactory).marketTokenById(marketId);
        if (token == address(0)) revert MarketNotFound();
        uint256 amount = IMarketTokenForFees(token).balanceOf(address(this));
        if (amount == 0 || !IMarketTokenForFees(token).transfer(ops, amount)) revert TokenActionFailed();
        emit EmergencySweep(marketId, token, ops, amount);
    }
}
