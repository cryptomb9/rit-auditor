"use client";

import { AbiCoder, BrowserProvider, Contract, ethers } from "ethers";

export type AuditVerdict = "Low Risk" | "Medium Risk" | "High Risk" | "Critical";

export type RitualAuditReport = {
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

export type RitualRunResult = {
  report: RitualAuditReport;
  txHash: string;
  executor: string;
};

export type RitualRunStatus = {
  phase: "wallet" | "preflight" | "executor" | "wallet-confirm" | "submitted" | "settlement" | "decode";
  message: string;
  txHash?: string;
};

type RitualReceipt = {
  logs?: readonly unknown[];
  status?: string | number | bigint | null;
};

type EthereumProvider = {
  request: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
  providers?: EthereumProvider[];
  isMetaMask?: boolean;
  isRabby?: boolean;
  isOkxWallet?: boolean;
  isOKExWallet?: boolean;
};

const abi = AbiCoder.defaultAbiCoder();

export const RITUAL_CHAIN_ID = 1979;
export const RITUAL_RPC_URL = "https://rpc.ritualfoundation.org";
export const LLM_PRECOMPILE = "0x0000000000000000000000000000000000000802";
export const RITUAL_WALLET = "0x532F0dF0896F353d8C3DD8cc134e8129DA2a3948";
export const ASYNC_JOB_TRACKER = "0xC069FFCa0389f44eCA2C626e55491b0ab045AEF5";
export const TEE_SERVICE_REGISTRY = "0x9644e8562cE0Fe12b4deeC4163c064A8862Bf47F";
export const RITUAL_MODEL = "zai-org/GLM-4.7-FP8";

const PRECOMPILE_CALLED_TOPIC = ethers.id("PrecompileCalled(address,bytes,bytes)");

const AUDIT_PROMPT =
  "You are a Solidity security auditor. Return JSON only. No markdown. No prose outside JSON. Include score 0-100, verdict, critical, medium, low, adminRisks, tokenRisks, fixes, summary.";

const registryAbi = [
  "function getServicesByCapability(uint8 capability, bool checkValidity) view returns (tuple(tuple(address paymentAddress,address teeAddress,uint8 teeType,bytes publicKey,string endpoint,bytes32 certPubKeyHash,uint8 capability) node,bool isValid,bytes32 workloadId)[] services)",
  "function pickServiceByCapability(uint8 capability, bool checkValidity, uint256 seed, uint256 maxProbes) view returns (address teeAddress, bool found)",
  "function getIndexedServiceCountByCapability(uint8 capability) view returns (uint256 count)",
  "function getIndexedServiceByCapabilityAt(uint8 capability, uint256 index) view returns (address teeAddress)"
];

const ritualWalletAbi = [
  "function deposit(uint256 lockDuration) payable",
  "function withdraw(uint256 amount)",
  "function balanceOf(address account) view returns (uint256)",
  "function lockUntil(address account) view returns (uint256)"
];

const asyncJobTrackerAbi = ["function hasPendingJobForSender(address sender) view returns (bool)"];
const RITUAL_AUDIT_TTL_BLOCKS = 300n;
const RITUAL_AUDIT_MAX_COMPLETION_TOKENS = 4096n;
const MAX_SOLIDITY_PROMPT_CHARS = 24000;

declare global {
  interface Window {
    ethereum?: EthereumProvider;
  }
}

export async function connectRitualWallet() {
  const ethereum = getInjectedProvider();

  if (!ethereum) {
    throw new Error("No wallet found. Install MetaMask, Rabby, OKX Wallet, or another injected wallet.");
  }

  await requestAccounts(ethereum);
  await switchToRitualChain(ethereum);

  const provider = new BrowserProvider(ethereum);
  const signer = await provider.getSigner();
  const account = await signer.getAddress();
  return { provider, signer, account, ethereum };
}

export async function getRitualWalletState(account: string) {
  const { provider } = await connectRitualWallet();
  const wallet = new Contract(RITUAL_WALLET, ritualWalletAbi, provider);
  const [balance, lockUntil] = await Promise.all([wallet.balanceOf(account), wallet.lockUntil(account)]);

  return {
    balance: ethers.formatEther(balance),
    lockUntil: lockUntil.toString()
  };
}

export async function depositForRitualInference(amount = "0.05", lockDurationBlocks = 20000n) {
  const { signer } = await connectRitualWallet();
  const wallet = new Contract(RITUAL_WALLET, ritualWalletAbi, signer);
  const tx = await wallet.deposit(lockDurationBlocks, { value: ethers.parseEther(amount) });
  await tx.wait();
  return tx.hash as string;
}

export async function withdrawRitualWalletBalance(amount: string) {
  const { signer } = await connectRitualWallet();
  const wallet = new Contract(RITUAL_WALLET, ritualWalletAbi, signer);
  const tx = await wallet.withdraw(ethers.parseEther(amount));
  await tx.wait();
  return tx.hash as string;
}

export async function runOnchainRitualAudit(contractCode: string, onStatus?: (status: RitualRunStatus) => void): Promise<RitualRunResult> {
  onStatus?.({ phase: "wallet", message: "Connecting wallet and switching to Ritual Chain..." });
  const { provider, account, ethereum } = await connectRitualWallet();

  onStatus?.({ phase: "preflight", message: "Checking direct Ritual LLM precompile readiness..." });
  const pending = await hasPendingAsyncJob(provider, account);

  if (pending) {
    throw new Error("This wallet already has a pending Ritual async job. Wait for it to settle before starting another audit.");
  }

  await assertSignerWalletReady(provider, account);

  onStatus?.({ phase: "executor", message: "Selecting a live Ritual LLM executor..." });
  const executor = await pickLlmExecutor(provider);
  const calldata = buildLlmAuditCallData(executor, contractCode);

  onStatus?.({
    phase: "wallet-confirm",
    message: `Confirm the direct Ritual LLM precompile transaction. Executor: ${executor}.`
  });
  const txHash = await sendAuditTransaction(ethereum, account, calldata);
  onStatus?.({ phase: "submitted", message: `Transaction submitted. Waiting for Ritual settlement: ${txHash}`, txHash });
  onStatus?.({ phase: "settlement", message: `Checking Ritual RPC for direct precompile settlement: ${txHash}`, txHash });
  const receipt = await waitForRawRitualReceipt(txHash, ethereum);

  if (!receipt) {
    throw new Error(
      `Ritual transaction is still pending, or the RPC has not indexed a receipt after waiting. Check the wallet activity or Ritual explorer for transaction ${txHash}, then retry once it is mined.`
    );
  }

  const status = readReceiptStatus(receipt);
  if (status !== null && status !== "0x1" && status !== "1") {
    throw new Error(`Ritual transaction failed on-chain: ${txHash}`);
  }

  onStatus?.({ phase: "decode", message: "Transaction settled. Decoding Ritual async output from the receipt...", txHash });
  const actualOutput = extractLlmActualOutput(receipt);

  if (!actualOutput) {
    throw new Error(`Ritual transaction settled, but no LLM precompile output was found in the receipt spcCalls. Transaction: ${txHash}`);
  }

  const content = decodeLlmContent(actualOutput);
  const report = normalizeAuditJson(content);

  return {
    report: {
      ...report,
      ritualJobId: txHash,
      verificationStatus: "Settled on Ritual Chain through direct LLM precompile"
    },
    txHash,
    executor
  };
}

async function sendAuditTransaction(ethereum: EthereumProvider, account: string, data: string) {
  const [chainId, nonce, feeData] = await Promise.all([
    ritualRpc("eth_chainId", []),
    ritualRpc("eth_getTransactionCount", [account, "pending"]),
    getRitualFeeFields()
  ]);

  const txRequest = {
    from: account,
    to: LLM_PRECOMPILE,
    data,
    value: "0x0",
    gas: "0x4c4b40",
    chainId,
    nonce,
    ...feeData
  };

  try {
    const signed = await ethereum.request({
      method: "eth_signTransaction",
      params: [txRequest]
    });

    if (typeof signed === "string" && signed.startsWith("0x")) {
      return (await ritualRpc("eth_sendRawTransaction", [signed])) as string;
    }
  } catch {
    // Many injected wallets, including MetaMask in common configurations, disable eth_signTransaction.
    // Fall back to wallet-managed broadcasting below.
  }

  return (await ethereum.request({
    method: "eth_sendTransaction",
    params: [txRequest]
  })) as string;
}

async function getRitualFeeFields() {
  try {
    const [baseFeeHex, priorityHex] = await Promise.all([
      ritualRpc("eth_gasPrice", []),
      ritualRpc("eth_maxPriorityFeePerGas", [])
    ]);
    const baseFee = BigInt(String(baseFeeHex));
    const priority = BigInt(String(priorityHex));
    const maxFee = baseFee * 2n + priority;

    return {
      maxFeePerGas: `0x${maxFee.toString(16)}`,
      maxPriorityFeePerGas: `0x${priority.toString(16)}`
    };
  } catch {
    return {
      maxFeePerGas: "0x6fc23ac00",
      maxPriorityFeePerGas: "0x77359400"
    };
  }
}

async function switchToRitualChain(ethereum: EthereumProvider) {
  const chainId = `0x${RITUAL_CHAIN_ID.toString(16)}`;
  const chainParams = {
    chainId,
    chainName: "Ritual Chain",
    nativeCurrency: { name: "RITUAL", symbol: "RITUAL", decimals: 18 },
    rpcUrls: [RITUAL_RPC_URL],
    blockExplorerUrls: ["https://explorer.ritualfoundation.org"]
  };

  try {
    await ethereum.request({
      method: "wallet_addEthereumChain",
      params: [chainParams]
    });
  } catch {
    // Existing wallet entries may reject re-add/update. Switch below still validates chain id.
  }

  try {
    await ethereum.request({
      method: "wallet_switchEthereumChain",
      params: [{ chainId }]
    });
  } catch (error) {
    const code = getWalletErrorCode(error);
    const message = getWalletErrorMessage(error);
    const needsAdd = code === 4902 || /unrecognized|unknown|not added|not found/i.test(message);

    if (!needsAdd) {
      throw new Error(message || "Could not switch to Ritual Chain in your wallet.");
    }

    await ethereum.request({
      method: "wallet_addEthereumChain",
      params: [chainParams]
    });

    await ethereum.request({
      method: "wallet_switchEthereumChain",
      params: [{ chainId }]
    });
  }

  const activeChainId = await ethereum.request({ method: "eth_chainId" });
  if (String(activeChainId).toLowerCase() !== chainId) {
    throw new Error(`Wallet is not on Ritual Chain. Expected ${chainId}, got ${String(activeChainId)}.`);
  }
}

function getInjectedProvider() {
  const ethereum = window.ethereum;
  if (!ethereum) return null;

  if (Array.isArray(ethereum.providers) && ethereum.providers.length) {
    return (
      ethereum.providers.find((provider) => provider.isRabby) ||
      ethereum.providers.find((provider) => provider.isOkxWallet || provider.isOKExWallet) ||
      ethereum.providers.find((provider) => provider.isMetaMask) ||
      ethereum.providers[0]
    );
  }

  return ethereum;
}

async function requestAccounts(ethereum: EthereumProvider) {
  try {
    await ethereum.request({ method: "eth_requestAccounts" });
  } catch (error) {
    throw new Error(getWalletErrorMessage(error) || "Wallet connection was rejected.");
  }
}

function getWalletErrorCode(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const record = error as Record<string, unknown>;
  const direct = record.code;
  if (typeof direct === "number") return direct;

  const nested = record.error;
  if (nested && typeof nested === "object" && "code" in nested) {
    const nestedCode = (nested as Record<string, unknown>).code;
    if (typeof nestedCode === "number") return nestedCode;
  }

  const info = record.info;
  if (info && typeof info === "object" && "error" in info) {
    return getWalletErrorCode((info as Record<string, unknown>).error);
  }

  return undefined;
}

function getWalletErrorMessage(error: unknown): string {
  if (!error || typeof error !== "object") return "";
  const record = error as Record<string, unknown>;

  for (const key of ["message", "reason", "shortMessage"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }

  const nested = record.error;
  if (nested) {
    const nestedMessage = getWalletErrorMessage(nested);
    if (nestedMessage) return nestedMessage;
  }

  const info = record.info;
  if (info) {
    const infoMessage = getWalletErrorMessage(info);
    if (infoMessage) return infoMessage;
  }

  return "";
}

async function hasPendingAsyncJob(provider: BrowserProvider, account: string) {
  const tracker = new Contract(ASYNC_JOB_TRACKER, asyncJobTrackerAbi, provider);
  try {
    return Boolean(await tracker.hasPendingJobForSender(account));
  } catch {
    return false;
  }
}

async function pickLlmExecutor(provider: BrowserProvider) {
  const registry = new Contract(TEE_SERVICE_REGISTRY, registryAbi, provider);
  const envExecutor = process.env.NEXT_PUBLIC_RITUAL_EXECUTOR_ADDRESS;

  if (envExecutor && ethers.isAddress(envExecutor)) {
    return envExecutor;
  }

  try {
    const services = await registry.getServicesByCapability(1, true);
    const serviceList = Array.isArray(services) ? services : [];
    for (const service of serviceList) {
      const teeAddress = String(service?.node?.teeAddress || service?.[0]?.teeAddress || service?.[0]?.[1] || "");
      const isValid = service?.isValid ?? service?.[1] ?? true;
      if (isValid && ethers.isAddress(teeAddress) && teeAddress !== ethers.ZeroAddress) {
        return teeAddress;
      }
    }
  } catch {
    // Fall through to legacy registry helpers for older RPC/indexer deployments.
  }

  const seed = BigInt(Date.now()) + BigInt(Math.floor(Math.random() * 1_000_000));

  try {
    const [teeAddress, found] = await registry.pickServiceByCapability(1, true, seed, 32);
    if (found && ethers.isAddress(teeAddress) && teeAddress !== ethers.ZeroAddress) {
      return teeAddress;
    }
  } catch {
    // Fall through to indexed lookup.
  }

  const count = await registry.getIndexedServiceCountByCapability(1);
  if (count > 0n) {
    const teeAddress = await registry.getIndexedServiceByCapabilityAt(1, 0);
    if (ethers.isAddress(teeAddress) && teeAddress !== ethers.ZeroAddress) {
      return teeAddress;
    }
  }

  throw new Error("No live Ritual LLM executor found in TEEServiceRegistry. Set NEXT_PUBLIC_RITUAL_EXECUTOR_ADDRESS if Ritual provides a specific executor.");
}

async function assertSignerWalletReady(provider: BrowserProvider, account: string) {
  const wallet = new Contract(RITUAL_WALLET, ritualWalletAbi, provider);

  try {
    const [balance, lockUntil, blockNumber] = await Promise.all([wallet.balanceOf(account), wallet.lockUntil(account), provider.getBlockNumber()]);
    const parsedBalance = toBigInt(balance);
    const parsedLockUntil = toBigInt(lockUntil);
    const requiredLock = BigInt(blockNumber) + RITUAL_AUDIT_TTL_BLOCKS;

    if (parsedBalance <= 0n) {
      throw new Error(`Your wallet has no RitualWallet balance. Deposit RITUAL before submitting a direct audit.`);
    }

    if (parsedLockUntil < requiredLock) {
      throw new Error(
        `Your RitualWallet lock is too short for this audit. Current block is ${blockNumber}, lockUntil is ${parsedLockUntil}, and this audit needs at least ${requiredLock}. Deposit again with a longer lock duration before retrying.`
      );
    }
  } catch (error) {
    const message = getWalletErrorMessage(error);
    if (/RitualWallet|RITUAL/i.test(message)) {
      throw error;
    }

    throw new Error(`Could not verify your RitualWallet balance and lock before submission: ${message || "unknown RPC error"}`);
  }
}

export function buildLlmAuditCallData(executor: string, contractCode: string) {
  const messagesJson = buildAuditMessagesJson(contractCode);

  return abi.encode(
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
      RITUAL_MODEL,
      0n,
      "",
      false,
      RITUAL_AUDIT_MAX_COMPLETION_TOKENS,
      "",
      "",
      1n,
      true,
      0n,
      "medium",
      buildAuditResponseFormat(),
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
}

function buildAuditMessagesJson(contractCode: string) {
  return JSON.stringify([
    {
      role: "system",
      content: AUDIT_PROMPT
    },
    {
      role: "user",
      content: compactSolidityForPrompt(contractCode)
    }
  ]);
}

function compactSolidityForPrompt(source: string) {
  const compact = source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/.*$/gm, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (compact.length <= MAX_SOLIDITY_PROMPT_CHARS) return compact;

  return `${compact.slice(0, MAX_SOLIDITY_PROMPT_CHARS)}\n\n/* Truncated by client for Ritual LLM context and calldata limits. Audit this first section and mention that the full source was longer. */`;
}

function buildAuditResponseFormat() {
  const schema = {
    type: "object",
    properties: {
      score: { type: "number", minimum: 0, maximum: 100 },
      verdict: { type: "string", enum: ["Low Risk", "Medium Risk", "High Risk", "Critical"] },
      critical: { type: "array", items: { type: "string" } },
      medium: { type: "array", items: { type: "string" } },
      low: { type: "array", items: { type: "string" } },
      adminRisks: { type: "array", items: { type: "string" } },
      tokenRisks: { type: "array", items: { type: "string" } },
      fixes: { type: "array", items: { type: "string" } },
      summary: { type: "string" },
      ritualJobId: { type: "string" },
      verificationStatus: { type: "string" }
    },
    required: ["score", "verdict", "critical", "medium", "low", "adminRisks", "tokenRisks", "fixes", "summary"]
  };

  const jsonSchemaData = abi.encode(["string", "string", "string", "string"], ["ritual_audit_report", "Ritual smart contract security screener report", JSON.stringify(schema), "true"]);
  return abi.encode(["string", "bytes"], ["json_schema", jsonSchemaData]);
}

async function waitForRawRitualReceipt(txHash: string, ethereum?: EthereumProvider): Promise<RitualReceipt | null> {
  let officialRpcSawTransaction = false;
  let walletRpcSawTransaction = false;
  let walletRpcSawReceipt = false;
  let walletRpcBlock = "";

  for (let attempt = 0; attempt < 180; attempt += 1) {
    const receipt = await ritualRpc("eth_getTransactionReceipt", [txHash]);
    if (receipt) return receipt as RitualReceipt;

    if (!officialRpcSawTransaction) {
      const tx = await ritualRpc("eth_getTransactionByHash", [txHash]);
      officialRpcSawTransaction = Boolean(tx);
    }

    if (ethereum && !walletRpcSawTransaction) {
      try {
        const walletTx = await ethereum.request({ method: "eth_getTransactionByHash", params: [txHash] });
        walletRpcSawTransaction = Boolean(walletTx);
      } catch {
        walletRpcSawTransaction = false;
      }
    }

    if (ethereum) {
      try {
        const walletReceipt = await ethereum.request({ method: "eth_getTransactionReceipt", params: [txHash] });
        if (walletReceipt && typeof walletReceipt === "object") {
          walletRpcSawReceipt = true;
          const blockNumber = (walletReceipt as Record<string, unknown>).blockNumber;
          walletRpcBlock = typeof blockNumber === "string" ? blockNumber : "";
        }
      } catch {
        walletRpcSawReceipt = false;
      }
    }

    if (attempt === 30 && !officialRpcSawTransaction && !walletRpcSawTransaction) {
      throw new Error(
        `Your wallet returned a transaction hash, but neither the wallet RPC nor the official Ritual RPC can find it after 60 seconds. The transaction was likely dropped before broadcast. Check native RITUAL gas balance, pending nonce, and try again after reconnecting the wallet: ${txHash}`
      );
    }

    if (walletRpcSawReceipt && !officialRpcSawTransaction) {
      throw new Error(
        `Your wallet RPC shows ${txHash} as mined${walletRpcBlock ? ` in block ${walletRpcBlock}` : ""}, but the official Ritual RPC still cannot find it. That means the wallet is using a different or stale RPC for chain 1979. Manually edit the wallet's Ritual network RPC URL to ${RITUAL_RPC_URL}, then reconnect and retry.`
      );
    }

    await sleep(2000);
  }

  if (walletRpcSawTransaction && !officialRpcSawTransaction) {
    throw new Error(
      `Your wallet RPC saw ${txHash}, but the official Ritual RPC never saw it during the full wait. This is usually a wallet network RPC mismatch. Manually edit the Ritual Chain RPC URL in your wallet to ${RITUAL_RPC_URL}, then retry.`
    );
  }

  return null;
}

async function ritualRpc(method: string, params: unknown[]) {
  const response = await fetch(RITUAL_RPC_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: Date.now(),
      method,
      params
    })
  });

  const payload = await response.json();
  if (payload.error) {
    throw new Error(payload.error.message || `Ritual RPC ${method} failed.`);
  }

  return payload.result;
}

