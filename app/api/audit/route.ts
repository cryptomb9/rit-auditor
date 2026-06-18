import { NextResponse } from "next/server";
import { AbiCoder, Contract, ethers } from "ethers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

if (process.env.NODE_ENV !== "production" && !process.env.NODE_TLS_REJECT_UNAUTHORIZED) {
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
}

type AuditVerdict = "Low Risk" | "Medium Risk" | "High Risk" | "Critical";

type RitualAuditReport = {
  score: number;
  verdict: AuditVerdict;
  critical: string[];
  medium: string[];
  low: string[];
  adminRisks: string[];
  tokenRisks: string[];
  fixes: string[];
  summary: string;
  ritualJobId: string;
  verificationStatus: string;
};

const abi = AbiCoder.defaultAbiCoder();

const RITUAL_RPC_URL = process.env.RITUAL_RPC_URL || "https://rpc.ritualfoundation.org";
const LLM_PRECOMPILE = "0x0000000000000000000000000000000000000802";
const RITUAL_WALLET = "0x532F0dF0896F353d8C3DD8cc134e8129DA2a3948";
const TEE_SERVICE_REGISTRY = "0x9644e8562cE0Fe12b4deeC4163c064A8862Bf47F";
const RITUAL_MODEL = "zai-org/GLM-4.7-FP8";
const AUDIT_TTL_BLOCKS = 300n;
const MAX_COMPLETION_TOKENS = 1024n;
const MAX_SOLIDITY_PROMPT_CHARS = 24000;

const registryAbi = [
  "function getServicesByCapability(uint8 capability, bool checkValidity) view returns (tuple(tuple(address paymentAddress,address teeAddress,uint8 teeType,bytes publicKey,string endpoint,bytes32 certPubKeyHash,uint8 capability) node,bool isValid,bytes32 workloadId)[] services)",
  "function pickServiceByCapability(uint8 capability, bool checkValidity, uint256 seed, uint256 maxProbes) view returns (address teeAddress, bool found)",
  "function getIndexedServiceCountByCapability(uint8 capability) view returns (uint256 count)",
  "function getIndexedServiceByCapabilityAt(uint8 capability, uint256 index) view returns (address teeAddress)"
];

