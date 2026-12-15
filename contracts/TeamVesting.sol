// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

/// @notice Holds the 50M native ARITHM team allocation for its EOA beneficiary.
/// @dev 25% vests at the one-year cliff; the remaining allocation vests
/// linearly through year four. There is no owner, multisig, or upgrade path.
contract TeamVesting {
    uint256 public constant ALLOCATION = 50_000_000 ether;
    uint64 public constant CLIFF_DURATION = 365 days;
    uint64 public constant VESTING_DURATION = 4 * 365 days;

    address public beneficiary;
    uint64 public startTimestamp;
    uint256 public released;

    event Released(address indexed beneficiary, uint256 amount);

    error InvalidConfiguration();
    error NothingToRelease();
    error TransferFailed();

    receive() external payable {}

    function vestedAmount(uint256 timestamp) public view returns (uint256) {
        if (timestamp < uint256(startTimestamp) + CLIFF_DURATION) return 0;
        if (timestamp >= uint256(startTimestamp) + VESTING_DURATION) return ALLOCATION;
        return (ALLOCATION * (timestamp - uint256(startTimestamp))) / VESTING_DURATION;
    }

    function releasable() public view returns (uint256) {
        return vestedAmount(block.timestamp) - released;
    }

    function release() external {
        if (beneficiary == address(0) || startTimestamp == 0) revert InvalidConfiguration();
        uint256 amount = releasable();
        if (amount == 0) revert NothingToRelease();

        released += amount;
        (bool success,) = payable(beneficiary).call{value: amount}("");
        if (!success) revert TransferFailed();
        emit Released(beneficiary, amount);
    }
}