function extractLlmActualOutput(rawReceipt: unknown): string | null {
  const logs = readRawReceiptLogs(rawReceipt);

  for (const log of logs) {
    if (log.topics?.[0]?.toLowerCase() !== PRECOMPILE_CALLED_TOPIC.toLowerCase()) continue;

    try {
      const [addr, , output] = abi.decode(["address", "bytes", "bytes"], log.data);
      if (String(addr).toLowerCase() !== LLM_PRECOMPILE.toLowerCase()) continue;

      return unwrapShortRunningOutput(output as string);
    } catch {
      continue;
    }
  }

  return findSpcOutput(rawReceipt);
}

function unwrapShortRunningOutput(output: string) {
  const firstWord = output.slice(2, 66);
  if (firstWord === "0".repeat(64) || firstWord === `${"0".repeat(63)}1`) {
    return output;
  }

  try {
    const [, actual] = abi.decode(["bytes", "bytes"], output);
    return actual as string;
  } catch {
    return output;
  }
}

export function decodeLlmContent(actualOutput: string) {
  const [hasError, completionData, , errorMessage] = abi.decode(["bool", "bytes", "bytes", "string", "tuple(string,string,string)"], actualOutput);
  return decodeLlmCompletionContent(Boolean(hasError), completionData as string, String(errorMessage || ""));
}

