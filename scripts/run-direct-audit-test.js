const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

process.env.NODE_TLS_REJECT_UNAUTHORIZED = process.env.NODE_TLS_REJECT_UNAUTHORIZED || "0";

const abi = ethers.AbiCoder.defaultAbiCoder();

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

async function rpc(rpcUrl, method, params) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const response = await fetch(rpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params })
      });
      const payload = await response.json();
      if (payload.error) throw new Error(payload.error.message || `${method} failed`);
      return payload.result;
    } catch (error) {
      if (attempt === 4) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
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
  if (found && ethers.isAddress(teeAddress) && teeAddress !== ethers.ZeroAddress) return teeAddress;

  const count = await registry.getIndexedServiceCountByCapability(1);
  if (count === 0n) throw new Error("No Ritual LLM executor found.");
  return registry.getIndexedServiceByCapabilityAt(1, 0);
}

async function waitForReceipt(rpcUrl, txHash) {
  for (let attempt = 0; attempt < 180; attempt += 1) {
    const receipt = await rpc(rpcUrl, "eth_getTransactionReceipt", [txHash]);
    if (receipt) return receipt;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  return null;
}

function decodeCompletion(receipt) {
  const call = receipt.spcCalls?.find((item) => String(item.address).toLowerCase() === "0x0000000000000000000000000000000000000802");
  if (!call?.output) throw new Error("No LLM spcCalls output found.");

  let actualOutput = call.output;
  const firstWord = actualOutput.slice(2, 66);
  if (firstWord !== "0".repeat(64) && firstWord !== `${"0".repeat(63)}1`) {
    try {
      [, actualOutput] = abi.decode(["bytes", "bytes"], call.output);
    } catch {
      // Direct raw receipts usually expose actual output directly.
    }
  }

  const [hasError, completionData, , errorMessage] = abi.decode(["bool", "bytes", "bytes", "string", "tuple(string,string,string)"], actualOutput);
  if (hasError) throw new Error(`Ritual LLM error: ${errorMessage || "unknown error"}`);

  const [, , , , , , choicesCount, choicesData] = abi.decode(
    ["string", "string", "uint256", "string", "string", "string", "uint256", "bytes[]", "bytes"],
    completionData
  );
  if (choicesCount === 0n || !choicesData[0]) throw new Error("No completion choices returned.");

  const [, finishReason, messageData] = abi.decode(["uint256", "string", "bytes"], choicesData[0]);
  const [, content] = abi.decode(["string", "string", "string", "uint256", "bytes[]"], messageData);
  return { finishReason, content: String(content) };
}

function buildCalldata(executor, contractCode) {
  const prompt = "Audit Solidity. Return minified JSON only: score, verdict, issues, fixes, summary.";

  const messagesJson = JSON.stringify([
    { role: "system", content: prompt },
    { role: "user", content: contractCode }
  ]);

  return abi.encode(
    [
      "address", "bytes[]", "uint256", "bytes[]", "bytes",
      "string", "string", "int256", "string", "bool", "int256", "string", "string",
      "uint256", "bool", "int256", "string", "bytes", "int256", "string", "string", "bool",
      "int256", "bytes", "bytes", "int256", "int256", "string", "bool",
      "tuple(string,string,string)"
    ],
    [
      executor, [], 300n, [], "0x",
      messagesJson,
      "zai-org/GLM-4.7-FP8",
      0n, "", false, 1024n, "", "",
      1n, true, 0n, "medium", "0x", -1n, "auto", "", false,
      300n, "0x", "0x", -1n, 1000n, "", false,
      ["", "", ""]
    ]
  );
}

async function main() {
  const root = path.resolve(__dirname, "..");
  const env = { ...readEnv(path.join(root, ".env.local")), ...readEnv("C:/Users/M-Babalola/Desktop/ritual-jigsaw/.env.local") };
  const rpcUrl = process.env.RITUAL_RPC_URL || env.RITUAL_RPC_URL || "https://rpc.ritualfoundation.org";
  const privateKey = process.env.PRIVATE_KEY || env.PRIVATE_KEY;
  if (!privateKey) throw new Error("PRIVATE_KEY not found.");

  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const wallet = new ethers.Wallet(privateKey, provider);
  const executor = await pickExecutor(provider);
  const sampleContract = "pragma solidity ^0.8.20; contract T { address public owner; constructor(){ owner=msg.sender; } function mint(address to,uint amount) external { require(msg.sender==owner); } }";
  const data = buildCalldata(executor, sampleContract);

  console.log(JSON.stringify({ step: "preflight", signer: wallet.address, executor, payloadBytes: (data.length - 2) / 2 }, null, 2));
  const tx = await wallet.sendTransaction({
    to: "0x0000000000000000000000000000000000000802",
    data,
    gasLimit: 3_000_000
  });
  console.log(JSON.stringify({ step: "submitted", txHash: tx.hash }, null, 2));

  const receipt = await waitForReceipt(rpcUrl, tx.hash);
  if (!receipt) throw new Error(`No receipt after wait: ${tx.hash}`);
  console.log(JSON.stringify({ step: "receipt", status: receipt.status, blockNumber: receipt.blockNumber, spcCalls: receipt.spcCalls?.length || 0 }, null, 2));

  const result = decodeCompletion(receipt);
  console.log(JSON.stringify({ step: "completion", finishReason: result.finishReason, content: result.content }, null, 2));
  JSON.parse(result.content);
  console.log(JSON.stringify({ step: "jsonParse", ok: true }, null, 2));
}

main().catch((error) => {
  console.error(JSON.stringify({ step: "failed", message: error.shortMessage || error.message, code: error.code || null, data: error.data || null }, null, 2));
  process.exit(1);
});
