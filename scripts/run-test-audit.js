const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

process.env.NODE_TLS_REJECT_UNAUTHORIZED = process.env.NODE_TLS_REJECT_UNAUTHORIZED || "0";

function readEnv(filePath) {
  if (!fs.existsSync(filePath)) return {};

  return Object.fromEntries(
    fs
      .readFileSync(filePath, "utf8")
      .split(/\r?\n/)
      .map((line) => line.match(/^\s*([^#=]+)=(.*)$/))
      .filter(Boolean)
      .map((match) => [match[1], match[2].trim().replace(/^['"]|['"]$/g, "")])
  );
}

function decodeCompletionContent(completionData) {
  const abi = ethers.AbiCoder.defaultAbiCoder();
  const [, , , , , , choicesCount, choicesData] = abi.decode(
    ["string", "string", "uint256", "string", "string", "string", "uint256", "bytes[]", "bytes"],
    completionData
  );

  if (choicesCount === 0n || !Array.isArray(choicesData) || !choicesData[0]) {
    return "";
  }

  const [, finishReason, messageData] = abi.decode(["uint256", "string", "bytes"], choicesData[0]);
  const [, content] = abi.decode(["string", "string", "string", "uint256", "bytes[]"], messageData);
  return JSON.stringify({ finishReason, content: String(content).slice(0, 1200) }, null, 2);
}

async function pickExecutor(provider) {
  const registry = new ethers.Contract(
    "0x9644e8562cE0Fe12b4deeC4163c064A8862Bf47F",
    [
      "function pickServiceByCapability(uint8 capability, bool checkValidity, uint256 seed, uint256 maxProbes) view returns (address teeAddress, bool found)",
      "function getIndexedServiceCountByCapability(uint8 capability) view returns (uint256 count)",
      "function getIndexedServiceByCapabilityAt(uint8 capability, uint256 index) view returns (address teeAddress)"
    ],
    provider
  );

  const [teeAddress, found] = await registry.pickServiceByCapability(1, true, BigInt(Date.now()), 32);
  if (found && ethers.isAddress(teeAddress) && teeAddress !== ethers.ZeroAddress) {
    return teeAddress;
  }

  const count = await registry.getIndexedServiceCountByCapability(1);
  if (count === 0n) throw new Error("No Ritual LLM executor found.");
  return registry.getIndexedServiceByCapabilityAt(1, 0);
}

async function main() {
  const root = path.resolve(__dirname, "..");
  const localEnv = readEnv(path.join(root, ".env.local"));
  const jigsawEnv = readEnv("C:/Users/M-Babalola/Desktop/ritual-jigsaw/.env.local");
  const privateKey = process.env.PRIVATE_KEY || localEnv.PRIVATE_KEY || jigsawEnv.PRIVATE_KEY;
  const rpcUrl = process.env.RITUAL_RPC_URL || localEnv.RITUAL_RPC_URL || jigsawEnv.RITUAL_RPC_URL || "https://rpc.ritualfoundation.org";
  const forwarder = process.env.NEXT_PUBLIC_RITUAL_AUDIT_CONSUMER_ADDRESS || localEnv.NEXT_PUBLIC_RITUAL_AUDIT_CONSUMER_ADDRESS;

  if (!privateKey) throw new Error("PRIVATE_KEY not found in env.");
  if (!ethers.isAddress(forwarder)) throw new Error("NEXT_PUBLIC_RITUAL_AUDIT_CONSUMER_ADDRESS is not configured.");

  const artifact = JSON.parse(fs.readFileSync(path.join(root, "artifacts", "RitualAuditConsumer.json"), "utf8"));
  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const wallet = new ethers.Wallet(privateKey, provider);
  const consumer = new ethers.Contract(forwarder, artifact.abi, wallet);

  const sampleContract = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

contract TinyToken {
    mapping(address => uint256) public balanceOf;
    address public owner;

    constructor() {
        owner = msg.sender;
        balanceOf[msg.sender] = 1000 ether;
    }

    function mint(address to, uint256 amount) external {
        require(msg.sender == owner, "owner");
        balanceOf[to] += amount;
    }
}`;

  const messagesJson = JSON.stringify([
    {
      role: "system",
      content: "You are a smart contract security screener. Return structured JSON only. Do not include markdown."
    },
    {
      role: "user",
      content: `Audit this Solidity contract and return JSON with score, verdict, critical, medium, low, adminRisks, tokenRisks, fixes, summary:\n\n${sampleContract}`
    }
  ]);

  const block = await provider.getBlockNumber();
  const [balance, lockUntil] = await consumer.getForwarderWalletState();
  console.log(
    JSON.stringify(
      {
        step: "preflight",
        signer: wallet.address,
        forwarder,
        block,
        forwarderBalance: ethers.formatEther(balance),
        lockUntil: lockUntil.toString(),
        messagesBytes: new TextEncoder().encode(messagesJson).length
      },
      null,
      2
    )
  );

  const executor = await pickExecutor(provider);
  console.log(JSON.stringify({ step: "executor", executor }, null, 2));

  try {
    const estimatedGas = await consumer.requestAudit.estimateGas(executor, messagesJson, { gasLimit: 5_000_000 });
    console.log(JSON.stringify({ step: "estimatedGas", gas: estimatedGas.toString() }, null, 2));
  } catch (error) {
    console.log(
      JSON.stringify(
        {
          step: "estimateGasSkipped",
          message: error.shortMessage || error.message
        },
        null,
        2
      )
    );
  }

  const tx = await consumer.requestAudit(executor, messagesJson, { gasLimit: 5_000_000 });
  console.log(JSON.stringify({ step: "submitted", txHash: tx.hash }, null, 2));

  const receipt = await tx.wait();
  console.log(
    JSON.stringify(
      {
        step: "receipt",
        hash: receipt.hash,
        status: receipt.status,
        blockNumber: receipt.blockNumber,
        gasUsed: receipt.gasUsed.toString(),
        logs: receipt.logs.length
      },
      null,
      2
    )
  );

  const auditEvent = receipt.logs
    .map((log) => {
      try {
        return consumer.interface.parseLog(log);
      } catch {
        return null;
      }
    })
    .find((event) => event?.name === "AuditCompleted");

  if (!auditEvent) throw new Error("AuditCompleted event missing.");

  console.log(
    JSON.stringify(
      {
        step: "auditEvent",
        auditId: auditEvent.args.auditId.toString(),
        requester: auditEvent.args.requester,
        executor: auditEvent.args.executor,
        hasError: auditEvent.args.hasError,
        errorMessage: auditEvent.args.errorMessage
      },
      null,
      2
    )
  );

  if (!auditEvent.args.hasError) {
    console.log(decodeCompletionContent(auditEvent.args.completionData));
  }
}

main().catch((error) => {
  console.error(
    JSON.stringify(
      {
        step: "failed",
        message: error.shortMessage || error.message,
        code: error.code || null,
        data: error.data || null
      },
      null,
      2
    )
  );
  process.exit(1);
});