function decodeLlmCompletionContent(hasError: boolean, completionData: string, errorMessage: string) {
  if (hasError) {
    throw new Error(`Ritual LLM error: ${errorMessage || "unknown executor/model error"}`);
  }

  const [, , , , , , choicesCount, choicesData] = abi.decode(["string", "string", "uint256", "string", "string", "string", "uint256", "bytes[]", "bytes"], completionData as string);
  if (choicesCount === 0n || !Array.isArray(choicesData) || !choicesData[0]) {
    throw new Error("Ritual LLM returned no completion choices.");
  }

  const [, finishReason, messageData] = abi.decode(["uint256", "string", "bytes"], choicesData[0]);
  const [, content] = abi.decode(["string", "string", "string", "uint256", "bytes[]"], messageData as string);

  if (String(finishReason).toLowerCase() === "length") {
    throw new Error("Ritual LLM stopped because the output token limit was reached. Try a shorter contract or split the source into smaller files.");
  }

  if (!content || typeof content !== "string") {
    throw new Error("Ritual LLM returned an empty audit result.");
  }

  return content;
}

function toBigInt(value: unknown) {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return BigInt(value);
  if (typeof value === "string" && value) return BigInt(value);
  return 0n;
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
  const parsed = JSON.parse(jsonText) as Partial<RitualAuditReport>;

  return {
    score: clampScore(Number(parsed.score ?? 0)),
    verdict: normalizeVerdict(parsed.verdict),
    critical: normalizeStringArray(parsed.critical),
    medium: normalizeStringArray(parsed.medium),
    low: normalizeStringArray(parsed.low).concat(normalizeStringArray((parsed as Record<string, unknown>).issues)),
    adminRisks: normalizeStringArray(parsed.adminRisks),
    tokenRisks: normalizeStringArray(parsed.tokenRisks),
    fixes: normalizeStringArray(parsed.fixes),
    summary: typeof parsed.summary === "string" ? parsed.summary : "No summary returned by Ritual.",
    ritualJobId: typeof parsed.ritualJobId === "string" ? parsed.ritualJobId : "",
    verificationStatus: typeof parsed.verificationStatus === "string" ? parsed.verificationStatus : ""
  };
}

