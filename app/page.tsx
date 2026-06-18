"use client";

import { FormEvent, useEffect, useMemo, useState } from "react";
import { connectRitualWallet, depositForRitualInference, getRitualWalletState, withdrawRitualWalletBalance, type RitualRunStatus } from "@/lib/ritual-chain";

type Verdict = "Low Risk" | "Medium Risk" | "High Risk" | "Critical";

type AuditReport = {
  score: number;
  verdict: Verdict;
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

type HistoryItem = {
  id: string;
  createdAt: string;
  title: string;
  report: AuditReport;
};

const HISTORY_KEY = "ritual-audit-agent-history";

const sampleContract = "pragma solidity ^0.8.20; contract T { address public owner; constructor(){ owner=msg.sender; } function mint(address to,uint256 amount) external { require(msg.sender==owner); } }";

const emptyReport: AuditReport = {
  score: 0,
  verdict: "Low Risk",
  critical: [],
  medium: [],
  low: [],
  adminRisks: [],
  tokenRisks: [],
  fixes: [],
  summary: "",
  ritualJobId: "",
  verificationStatus: ""
};

type ServerAuditResponse = {
  report?: AuditReport;
  txHash?: string;
  executor?: string;
  sender?: string;
  pending?: boolean;
  seen?: boolean;
  error?: string;
};

export default function Home() {
  const [contractCode, setContractCode] = useState("");
  const [report, setReport] = useState<AuditReport | null>(null);
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [account, setAccount] = useState("");
  const [ritualBalance, setRitualBalance] = useState("");
  const [lockUntil, setLockUntil] = useState("");
  const [lastTx, setLastTx] = useState("");
  const [depositAmount, setDepositAmount] = useState("0.35");
  const [lockDurationBlocks, setLockDurationBlocks] = useState("20000");
  const [isDepositing, setIsDepositing] = useState(false);
  const [isWithdrawing, setIsWithdrawing] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [auditStatus, setAuditStatus] = useState<RitualRunStatus | null>(null);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(HISTORY_KEY);
      if (saved) setHistory(JSON.parse(saved));
    } catch {
      setHistory([]);
    }
  }, []);

  const scoreTone = useMemo(() => {
    const value = report?.score ?? 0;
    if (value >= 80) return "text-emerald-300";
    if (value >= 55) return "text-amber-300";
    return "text-red-300";
  }, [report]);

  async function connectWallet() {
    setError("");
    try {
      const connected = await connectRitualWallet();
      setAccount(connected.account);
      await refreshRitualWallet(connected.account);
    } catch (walletError) {
      setError(walletError instanceof Error ? walletError.message : "Wallet connection failed.");
    }
  }

  async function refreshRitualWallet(targetAccount = account) {
    if (!targetAccount) return;
    const state = await getRitualWalletState(targetAccount);
    setRitualBalance(state.balance);
    setLockUntil(state.lockUntil);
  }

  async function depositInferenceFunds() {
    setError("");
    setIsDepositing(true);

    try {
      const duration = BigInt(Math.max(300, Number(lockDurationBlocks || 20000)));
      const hash = await depositForRitualInference(depositAmount || "0.35", duration);
      setLastTx(hash);
      await refreshRitualWallet();
    } catch (depositError) {
      setError(depositError instanceof Error ? depositError.message : "RitualWallet deposit failed.");
    } finally {
      setIsDepositing(false);
    }
  }

  async function withdrawInferenceFunds() {
    setError("");
    setIsWithdrawing(true);

    try {
      const amount = ritualBalance || "0";
      if (Number(amount) <= 0) throw new Error("No RitualWallet balance to withdraw.");
      const hash = await withdrawRitualWalletBalance(amount);
      setLastTx(hash);
      await refreshRitualWallet();
    } catch (withdrawError) {
      setError(withdrawError instanceof Error ? withdrawError.message : "RitualWallet withdraw failed.");
    } finally {
      setIsWithdrawing(false);
    }
  }

  async function runAudit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    setCopied(false);
    setAuditStatus(null);
    setIsLoading(true);

    try {
      if (!contractCode.trim()) throw new Error("Paste Solidity contract code before running the Ritual audit.");
      if (contractCode.trim().length < 120 || !/contract\s+\w+/i.test(contractCode)) {
        throw new Error("The Solidity input is too short. Paste a complete contract before auditing.");
      }

      setAuditStatus({ phase: "preflight", message: "Submitting audit through the server broadcaster on official Ritual RPC..." });
      const result = await runServerRitualAudit(contractCode);
      setAuditStatus({ phase: "decode", message: `Ritual transaction settled through official RPC: ${result.txHash}`, txHash: result.txHash });
      const nextReport = { ...emptyReport, ...result.report };
      setLastTx(result.txHash);
      setReport(nextReport);
      saveHistory(nextReport);
    } catch (auditError) {
      setError(auditError instanceof Error ? auditError.message : "Ritual audit failed.");
    } finally {
      setIsLoading(false);
      setAuditStatus(null);
    }
  }

  async function runServerRitualAudit(source: string) {
    const response = await fetch("/api/audit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contractCode: source })
    });

    const payload = (await response.json()) as ServerAuditResponse;
    if (!response.ok || !payload.txHash) {
      throw new Error(payload.error || "Ritual server audit failed.");
    }

    setLastTx(payload.txHash);
    setAuditStatus({
      phase: "submitted",
      message: `Server broadcaster submitted the Ritual transaction: ${payload.txHash}`,
      txHash: payload.txHash
    });

    for (let attempt = 0; attempt < 180; attempt += 1) {
      await sleep(2500);
      const statusResponse = await fetch(`/api/audit?txHash=${encodeURIComponent(payload.txHash)}`, {
        method: "GET",
        cache: "no-store"
      });
      const statusPayload = (await statusResponse.json()) as ServerAuditResponse;

      if (!statusResponse.ok) {
        throw new Error(statusPayload.error || "Ritual audit status check failed.");
      }

      if (statusPayload.report) {
        return {
          report: statusPayload.report,
          txHash: payload.txHash,
          executor: payload.executor || "",
          sender: payload.sender || ""
        };
      }

      setAuditStatus({
        phase: "settlement",
        message: statusPayload.seen
          ? `Ritual RPC has seen the transaction. Waiting for async LLM output...`
          : `Broadcasted. Waiting for official Ritual RPC to index the transaction...`,
        txHash: payload.txHash
      });
    }

    throw new Error(`Ritual transaction was submitted but no decoded audit result was available before timeout: ${payload.txHash}`);
  }

  function sleep(ms: number) {
    return new Promise((resolve) => window.setTimeout(resolve, ms));
  }

  function saveHistory(nextReport: AuditReport) {
    const titleMatch = contractCode.match(/contract\s+([A-Za-z0-9_]+)/);
    const nextItem: HistoryItem = {
      id: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
      title: titleMatch?.[1] || "Untitled contract",
      report: nextReport
    };
    const nextHistory = [nextItem, ...history].slice(0, 8);
    setHistory(nextHistory);
    window.localStorage.setItem(HISTORY_KEY, JSON.stringify(nextHistory));
  }

  async function copyReport() {
    if (!report) return;
    await navigator.clipboard.writeText(JSON.stringify(report, null, 2));
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  }

  function downloadReport() {
    if (!report) return;
    const blob = new Blob([JSON.stringify(report, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `ritual-audit-${Date.now()}.json`;
    link.click();
    URL.revokeObjectURL(url);
  }

  function clearHistory() {
    setHistory([]);
    window.localStorage.removeItem(HISTORY_KEY);
  }

  return (
    <main className="min-h-screen px-4 py-5 text-slate-100 sm:px-6 lg:px-8">
      <div className="mx-auto flex w-full max-w-7xl flex-col gap-5">
        <header className="rounded-[2rem] border border-white/10 bg-white/[0.04] p-5 shadow-glow backdrop-blur-xl sm:p-8">
          <div className="flex flex-col gap-6 lg:flex-row lg:items-end lg:justify-between">
            <div className="max-w-3xl">
              <div className="mb-4 inline-flex rounded-full border border-ritual-blue/30 bg-ritual-blue/10 px-4 py-2 text-sm font-semibold text-ritual-blue">
                Ritual Chain LLM precompile
              </div>
              <h1 className="text-4xl font-black tracking-tight text-white sm:text-5xl lg:text-6xl">Ritual Audit Agent</h1>
              <p className="mt-4 max-w-2xl text-lg leading-8 text-slate-300">
                Verifiable AI smart contract security screener powered by Ritual.
              </p>
            </div>
            <div className="rounded-2xl border border-amber-300/20 bg-amber-300/10 p-4 text-sm leading-6 text-amber-100 lg:max-w-sm">
              This is an AI security screener, not a full professional audit. Use it for first-pass risk discovery before deeper review.
            </div>
          </div>
        </header>

        <div className="grid gap-5 lg:grid-cols-[minmax(0,1.2fr)_minmax(360px,0.8fr)]">
          <section className="rounded-[1.75rem] border border-white/10 bg-ritual-panel/80 p-4 shadow-2xl backdrop-blur-xl sm:p-5">
            <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h2 className="text-xl font-bold text-white">Contract Input</h2>
                <p className="mt-1 text-sm text-slate-400">Paste Solidity code and submit it through your wallet to Ritual Chain only.</p>
              </div>
              <button
                type="button"
                onClick={() => setContractCode(sampleContract)}
                className="rounded-xl border border-white/10 bg-white/10 px-4 py-2 text-sm font-bold text-white transition hover:bg-white/15"
              >
                Load Sample Contract
              </button>
            </div>

            <form onSubmit={runAudit} className="flex flex-col gap-4">
              <textarea
                value={contractCode}
                onChange={(event) => setContractCode(event.target.value)}
                spellCheck={false}
                placeholder="Paste Solidity smart contract code here..."
                className="min-h-[460px] w-full resize-y rounded-2xl border border-ritual-line bg-black/40 p-4 font-mono text-sm leading-6 text-slate-100 outline-none ring-0 transition placeholder:text-slate-600 focus:border-ritual-blue"
              />
              <button
                type="submit"
                disabled={isLoading}
                className="rounded-2xl bg-gradient-to-r from-ritual-purple via-indigo-500 to-ritual-blue px-5 py-4 text-base font-black text-white shadow-glow transition hover:scale-[1.01] disabled:cursor-not-allowed disabled:opacity-60"
              >
                {isLoading ? "Audit in progress..." : "Run Ritual Audit"}
              </button>
            </form>
          </section>

          <aside className="flex flex-col gap-5">
            <section className="rounded-[1.75rem] border border-white/10 bg-white/[0.05] p-5 backdrop-blur-xl">
              <div className="flex flex-col gap-4">
                <div>
                  <h2 className="text-xl font-bold text-white">Wallet</h2>
                  <p className="mt-1 text-sm text-slate-400">Wallet tools are still here for manual funding/testing. The main audit now uses the server broadcaster to avoid browser wallet ghost transactions.</p>
                </div>
                <div className="rounded-2xl border border-white/10 bg-black/25 p-4 text-sm">
                  <div className="text-xs font-bold uppercase tracking-[0.22em] text-slate-500">Connected account</div>
                  <div className="mt-2 break-all font-mono text-slate-200">{account || "Not connected"}</div>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <Metric label="RitualWallet" value={ritualBalance ? `${Number(ritualBalance).toFixed(4)} RITUAL` : "Unknown"} />
                  <Metric label="Lock block" value={lockUntil || "Unknown"} />
                </div>
                <div className="rounded-2xl border border-amber-300/20 bg-amber-300/10 p-3 text-sm leading-6 text-amber-100">
                  Ritual LLM fees are paid from your RitualWallet deposit. If you already have enough balance, deposit a tiny amount like 0.01 only to extend the lock.
                </div>
                <div className="grid gap-3 sm:grid-cols-[1fr_auto]">
                  <input
                    value={depositAmount}
                    onChange={(event) => setDepositAmount(event.target.value)}
                    inputMode="decimal"
                    className="rounded-xl border border-white/10 bg-black/30 px-4 py-3 text-sm font-bold text-white outline-none focus:border-ritual-blue"
                    placeholder="0.35"
                  />
                  <button type="button" onClick={connectWallet} className="rounded-xl border border-white/10 bg-white/10 px-4 py-3 text-sm font-bold text-white hover:bg-white/15">
                    {account ? "Refresh Wallet" : "Connect Wallet"}
                  </button>
                </div>
                <input
                  value={lockDurationBlocks}
                  onChange={(event) => setLockDurationBlocks(event.target.value)}
                  inputMode="numeric"
                  className="rounded-xl border border-white/10 bg-black/30 px-4 py-3 text-sm font-bold text-white outline-none focus:border-ritual-blue"
                  placeholder="Lock duration blocks"
                />
                <div className="grid gap-3 sm:grid-cols-2">
                  <button
                    type="button"
                    onClick={depositInferenceFunds}
                    disabled={isDepositing || !account}
                    className="rounded-xl bg-white px-4 py-3 text-sm font-black text-ritual-ink hover:bg-slate-200 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {isDepositing ? "Depositing..." : `Deposit ${depositAmount || "0.35"} RITUAL`}
                  </button>
                  <button
                    type="button"
                    onClick={withdrawInferenceFunds}
                    disabled={isWithdrawing || !account || !ritualBalance || Number(ritualBalance) <= 0}
                    className="rounded-xl border border-white/10 bg-white/10 px-4 py-3 text-sm font-bold text-white hover:bg-white/15 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {isWithdrawing ? "Withdrawing..." : "Withdraw Balance"}
                  </button>
                </div>
                {lastTx ? (
                  <a className="break-all rounded-2xl border border-ritual-blue/20 bg-ritual-blue/10 p-3 text-sm text-ritual-blue" href={`https://explorer.ritualfoundation.org/tx/${lastTx}`} target="_blank" rel="noreferrer">
                    Latest Ritual tx: {lastTx}
                  </a>
                ) : null}
              </div>
            </section>

            <section className="rounded-[1.75rem] border border-white/10 bg-white/[0.05] p-5 backdrop-blur-xl">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <h2 className="text-xl font-bold text-white">Result</h2>
                  <p className="mt-1 text-sm text-slate-400">Structured JSON returned from Ritual inference.</p>
                </div>
                {report ? (
                  <div className={`text-4xl font-black ${scoreTone}`}>{report.score}/100</div>
                ) : null}
              </div>

              {isLoading ? (
                <div className="mt-6 rounded-2xl border border-ritual-blue/20 bg-ritual-blue/10 p-5 text-sm text-ritual-blue">
                  <div className="font-bold text-sky-100">{auditStatus?.phase ? statusTitle(auditStatus.phase) : "Starting audit"}</div>
                  <div className="mt-2 leading-6">{auditStatus?.message || "Preparing the Ritual audit transaction..."}</div>
                </div>
              ) : null}

              {error ? (
                <div className="mt-6 rounded-2xl border border-red-400/30 bg-red-500/10 p-5 text-sm leading-6 text-red-100">
                  {error}
                </div>
              ) : null}

              {report ? (
                <AuditResult report={report} onCopy={copyReport} onDownload={downloadReport} copied={copied} />
              ) : (
                !isLoading &&
                !error && (
                  <div className="mt-6 rounded-2xl border border-dashed border-white/15 p-6 text-sm leading-6 text-slate-400">
                    No audit yet. Run a contract through Ritual to see score, verdict, issues, fixes, job ID, and verification status.
                  </div>
                )
              )}
            </section>

            <section className="rounded-[1.75rem] border border-white/10 bg-white/[0.04] p-5 backdrop-blur-xl">
              <div className="mb-4 flex items-center justify-between gap-3">
                <div>
                  <h2 className="text-lg font-bold text-white">Local History</h2>
                  <p className="mt-1 text-sm text-slate-400">Saved in this browser only.</p>
                </div>
                <button type="button" onClick={clearHistory} className="rounded-xl border border-white/10 px-3 py-2 text-xs font-bold text-slate-200 hover:bg-white/10">
                  Clear
                </button>
              </div>
              <div className="flex flex-col gap-3">
                {history.length ? (
                  history.map((item) => (
                    <button
                      type="button"
                      key={item.id}
                      onClick={() => setReport(item.report)}
                      className="rounded-2xl border border-white/10 bg-white/[0.04] p-4 text-left transition hover:border-ritual-blue/40 hover:bg-white/[0.07]"
                    >
                      <div className="flex items-center justify-between gap-3">
                        <span className="font-bold text-white">{item.title}</span>
                        <span className="text-sm text-ritual-blue">{item.report.score}/100</span>
                      </div>
                      <div className="mt-1 text-xs text-slate-500">{new Date(item.createdAt).toLocaleString()}</div>
                    </button>
                  ))
                ) : (
                  <div className="rounded-2xl border border-dashed border-white/10 p-4 text-sm text-slate-500">No saved audits yet.</div>
                )}
              </div>
            </section>
          </aside>
        </div>
      </div>
    </main>
  );
}

function AuditResult({
  report,
  onCopy,
  onDownload,
  copied
}: {
  report: AuditReport;
  onCopy: () => void;
  onDownload: () => void;
  copied: boolean;
}) {
  return (
    <div className="mt-6 flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-3">
        <Metric label="Verdict" value={report.verdict} />
        <Metric label="Verification" value={report.verificationStatus || "Unavailable"} />
      </div>

      <div className="rounded-2xl border border-white/10 bg-black/25 p-4">
        <div className="text-xs font-bold uppercase tracking-[0.22em] text-slate-500">Ritual job/request ID</div>
        <div className="mt-2 break-all font-mono text-sm text-slate-200">{report.ritualJobId || "Unavailable"}</div>
      </div>

      <IssueList title="Critical issues" items={report.critical} tone="red" />
      <IssueList title="Medium issues" items={report.medium} tone="amber" />
      <IssueList title="Low issues" items={report.low} tone="blue" />
      <IssueList title="Admin/owner risks" items={report.adminRisks} tone="purple" />
      <IssueList title="Token-specific risks" items={report.tokenRisks} tone="cyan" />
      <IssueList title="Suggested fixes" items={report.fixes} tone="emerald" />

      <div className="rounded-2xl border border-white/10 bg-black/25 p-4">
        <h3 className="font-bold text-white">Final summary</h3>
        <p className="mt-2 text-sm leading-6 text-slate-300">{report.summary || "No final summary returned."}</p>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <button type="button" onClick={onCopy} className="rounded-xl border border-white/10 bg-white/10 px-4 py-3 text-sm font-bold text-white hover:bg-white/15">
          {copied ? "Copied" : "Copy Result"}
        </button>
        <button type="button" onClick={onDownload} className="rounded-xl bg-white px-4 py-3 text-sm font-black text-ritual-ink hover:bg-slate-200">
          Download JSON
        </button>
      </div>
    </div>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-2xl border border-white/10 bg-black/25 p-4">
      <div className="text-xs font-bold uppercase tracking-[0.22em] text-slate-500">{label}</div>
      <div className="mt-2 text-sm font-bold text-white">{value}</div>
    </div>
  );
}

function statusTitle(phase: RitualRunStatus["phase"]) {
  const titles: Record<RitualRunStatus["phase"], string> = {
    wallet: "Wallet",
    preflight: "Preflight",
    executor: "Executor",
    "wallet-confirm": "MetaMask confirmation",
    submitted: "Transaction submitted",
    settlement: "Ritual settlement",
    decode: "Decoding result"
  };

  return titles[phase];
}

function IssueList({ title, items, tone }: { title: string; items: string[]; tone: "red" | "amber" | "blue" | "purple" | "cyan" | "emerald" }) {
  const toneClass = {
    red: "border-red-400/20 bg-red-500/10 text-red-100",
    amber: "border-amber-300/20 bg-amber-300/10 text-amber-100",
    blue: "border-ritual-blue/20 bg-ritual-blue/10 text-sky-100",
    purple: "border-ritual-purple/20 bg-ritual-purple/10 text-purple-100",
    cyan: "border-ritual-cyan/20 bg-ritual-cyan/10 text-cyan-100",
    emerald: "border-emerald-300/20 bg-emerald-300/10 text-emerald-100"
  }[tone];

  return (
    <div className={`rounded-2xl border p-4 ${toneClass}`}>
      <h3 className="font-bold text-white">{title}</h3>
      {items.length ? (
        <ul className="mt-3 flex flex-col gap-2 text-sm leading-6">
          {items.map((item, index) => (
            <li key={`${title}-${index}`} className="rounded-xl bg-black/20 px-3 py-2">
              {item}
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-2 text-sm opacity-80">None reported.</p>
      )}
    </div>
  );
}
