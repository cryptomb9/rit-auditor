# Ritual Audit Agent

AI smart contract security screener powered by Ritual Chain's LLM precompile.

This app does not use OpenAI, Anthropic, Gemini, Groq, Supabase, MongoDB, or any Web2 AI provider. Users connect their wallet, switch to Ritual Chain, and pay the gas/inference fees themselves.

## Stack

- Next.js
- TypeScript
- Tailwind CSS
- Ethers.js
- Vercel deployable
- No database
- Browser `localStorage` audit history only

## Ritual Architecture

Active audit path:

1. User connects wallet.
2. App switches/adds Ritual Chain, chain ID `1979`.
3. User deposits to `RitualWallet` for inference fees.
4. App selects an LLM executor from `TEEServiceRegistry`.
5. User submits the audit transaction directly to the LLM precompile `0x0802`.
6. App waits for Ritual async settlement.
7. App decodes the receipt `spcCalls` / precompile output envelope.
8. App displays the structured audit report.

Important addresses:

```text
Ritual RPC:           https://rpc.ritualfoundation.org
LLM precompile:       0x0000000000000000000000000000000000000802
RitualWallet:         0x532F0dF0896F353d8C3DD8cc134e8129DA2a3948
TEEServiceRegistry:   0x9644e8562cE0Fe12b4deeC4163c064A8862Bf47F
AsyncJobTracker:      0xC069FFCa0389f44eCA2C626e55491b0ab045AEF5
Model:                zai-org/GLM-4.7-FP8
```

## Run Locally

```bash
npm install
npm run dev
```

Open:

```text
http://localhost:3000
```

## Environment

Most config is built into `lib/ritual-chain.ts`.

Optional:

```env
NEXT_PUBLIC_RITUAL_EXECUTOR_ADDRESS=
```

Only set that if Ritual gives you a specific live LLM executor address. Otherwise the app asks `TEEServiceRegistry` for an LLM executor.

## Wallet Requirements

The user wallet needs:

- Native RITUAL for gas.
- RitualWallet deposit for inference fees.

The UI includes a deposit control for RitualWallet. The LLM precompile fee is paid through RitualWallet, while normal transaction gas is paid by the connected wallet.

## Audit Output

The app asks Ritual's LLM to return:

```json
{
  "score": 75,
  "verdict": "Medium Risk",
  "critical": [],
  "medium": ["Owner can mint unlimited tokens."],
  "low": ["No events emitted for admin changes."],
  "adminRisks": ["Owner controls pause and blacklist."],
  "tokenRisks": ["Transfer restrictions may affect market behavior."],
  "fixes": ["Add multisig ownership and emit events."],
  "summary": "The contract has centralization risks but no obvious critical issue in this first-pass screen.",
  "ritualJobId": "",
  "verificationStatus": ""
}
```

## Vercel

Push this repo to GitHub and import it into Vercel. No server-side AI keys are needed because the browser submits directly to Ritual Chain.

## Notes

- Ritual short-running async precompiles allow one pending async call per sender, so wait for the current audit to settle before starting another one from the same wallet.
- If you see a pending-job error, wait for the previous transaction to settle.
- If no executor is found, either the registry has no live LLM executor available or you need to set `NEXT_PUBLIC_RITUAL_EXECUTOR_ADDRESS`.
- This is an AI screener, not a full professional security audit.
