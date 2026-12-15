// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

/// @notice 18-decimal ERC-20 wrapper around one Robinhood Chain token with fewer than 18 decimals.
/// @dev The deployed RobinhoodMarketVault only registers 18-decimal tokens. A wrapper lets such an
/// underlying token use the existing vault, gateway and Arithmos market factory unchanged: users wrap
/// before Shield and unwrap after Unshield. One unit of underlying always mints exactly `scale` wrapper
/// units, and wrapper supply is always fully backed by the underlying held here. Name and symbol mirror
/// the underlying so attestors can match the Robinhood allowlist entry. Wrappers are only created by
/// ArithmosDecimalWrapperFactory; attestors accept a wrapper only if the factory reports it for an
/// allowlisted underlying.
contract ArithmosDecimalWrapper {
    uint8 public constant decimals = 18;

    string public name;
    string public symbol;
    address public immutable underlying;
    address public immutable factory;
    uint8 public immutable underlyingDecimals;
    uint256 public immutable scale;

    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    uint256 private locked = 1;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);
    event Wrapped(address indexed account, uint256 underlyingAmount, uint256 wrappedAmount);
    event Unwrapped(address indexed account, uint256 wrappedAmount, uint256 underlyingAmount);

    error InvalidUnderlying();
    error InvalidAmount();
    error InsufficientBalance();
    error InsufficientAllowance();
    error TransferFailed();
    error Reentrancy();

    modifier nonReentrant() {
        if (locked != 1) revert Reentrancy();
        locked = 2;
        _;
        locked = 1;
    }

    constructor(address underlying_) {
        if (underlying_ == address(0) || underlying_.code.length == 0) revert InvalidUnderlying();
        uint8 tokenDecimals = _readDecimals(underlying_);
        if (tokenDecimals >= 18) revert InvalidUnderlying();
        string memory tokenSymbol = _readString(underlying_, "symbol()");
        underlying = underlying_;
        factory = msg.sender;
        underlyingDecimals = tokenDecimals;
        scale = 10 ** (18 - uint256(tokenDecimals));
        // A distinct name and symbol (e.g. "Arithmos USDG" / "arithmUSDG"), so the wrapper is never
        // mistaken for the underlying token by users, wallets or scam detectors.
        name = string.concat("Arithmos ", tokenSymbol);
        symbol = string.concat("arithm", tokenSymbol);
    }

    /// @notice Pulls exactly `underlyingAmount` and mints `underlyingAmount * scale` to the caller.
    function wrap(uint256 underlyingAmount) external nonReentrant returns (uint256 wrappedAmount) {
        if (underlyingAmount == 0) revert InvalidAmount();
        uint256 beforeBalance = _underlyingBalance();
        _safeTransferFrom(msg.sender, address(this), underlyingAmount);
        // Fee-on-transfer or rebasing tokens would break full backing, so require the exact amount.
        if (_underlyingBalance() - beforeBalance != underlyingAmount) revert TransferFailed();
        wrappedAmount = underlyingAmount * scale;
        totalSupply += wrappedAmount;
        balanceOf[msg.sender] += wrappedAmount;
        emit Transfer(address(0), msg.sender, wrappedAmount);
        emit Wrapped(msg.sender, underlyingAmount, wrappedAmount);
    }

    /// @notice Burns the largest whole-unit part of `wrappedAmount` and returns the underlying.
    /// Any remainder below one underlying unit (`scale`) stays as wrapper balance.
    function unwrap(uint256 wrappedAmount) external nonReentrant returns (uint256 underlyingAmount) {
        underlyingAmount = wrappedAmount / scale;
        if (underlyingAmount == 0) revert InvalidAmount();
        uint256 burnAmount = underlyingAmount * scale;
        uint256 balance = balanceOf[msg.sender];
        if (balance < burnAmount) revert InsufficientBalance();
        unchecked {
            balanceOf[msg.sender] = balance - burnAmount;
            totalSupply -= burnAmount;
        }
        emit Transfer(msg.sender, address(0), burnAmount);
        _safeTransfer(msg.sender, underlyingAmount);
        emit Unwrapped(msg.sender, burnAmount, underlyingAmount);
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transfer(address recipient, uint256 amount) external returns (bool) {
        _transfer(msg.sender, recipient, amount);
        return true;
    }

    function transferFrom(address sender, address recipient, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[sender][msg.sender];
        if (allowed != type(uint256).max) {
            if (allowed < amount) revert InsufficientAllowance();
            unchecked {
                allowance[sender][msg.sender] = allowed - amount;
            }
        }
        _transfer(sender, recipient, amount);
        return true;
    }

    function _transfer(address sender, address recipient, uint256 amount) private {
        if (recipient == address(0)) revert InvalidAmount();
        uint256 balance = balanceOf[sender];
        if (balance < amount) revert InsufficientBalance();
        unchecked {
            balanceOf[sender] = balance - amount;
        }
        balanceOf[recipient] += amount;
        emit Transfer(sender, recipient, amount);
    }

    function _underlyingBalance() private view returns (uint256 balance) {
        (bool success, bytes memory result) =
            underlying.staticcall(abi.encodeWithSignature("balanceOf(address)", address(this)));
        if (!success || result.length < 32) revert TransferFailed();
        balance = abi.decode(result, (uint256));
    }

    function _safeTransferFrom(address from, address to, uint256 amount) private {
        (bool success, bytes memory result) =
            underlying.call(abi.encodeWithSignature("transferFrom(address,address,uint256)", from, to, amount));
        if (!success || (result.length != 0 && (result.length < 32 || !abi.decode(result, (bool))))) {
            revert TransferFailed();
        }
    }

    function _safeTransfer(address to, uint256 amount) private {
        (bool success, bytes memory result) =
            underlying.call(abi.encodeWithSignature("transfer(address,uint256)", to, amount));
        if (!success || (result.length != 0 && (result.length < 32 || !abi.decode(result, (bool))))) {
            revert TransferFailed();
        }
    }

    function _readDecimals(address token) private view returns (uint8 tokenDecimals) {
        (bool success, bytes memory result) = token.staticcall(abi.encodeWithSignature("decimals()"));
        if (!success || result.length < 32) revert InvalidUnderlying();
        uint256 decoded = abi.decode(result, (uint256));
        if (decoded > type(uint8).max) revert InvalidUnderlying();
        tokenDecimals = uint8(decoded);
    }

    function _readString(address token, string memory signature) private view returns (string memory value) {
        (bool success, bytes memory result) = token.staticcall(abi.encodeWithSignature(signature));
        if (!success || result.length < 64) revert InvalidUnderlying();
        value = abi.decode(result, (string));
        if (bytes(value).length == 0) revert InvalidUnderlying();
    }
}

