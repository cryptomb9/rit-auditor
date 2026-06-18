const { ethers } = require("ethers");

process.env.NODE_TLS_REJECT_UNAUTHORIZED = process.env.NODE_TLS_REJECT_UNAUTHORIZED || "0";

const abi = ethers.AbiCoder.defaultAbiCoder();

async function main() {
  const hash = process.argv[2];
  if (!hash) throw new Error("usage: node scripts/debug-direct-receipt.js <txHash>");

  const response = await fetch("https://rpc.ritualfoundation.org", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getTransactionReceipt", params: [hash] })
  });
  const payload = await response.json();
  const output = payload.result.spcCalls[0].output;
  console.log({ status: payload.result.status, blockNumber: payload.result.blockNumber, outputBytes: (output.length - 2) / 2 });

  const top = abi.decode(["bool", "bytes", "bytes", "string", "tuple(string,string,string)"], output);
  console.log({ hasError: top[0], completionBytes: (top[1].length - 2) / 2, modelMetadataBytes: (top[2].length - 2) / 2, errorMessage: top[3], history: top[4] });

  const completion = abi.decode(["string", "string", "uint256", "string", "string", "string", "uint256", "bytes[]", "bytes"], top[1]);
  console.log({
    id: completion[0],
    object: completion[1],
    created: completion[2].toString(),
    model: completion[3],
    serviceTier: completion[4],
    systemFingerprint: completion[5],
    choicesCount: completion[6].toString(),
    choices: completion[7].length,
    usageBytes: (completion[8].length - 2) / 2
  });

  const choice = abi.decode(["uint256", "string", "bytes"], completion[7][0]);
  console.log({ index: choice[0].toString(), finishReason: choice[1], messageBytes: (choice[2].length - 2) / 2 });
  const message = abi.decode(["string", "string", "string", "uint256", "bytes[]"], choice[2]);
  console.log({ role: message[0], content: message[1], refusal: message[2], toolCallsCount: message[3].toString(), toolCalls: message[4].length });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
