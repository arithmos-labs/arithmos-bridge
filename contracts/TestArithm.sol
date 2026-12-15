// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

/// @notice Public Robinhood-chain test asset, separate from the official ARITHM.
/// @dev Anyone may claim while supply remains; this token is not official and
/// is not backed by or interchangeable with the official Robinhood ARITHM.
contract TestArithm {
    uint256 public constant CAP = 10_000 ether;
    uint8 public constant decimals = 18;
    string public constant name = "test Aritmos";
    string public constant symbol = "testARITHM";

    uint256 public totalSupply;
    mapping(address account => uint256) public balanceOf;
    mapping(address owner => mapping(address spender => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    error InvalidAddress();
    error InvalidAmount();
    error CapExceeded();
    error InsufficientBalance();
    error InsufficientAllowance();

    function claim(uint256 amount) external {
        if (amount == 0) revert InvalidAmount();
        if (totalSupply + amount > CAP) revert CapExceeded();
        totalSupply += amount;
        balanceOf[msg.sender] += amount;
        emit Transfer(address(0), msg.sender, amount);
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        _transfer(msg.sender, to, amount);
        return true;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        if (spender == address(0)) revert InvalidAddress();
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        if (allowed != type(uint256).max) {
            if (allowed < amount) revert InsufficientAllowance();
            allowance[from][msg.sender] = allowed - amount;
            emit Approval(from, msg.sender, allowed - amount);
        }
        _transfer(from, to, amount);
        return true;
    }

    function _transfer(address from, address to, uint256 amount) private {
        if (from == address(0) || to == address(0)) revert InvalidAddress();
        if (amount == 0) revert InvalidAmount();
        if (balanceOf[from] < amount) revert InsufficientBalance();
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
    }
}
