// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

interface ITestSettlementRouter {
    struct Payment {
        bytes32 paymentId;
        address payer;
        address payee;
        address token;
        uint256 amount;
        uint256 nonce;
        uint256 deadline;
    }

    function settle(Payment calldata payment, bytes calldata signature) external;
}

/// @notice Test fixture only: emit several router settlements in one outer call.
contract BatchSettler {
    function settleBatch(address router, ITestSettlementRouter.Payment[] calldata payments,
        bytes[] calldata signatures) external
    {
        require(payments.length == signatures.length, "fixture length mismatch");
        for (uint256 i = 0; i < payments.length; ++i) {
            ITestSettlementRouter(router).settle(payments[i], signatures[i]);
        }
    }
}