const ritualWalletAbi = [
  "function balanceOf(address account) view returns (uint256)",
  "function lockUntil(address account) view returns (uint256)"
];

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const contractCode = typeof body.contractCode === "string" ? body.contractCode : "";

    if (!contractCode.trim()) {
      return NextResponse.json({ error: "Paste Solidity contract code before running the Ritual audit." }, { status: 400 });
    }

    if (contractCode.trim().length < 120 || !/contract\s+\w+/i.test(contractCode)) {
      return NextResponse.json({ error: "The Solidity input is too short. Paste a complete contract before auditing." }, { status: 400 });
    }

    const privateKey = process.env.RITUAL_PRIVATE_KEY || process.env.PRIVATE_KEY;
    if (!privateKey) {
      return NextResponse.json(
        { error: "Server Ritual broadcaster is not configured. Set RITUAL_PRIVATE_KEY in .env.local or Vercel environment variables." },
        { status: 500 }
      );
    }

    const provider = new ethers.JsonRpcProvider(RITUAL_RPC_URL);
    const wallet = new ethers.Wallet(privateKey, provider);

    await assertServerWalletReady(provider, wallet.address);

    const executor = await pickLlmExecutor(provider);
    const calldata = buildLlmAuditCallData(executor, contractCode);
    const txHash = await signAndBroadcast(wallet, calldata);

    return NextResponse.json({
      txHash,
      executor,
      sender: wallet.address,
      pending: true
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Ritual audit failed.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

async function signAndBroadcast(wallet: ethers.Wallet, calldata: string) {
  const nonceHex = await ritualRpc("eth_getTransactionCount", [wallet.address, "pending"]);
  const nonce = Number(BigInt(String(nonceHex)));
  const raw = await wallet.signTransaction({
    type: 2,
    chainId: 1979,
    nonce,
    to: LLM_PRECOMPILE,
    value: 0n,
    data: calldata,
    gasLimit: 3_000_000n,
    maxFeePerGas: 30_000_000_000n,
    maxPriorityFeePerGas: 2_000_000_000n
  });

  const txHash = String(await ritualRpc("eth_sendRawTransaction", [raw]));

  for (let attempt = 0; attempt < 8; attempt += 1) {
    const tx = await ritualRpc("eth_getTransactionByHash", [txHash]);
    if (tx) return txHash;
    await new Promise((resolve) => setTimeout(resolve, 1200));
  }

  throw new Error(`Official Ritual RPC returned tx hash ${txHash}, but could not find it afterward. The transaction was dropped before indexing.`);
}

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const txHash = searchParams.get("txHash") || "";

    if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
      return NextResponse.json({ error: "Valid txHash query parameter is required." }, { status: 400 });
    }

    const receipt = await ritualRpc("eth_getTransactionReceipt", [txHash]);
    if (!receipt) {
      const tx = await ritualRpc("eth_getTransactionByHash", [txHash]);
      return NextResponse.json({ pending: true, seen: Boolean(tx), txHash });
    }

    const status = typeof receipt.status === "string" ? receipt.status.toLowerCase() : "";
    if (status && status !== "0x1") {
      return NextResponse.json({ pending: false, txHash, error: "Ritual transaction reverted on-chain." }, { status: 500 });
    }

    const actualOutput = extractLlmActualOutput(receipt);
    if (!actualOutput) {
      return NextResponse.json({ pending: true, seen: true, txHash, message: "Receipt found; waiting for Ritual async output." });
    }

    const content = decodeLlmContent(actualOutput);
    const report = normalizeAuditJson(content);

    return NextResponse.json({
      pending: false,
      txHash,
      report: {
        ...report,
        ritualJobId: txHash,
        verificationStatus: "Settled on Ritual Chain through server broadcaster"
      }
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Ritual audit status check failed.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

async function pickLlmExecutor(provider: ethers.JsonRpcProvider) {
  const envExecutor = process.env.NEXT_PUBLIC_RITUAL_EXECUTOR_ADDRESS || process.env.RITUAL_EXECUTOR_ADDRESS;
  if (envExecutor && ethers.isAddress(envExecutor)) return envExecutor;

  const registry = new Contract(TEE_SERVICE_REGISTRY, registryAbi, provider);

  try {
    const services = await registry.getServicesByCapability(1, true);
    for (const service of Array.isArray(services) ? services : []) {
      const teeAddress = String(service?.node?.teeAddress || service?.[0]?.teeAddress || service?.[0]?.[1] || "");
      const isValid = service?.isValid ?? service?.[1] ?? true;
      if (isValid && ethers.isAddress(teeAddress) && teeAddress !== ethers.ZeroAddress) return teeAddress;
    }
  } catch {
    // Fall through to older helpers.
  }

  try {
    const [teeAddress, found] = await registry.pickServiceByCapability(1, true, BigInt(Date.now()), 32);
    if (found && ethers.isAddress(teeAddress) && teeAddress !== ethers.ZeroAddress) return teeAddress;
  } catch {
    // Fall through to indexed lookup.
  }

  const count = await registry.getIndexedServiceCountByCapability(1);
  if (count > 0n) {
    const teeAddress = await registry.getIndexedServiceByCapabilityAt(1, 0);
    if (ethers.isAddress(teeAddress) && teeAddress !== ethers.ZeroAddress) return teeAddress;
  }

  throw new Error("No live Ritual LLM executor found.");
}

async function assertServerWalletReady(provider: ethers.JsonRpcProvider, account: string) {
  const [nativeBalance, blockNumber] = await Promise.all([provider.getBalance(account), provider.getBlockNumber()]);
  if (nativeBalance <= 0n) {
    throw new Error("Server Ritual wallet has no native RITUAL for gas.");
  }

  const wallet = new Contract(RITUAL_WALLET, ritualWalletAbi, provider);
  const [ritualBalance, lockUntil] = await Promise.all([wallet.balanceOf(account), wallet.lockUntil(account)]);
  const requiredLock = BigInt(blockNumber) + AUDIT_TTL_BLOCKS;

  if (BigInt(ritualBalance) <= 0n) {
    throw new Error("Server Ritual wallet has no RitualWallet deposit for inference fees.");
  }

  if (BigInt(lockUntil) < requiredLock) {
    throw new Error(`Server RitualWallet lock is too short. lockUntil=${lockUntil.toString()}, required>=${requiredLock.toString()}.`);
  }
}

function buildLlmAuditCallData(executor: string, contractCode: string) {
  const messagesJson = JSON.stringify([
    {
      role: "system",
      content:
        "You are a Solidity security auditor. Return JSON only. No markdown. Include score 0-100, verdict, critical, medium, low, adminRisks, tokenRisks, fixes, summary."
    },
    {
      role: "user",
      content: compactSolidityForPrompt(contractCode)
    }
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
      executor, [], AUDIT_TTL_BLOCKS, [], "0x",
      messagesJson,
      RITUAL_MODEL,
      0n, "", false, MAX_COMPLETION_TOKENS, "", "",
      1n, true, 0n, "medium", "0x", -1n, "auto", "", false,
      700n, "0x", "0x", -1n, 1000n, "", false,
      ["", "", ""]
    ]
  );
}

function compactSolidityForPrompt(source: string) {
  const compact = source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/.*$/gm, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (compact.length <= MAX_SOLIDITY_PROMPT_CHARS) return compact;
  return `${compact.slice(0, MAX_SOLIDITY_PROMPT_CHARS)}\n\n/* Truncated by client for Ritual LLM context and calldata limits. */`;
}

async function ritualRpc(method: string, params: unknown[]) {
  const response = await fetch(RITUAL_RPC_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params })
  });
  const payload = await response.json();
  if (payload.error) throw new Error(payload.error.message || `Ritual RPC ${method} failed.`);
  return payload.result;
}

