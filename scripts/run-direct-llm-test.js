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

async function main() {
  const root = path.resolve(__dirname, "..");
  const localEnv = readEnv(path.join(root, ".env.local"));
  const jigsawEnv = readEnv("C:/Users/M-Babalola/Desktop/ritual-jigsaw/.env.local");
  const privateKey = process.env.PRIVATE_KEY || localEnv.PRIVATE_KEY || jigsawEnv.PRIVATE_KEY;
  const rpcUrl = process.env.RITUAL_RPC_URL || localEnv.RITUAL_RPC_URL || jigsawEnv.RITUAL_RPC_URL || "https://rpc.ritualfoundation.org";

  if (!privateKey) throw new Error("PRIVATE_KEY not found in env.");

  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const wallet = new ethers.Wallet(privateKey, provider);
  const executor = await pickExecutor(provider);
  const abi = ethers.AbiCoder.defaultAbiCoder();
  const messagesJson = JSON.stringify([
    { role: "system", content: "Return JSON only." },
    { role: "user", content: "Return {\"ok\":true,\"summary\":\"direct test\"}." }
  ]);

  const data = abi.encode(
    [
      "address",
      "bytes[]",
      "uint256",
      "bytes[]",
      "bytes",
      "string",
      "string",
      "int256",
      "string",
      "bool",
      "int256",
      "string",
      "string",
      "uint256",
      "bool",
      "int256",
      "string",
      "bytes",
      "int256",
      "string",
      "string",
      "bool",
      "int256",
      "bytes",
      "bytes",
      "int256",
      "int256",
      "string",
      "bool",
      "tuple(string,string,string)"
    ],
    [
      executor,
      [],
      300n,
      [],
      "0x",
      messagesJson,
      "zai-org/GLM-4.7-FP8",
      0n,
      "",
      false,
      1024n,
      "",
      "",
      1n,
      true,
      0n,
      "medium",
      "0x",
      -1n,
      "auto",
      "",
      false,
      300n,
      "0x",
      "0x",
      -1n,
      1000n,
      "",
      false,
      ["", "", ""]
    ]
  );

  console.log(JSON.stringify({ step: "directPreflight", signer: wallet.address, executor, bytes: data.length / 2 - 1 }, null, 2));
  const tx = await wallet.sendTransaction({
    to: "0x0000000000000000000000000000000000000802",
    data,
    gasLimit: 3_000_000
  });
  console.log(JSON.stringify({ step: "directSubmitted", txHash: tx.hash }, null, 2));
  const receipt = await tx.wait();
  console.log(JSON.stringify({ step: "directReceipt", hash: receipt.hash, status: receipt.status, blockNumber: receipt.blockNumber, gasUsed: receipt.gasUsed.toString(), logs: receipt.logs.length }, null, 2));
}

main().catch((error) => {
  console.error(JSON.stringify({ step: "directFailed", message: error.shortMessage || error.message, code: error.code || null, data: error.data || null }, null, 2));
  process.exit(1);
});
