// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IRitualWallet {
    function deposit(uint256 lockDuration) external payable;
    function withdraw(uint256 amount) external;
    function balanceOf(address account) external view returns (uint256);
    function lockUntil(address account) external view returns (uint256);
}

contract RitualAuditConsumer {
    address public constant LLM_PRECOMPILE = 0x0000000000000000000000000000000000000802;
    address public constant RITUAL_WALLET = 0x532F0dF0896F353d8C3DD8cc134e8129DA2a3948;
    string public constant MODEL = "zai-org/GLM-4.7-FP8";
    string public constant RESPONSE_FORMAT_NAME = "ritual_audit_report";
    string public constant RESPONSE_FORMAT_DESCRIPTION = "Ritual smart contract security screener report";

    address public immutable owner;

    struct StorageRef {
        string platform;
        string path;
        string keyRef;
    }

    struct AuditResult {
        address requester;
        address executor;
        bool hasError;
        bytes completionData;
        string errorMessage;
        uint256 completedAt;
    }

    uint256 public nextAuditId = 1;
    mapping(uint256 => AuditResult) public auditResults;

    event ForwarderWalletFunded(address indexed funder, uint256 amount, uint256 lockDuration);
    event ForwarderWalletWithdrawn(uint256 amount);
    event NativeWithdrawn(address indexed recipient, uint256 amount);

    event AuditCompleted(
        uint256 indexed auditId,
        address indexed requester,
        address indexed executor,
        bool hasError,
        bytes completionData,
        string errorMessage
    );

    constructor() {
        owner = msg.sender;
    }

    modifier onlyOwner() {
        require(msg.sender == owner, "not owner");
        _;
    }

    function fundRitualWallet(uint256 lockDuration) external payable {
        require(msg.value > 0, "value required");
        require(lockDuration >= 300, "lock too short");

        IRitualWallet(RITUAL_WALLET).deposit{value: msg.value}(lockDuration);
        emit ForwarderWalletFunded(msg.sender, msg.value, lockDuration);
    }

    function getForwarderWalletState() external view returns (uint256 balance, uint256 lockedUntil) {
        IRitualWallet wallet = IRitualWallet(RITUAL_WALLET);
        return (wallet.balanceOf(address(this)), wallet.lockUntil(address(this)));
    }

    function withdrawForwarderWallet(uint256 amount) external onlyOwner {
        IRitualWallet(RITUAL_WALLET).withdraw(amount);
        emit ForwarderWalletWithdrawn(amount);
    }

    function withdrawNative(address payable recipient, uint256 amount) external onlyOwner {
        require(recipient != address(0), "recipient required");
        require(amount <= address(this).balance, "insufficient balance");

        recipient.transfer(amount);
        emit NativeWithdrawn(recipient, amount);
    }

    receive() external payable {}

    function requestAudit(address executor, string calldata messagesJson)
        external
        returns (uint256 auditId, bool hasError, bytes memory completionData)
    {
        require(executor != address(0), "executor required");
        require(bytes(messagesJson).length > 0, "messages required");
        require(bytes(messagesJson).length <= 9000, "messages too large");

        bytes memory input = abi.encode(
            executor,
            new bytes[](0),
            uint256(300),
            new bytes[](0),
            bytes(""),
            messagesJson,
            MODEL,
            int256(0),
            "",
            false,
            int256(4096),
            "",
            "",
            uint256(1),
            true,
            int256(0),
            "medium",
            bytes(""),
            int256(-1),
            "auto",
            "",
            false,
            int256(300),
            bytes(""),
            bytes(""),
            int256(-1),
            int256(1000),
            "",
            false,
            StorageRef("", "", "")
        );

        (bool success, bytes memory result) = LLM_PRECOMPILE.call(input);
        require(success, "LLM precompile failed");

        (, bytes memory actualOutput) = abi.decode(result, (bytes, bytes));

        bytes memory modelMetadata;
        string memory errorMessage;
        (hasError, completionData, modelMetadata, errorMessage, ) =
            abi.decode(actualOutput, (bool, bytes, bytes, string, StorageRef));

        auditId = nextAuditId++;
        auditResults[auditId] = AuditResult({
            requester: msg.sender,
            executor: executor,
            hasError: hasError,
            completionData: completionData,
            errorMessage: errorMessage,
            completedAt: block.number
        });

        emit AuditCompleted(auditId, msg.sender, executor, hasError, completionData, errorMessage);
    }

    function getAuditResult(uint256 auditId)
        external
        view
        returns (
            address requester,
            address executor,
            bool hasError,
            bytes memory completionData,
            string memory errorMessage,
            uint256 completedAt
        )
    {
        AuditResult storage result = auditResults[auditId];
        return (
            result.requester,
            result.executor,
            result.hasError,
            result.completionData,
            result.errorMessage,
            result.completedAt
        );
    }
}
