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

async function main() {
  const root = path.resolve(__dirname, "..");
  const localEnv = readEnv(path.join(root, ".env.local"));
  const jigsawEnv = readEnv("C:/Users/M-Babalola/Desktop/ritual-jigsaw/.env.local");
  const privateKey = process.env.PRIVATE_KEY || localEnv.PRIVATE_KEY || jigsawEnv.PRIVATE_KEY;
  const rpcUrl = process.env.RITUAL_RPC_URL || localEnv.RITUAL_RPC_URL || jigsawEnv.RITUAL_RPC_URL || "https://rpc.ritualfoundation.org";
  const amount = process.env.FORWARDER_FUND_AMOUNT || localEnv.FORWARDER_FUND_AMOUNT || "0.35";
  const lockDuration = BigInt(process.env.FORWARDER_LOCK_DURATION || localEnv.FORWARDER_LOCK_DURATION || "100000");

  if (!privateKey) {
    throw new Error("PRIVATE_KEY not found in env.");
  }

  const deployment = JSON.parse(fs.readFileSync(path.join(root, "deployed-consumer.json"), "utf8"));
  const artifact = JSON.parse(fs.readFileSync(path.join(root, "artifacts", "RitualAuditConsumer.json"), "utf8"));
  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const wallet = new ethers.Wallet(privateKey, provider);
  const contract = new ethers.Contract(deployment.address, artifact.abi, wallet);
  const tx = await contract.fundRitualWallet(lockDuration, { value: ethers.parseEther(amount) });

  console.log(JSON.stringify({ forwarder: deployment.address, amount, txHash: tx.hash }, null, 2));
  const receipt = await tx.wait();
  console.log(JSON.stringify({ status: receipt.status, blockNumber: receipt.blockNumber }, null, 2));

  const [balance, lockedUntil] = await contract.getForwarderWalletState();
  console.log(JSON.stringify({ balance: ethers.formatEther(balance), lockedUntil: lockedUntil.toString() }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