function extractLlmActualOutput(receipt: Record<string, unknown>) {
  const spcCalls = receipt.spcCalls;
  if (!Array.isArray(spcCalls)) return null;

  for (const call of spcCalls) {
    if (!call || typeof call !== "object") continue;
    const record = call as Record<string, unknown>;
    const address = typeof record.address === "string" ? record.address : "";
    if (address.toLowerCase() !== LLM_PRECOMPILE.toLowerCase()) continue;

    const output = typeof record.output === "string" ? record.output : "";
    if (!output) continue;
    return unwrapShortRunningOutput(output);
  }

  return null;
}

function unwrapShortRunningOutput(output: string) {
  const firstWord = output.slice(2, 66);
  if (firstWord === "0".repeat(64) || firstWord === `${"0".repeat(63)}1`) return output;

  try {
    const [, actual] = abi.decode(["bytes", "bytes"], output);
    return actual as string;
  } catch {
    return output;
  }
}

function decodeLlmContent(actualOutput: string) {
  const [hasError, completionData, , errorMessage] = abi.decode(["bool", "bytes", "bytes", "string", "tuple(string,string,string)"], actualOutput);
  if (Boolean(hasError)) {
    throw new Error(`Ritual LLM error: ${String(errorMessage || "unknown executor/model error")}`);
  }

  const [, , , , , , choicesCount, choicesData] = abi.decode(["string", "string", "uint256", "string", "string", "string", "uint256", "bytes[]", "bytes"], completionData as string);
  if (choicesCount === 0n || !Array.isArray(choicesData) || !choicesData[0]) {
    throw new Error("Ritual LLM returned no completion choices.");
  }

  const [, finishReason, messageData] = abi.decode(["uint256", "string", "bytes"], choicesData[0]);
  const [, content] = abi.decode(["string", "string", "string", "uint256", "bytes[]"], messageData as string);

  if (String(finishReason).toLowerCase() === "length") {
    throw new Error("Ritual LLM stopped because the output token limit was reached. Try a shorter contract.");
  }

  if (!content || typeof content !== "string") {
    throw new Error("Ritual LLM returned an empty audit result.");
  }

  return content;
}

function normalizeAuditJson(content: string): RitualAuditReport {
  const cleaned = content
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/```$/i, "")
    .trim();

  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  const jsonText = start >= 0 && end >= start ? cleaned.slice(start, end + 1) : cleaned;
  const parsed = JSON.parse(jsonText) as Partial<RitualAuditReport> & Record<string, unknown>;

  return {
    score: clampScore(Number(parsed.score ?? 0)),
    verdict: normalizeVerdict(parsed.verdict),
    critical: normalizeStringArray(parsed.critical),
    medium: normalizeStringArray(parsed.medium),
    low: normalizeStringArray(parsed.low).concat(normalizeStringArray(parsed.issues)),
    adminRisks: normalizeStringArray(parsed.adminRisks),
    tokenRisks: normalizeStringArray(parsed.tokenRisks),
    fixes: normalizeStringArray(parsed.fixes),
    summary: typeof parsed.summary === "string" ? parsed.summary : "No summary returned by Ritual.",
    ritualJobId: "",
    verificationStatus: ""
  };
}

function normalizeStringArray(value: unknown) {
  if (Array.isArray(value)) return value.map((item) => String(item)).filter(Boolean);
  if (typeof value === "string" && value.trim()) return [value.trim()];
  return [];
}

function normalizeVerdict(value: unknown): AuditVerdict {
  const text = typeof value === "string" ? value.toLowerCase() : "";
  if (text.includes("critical")) return "Critical";
  if (text.includes("high")) return "High Risk";
  if (text.includes("medium")) return "Medium Risk";
  return "Low Risk";
}

function clampScore(value: number) {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}