/// @notice Permissionless, deterministic (CREATE2) registry of one wrapper per underlying token.
/// @dev Anyone may create a wrapper; whether its market can register is decided by the attestors,
/// which require the underlying to be on the Robinhood allowlist and `wrapperOf(underlying)` to match.
contract ArithmosDecimalWrapperFactory {
    mapping(address => address) public wrapperOf;
    mapping(address => address) public underlyingOf;
    address[] private wrappers;

    event WrapperCreated(address indexed underlying, address indexed wrapper, uint8 underlyingDecimals);

    error WrapperExists();

    function createWrapper(address underlying) external returns (address wrapper) {
        if (wrapperOf[underlying] != address(0)) revert WrapperExists();
        wrapper = address(new ArithmosDecimalWrapper{salt: _salt(underlying)}(underlying));
        wrapperOf[underlying] = wrapper;
        underlyingOf[wrapper] = underlying;
        wrappers.push(wrapper);
        emit WrapperCreated(underlying, wrapper, ArithmosDecimalWrapper(wrapper).underlyingDecimals());
    }

    /// @notice Address `createWrapper(underlying)` deploys to, whether or not it exists yet.
    function predictWrapper(address underlying) external view returns (address) {
        bytes32 initCodeHash = keccak256(
            abi.encodePacked(type(ArithmosDecimalWrapper).creationCode, abi.encode(underlying))
        );
        return address(
            uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), _salt(underlying), initCodeHash))))
        );
    }

    function wrapperCount() external view returns (uint256) {
        return wrappers.length;
    }

    function wrapperAt(uint256 index) external view returns (address) {
        return wrappers[index];
    }

    function _salt(address underlying) private pure returns (bytes32) {
        return bytes32(uint256(uint160(underlying)));
    }
}
