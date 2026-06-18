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

  if (!privateKey) {
    throw new Error("PRIVATE_KEY not found in env.");
  }

  const artifact = JSON.parse(fs.readFileSync(path.join(root, "artifacts", "RitualAuditConsumer.json"), "utf8"));
  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const wallet = new ethers.Wallet(privateKey, provider);
  const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode, wallet);
  const contract = await factory.deploy();

  console.log(JSON.stringify({ deployer: wallet.address, txHash: contract.deploymentTransaction().hash }, null, 2));
  await contract.waitForDeployment();

  const address = await contract.getAddress();
  fs.writeFileSync(path.join(root, "deployed-consumer.json"), JSON.stringify({ address, deployer: wallet.address }, null, 2));
  console.log(JSON.stringify({ address }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
