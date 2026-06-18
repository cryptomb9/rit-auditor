const fs = require("fs");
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
  const env = { ...readEnv(".env.local"), ...readEnv("C:/Users/M-Babalola/Desktop/ritual-jigsaw/.env.local") };
  const provider = new ethers.JsonRpcProvider(env.RITUAL_RPC_URL || "https://rpc.ritualfoundation.org");
  const wallet = new ethers.Wallet(env.PRIVATE_KEY, provider);
  const from = wallet.address.toLowerCase();
  const targetNonce = process.argv[2] ? Number(process.argv[2]) : null;
  const argMinBlock = process.argv[3] ? Number(process.argv[3]) : null;
  const argMaxBlock = process.argv[4] ? Number(process.argv[4]) : null;
  const latest = await provider.getBlockNumber();
  const matches = [];

  const rpcUrl = env.RITUAL_RPC_URL || "https://rpc.ritualfoundation.org";
  const minBlock = argMinBlock ?? Math.max(0, latest - 25000);
  const maxBlock = argMaxBlock ?? latest;
  const batchSize = 100;

  for (let high = maxBlock; high > minBlock && matches.length < 10; high -= batchSize) {
    const low = Math.max(minBlock, high - batchSize + 1);
    const requests = [];

    for (let blockNumber = high; blockNumber >= low; blockNumber -= 1) {
      requests.push({
        jsonrpc: "2.0",
        id: blockNumber,
        method: "eth_getBlockByNumber",
        params: [`0x${blockNumber.toString(16)}`, true]
      });
    }

    const response = await fetch(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(requests)
    });
    const payload = await response.json();

    for (const item of payload) {
      const blockNumber = item.id;
      const block = item.result;
      if (!block) continue;

      for (const tx of block.transactions || []) {
        if (String(tx.from).toLowerCase() !== from) continue;
        const nonce = Number(BigInt(tx.nonce));
        if (targetNonce !== null && nonce !== targetNonce) continue;
        matches.push({
          blockNumber,
          hash: tx.hash,
          nonce,
          to: tx.to,
          inputPrefix: String(tx.input || "").slice(0, 10)
        });
      }
    }
  }

  console.log(JSON.stringify({ signer: wallet.address, latest, targetNonce, minBlock, maxBlock, matches }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
