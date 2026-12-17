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
//  Arithmos Markets - Fee Burn Reserve V3 (ownerless)
//  Mirrors source-chain fees and burns them once paid.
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

interface IMarketTokenFactoryForFeesV3 {
    function marketTokenById(bytes32 marketId) external view returns (address);
}

interface IMarketTokenForFeesV3 {
    function burnFromVault(uint256 amount) external;
    function transfer(address recipient, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

/// @notice Holds Arithmos mirror tokens for Robinhood-side fee liabilities.
/// @dev A mirror is burned only after a quorum proves that the corresponding
/// Robinhood fee claim was paid. Failed bridge requests can return the mirror
/// to the originating registered vault through the gateway. Version 3 has no
/// emergency sweep; the deployer sets the gateway once and has no other power.
contract ArithmosFeeBurnReserveV3 {
    string public constant ARITHMOS_ABOUT =
        "Arithmos Markets Fee Burn Reserve V3. No dev keys: no owner, no admin, no emergency withdrawal, no pause, no upgrade. The code is final. Fee mirrors are burned only when 2 of 3 attestors confirm the matching source fee claim was paid.";
    string public constant ARITHMOS_GITHUB = "https://github.com/arithmos-labs";
    string public constant ARITHMOS_MARKETS = "https://markets.arithmos.fun";
    string public constant ARITHMOS_NETWORK = "https://network.arithmos.fun";
    string public constant ARITHMOS_WEBSITE = "https://arithmos.fun";
    string public constant ARITHMOS_X = "https://x.com/Arithmosfun";

    uint256 public immutable ARITHMOS_CHAIN_ID;

    address public immutable initializer;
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

    constructor(uint256 arithmosChainId, address marketTokenFactory_) {
        if (
            arithmosChainId == 0 || block.chainid != arithmosChainId || marketTokenFactory_ == address(0)
                || marketTokenFactory_.code.length == 0
        ) revert InvalidConfiguration();
        ARITHMOS_CHAIN_ID = arithmosChainId;
        marketTokenFactory = marketTokenFactory_;
        initializer = msg.sender;
    }

    function setGateway(address gateway_) external {
        if (msg.sender != initializer) revert Unauthorized();
        if (gateway != address(0)) revert InvalidConfiguration();
        if (gateway_ == address(0) || gateway_.code.length == 0) revert InvalidConfiguration();
        gateway = gateway_;
        emit GatewaySet(gateway_);
    }

    function burnClaim(bytes32 claimId, bytes32 marketId, uint256 amount) external {
        if (msg.sender != gateway || gateway == address(0)) revert Unauthorized();
        if (claimId == bytes32(0) || amount == 0) revert InvalidConfiguration();
        if (processedClaims[claimId]) revert DuplicateClaim();
        address token = IMarketTokenFactoryForFeesV3(marketTokenFactory).marketTokenById(marketId);
        if (token == address(0)) revert MarketNotFound();

        processedClaims[claimId] = true;
        IMarketTokenForFeesV3(token).burnFromVault(amount);
        emit FeeMirrorBurned(claimId, marketId, amount);
    }

    function returnMirror(bytes32 requestId, bytes32 marketId, address recipient, uint256 amount) external {
        if (msg.sender != gateway || gateway == address(0)) revert Unauthorized();
        if (requestId == bytes32(0) || recipient == address(0) || amount == 0) {
            revert InvalidConfiguration();
        }
        address token = IMarketTokenFactoryForFeesV3(marketTokenFactory).marketTokenById(marketId);
        if (token == address(0)) revert MarketNotFound();
        if (!IMarketTokenForFeesV3(token).transfer(recipient, amount)) revert TokenActionFailed();
        emit FeeMirrorReturned(requestId, marketId, recipient, amount);
    }
}
