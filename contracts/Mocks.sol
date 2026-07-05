// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

/// @dev Minimal ERC-20 used in tests. Deployed once, then its runtime code is
///      copied (hardhat_setCode) onto the mainnet token addresses that
///      CreditSale hardcodes. NOTE: storage at the target address starts
///      empty, so everything (decimals included) is set via calls, never via
///      constructors or field initializers.
contract MockERC20 {
    string public name;
    string public symbol;
    uint8 public decimals;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function init(string calldata n, string calldata s, uint8 d) external {
        name = n;
        symbol = s;
        decimals = d;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
        totalSupply += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, "balance");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        require(balanceOf[from] >= amount, "balance");
        uint256 a = allowance[from][msg.sender];
        if (a != type(uint256).max) {
            require(a >= amount, "allowance");
            allowance[from][msg.sender] = a - amount;
        }
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

/// @dev Minimal Chainlink AggregatorV3 mock, also installed via setCode.
contract MockAggregator {
    uint8 private _decimals;
    int256 private _answer;
    uint256 private _startedAt;
    uint256 private _updatedAt;
    uint80 private _roundId;
    bool private _revertMode;

    function setDecimals(uint8 d) external {
        _decimals = d;
    }

    /// @dev Simulates a dead / deprecated feed: the proxy keeps its code but
    ///      every read reverts (this is how Chainlink deprecations behave).
    function setRevertMode(bool r) external {
        _revertMode = r;
    }

    /// @dev One call to set the full round; roundId increments so
    ///      answeredInRound (== roundId) always satisfies freshness checks.
    function setRound(int256 answer, uint256 startedAt, uint256 updatedAt) external {
        _answer = answer;
        _startedAt = startedAt;
        _updatedAt = updatedAt;
        _roundId += 1;
    }

    function decimals() external view returns (uint8) {
        return _decimals;
    }

    function latestRoundData()
        external
        view
        returns (uint80, int256, uint256, uint256, uint80)
    {
        if (_revertMode) revert("feed: no data");
        return (_roundId, _answer, _startedAt, _updatedAt, _roundId);
    }
}
