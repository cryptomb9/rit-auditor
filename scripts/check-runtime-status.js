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
  const forwarder = process.env.NEXT_PUBLIC_RITUAL_AUDIT_CONSUMER_ADDRESS || localEnv.NEXT_PUBLIC_RITUAL_AUDIT_CONSUMER_ADDRESS;

  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const wallet = privateKey ? new ethers.Wallet(privateKey, provider) : null;
  const artifact = JSON.parse(fs.readFileSync(path.join(root, "artifacts", "RitualAuditConsumer.json"), "utf8"));
  const consumer = new ethers.Contract(forwarder, artifact.abi, provider);
  const ritualWallet = new ethers.Contract(
    "0x532F0dF0896F353d8C3DD8cc134e8129DA2a3948",
    ["function balanceOf(address account) view returns (uint256)", "function lockUntil(address account) view returns (uint256)"],
    provider
  );
  const tracker = new ethers.Contract(
    "0xC069FFCa0389f44eCA2C626e55491b0ab045AEF5",
    ["function hasPendingJobForSender(address sender) view returns (bool)"],
    provider
  );

  const [block, latestNonce, pendingNonce, pendingJob, signerPendingJob, state, signerNativeBalance, signerWalletBalance, signerLockUntil] = await Promise.all([
    provider.getBlockNumber(),
    wallet ? provider.getTransactionCount(wallet.address, "latest") : null,
    wallet ? provider.getTransactionCount(wallet.address, "pending") : null,
    tracker.hasPendingJobForSender(forwarder).catch((error) => `error: ${error.shortMessage || error.message}`),
    wallet ? tracker.hasPendingJobForSender(wallet.address).catch((error) => `error: ${error.shortMessage || error.message}`) : null,
    consumer.getForwarderWalletState(),
    wallet ? provider.getBalance(wallet.address) : null,
    wallet ? ritualWallet.balanceOf(wallet.address) : null,
    wallet ? ritualWallet.lockUntil(wallet.address) : null
  ]);

  console.log(
    JSON.stringify(
      {
        block,
        signer: wallet?.address || null,
        signerNativeBalance: signerNativeBalance === null ? null : ethers.formatEther(signerNativeBalance),
        signerRitualWalletBalance: signerWalletBalance === null ? null : ethers.formatEther(signerWalletBalance),
        signerLockUntil: signerLockUntil === null ? null : signerLockUntil.toString(),
        latestNonce,
        pendingNonce,
        forwarder,
        forwarderBalance: ethers.formatEther(state[0]),
        lockUntil: state[1].toString(),
        forwarderPendingJob: pendingJob,
        signerPendingJob
      },
      null,
      2
    )
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