function findSpcOutput(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const spcCalls = record.spcCalls;

  if (Array.isArray(spcCalls)) {
    for (const call of spcCalls) {
      const address = findHexByKey(call, ["address", "to", "target", "precompile"]);
      if (address && address.toLowerCase() !== LLM_PRECOMPILE.toLowerCase()) continue;

      const output = findHexByKey(call, ["actualOutput", "output", "result", "returnData"]);
      if (output) return unwrapShortRunningOutput(output);
    }
  }

  return null;
}

function readReceiptStatus(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const status = (value as Record<string, unknown>).status;

  if (typeof status === "string") return status.toLowerCase();
  if (typeof status === "number") return String(status);
  if (typeof status === "bigint") return status.toString();
  return null;
}

function readRawReceiptLogs(value: unknown): Array<{ topics?: string[]; data: string }> {
  if (!value || typeof value !== "object") return [];
  const logs = (value as Record<string, unknown>).logs;
  if (!Array.isArray(logs)) return [];

  return logs.filter((log): log is { topics?: string[]; data: string } => {
    if (!log || typeof log !== "object") return false;
    const record = log as Record<string, unknown>;
    return typeof record.data === "string" && (!record.topics || Array.isArray(record.topics));
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function findHexByKey(value: unknown, keys: string[]): string | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;

  for (const key of keys) {
    const candidate = record[key];
    if (typeof candidate === "string" && candidate.startsWith("0x") && candidate.length > 10) {
      return candidate;
    }
  }

  return null;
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
