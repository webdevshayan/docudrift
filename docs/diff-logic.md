# LLM Diff Logic

The diff turns (symbols, claims) into drifts. Two passes, always both:

1. **Deterministic pass** — exact-match rules, runs on every scan, zero cost, zero latency risk.
2. **LLM pass** — structured-input diff for judgment calls (behavior drift, renamed symbols, semantics).

Final drift set = deterministic drifts ∪ LLM drifts passing threshold (LLM drifts matching a deterministic drift dedup onto the deterministic one, keeping the higher proposed_fix).

## 1. Inputs — structured lists ONLY

The prompt receives two JSON arrays, capped:

```jsonc
{
  "symbols": [
    // ≤3000 rows, ordered routes → env → tables → exports → fns → cli → scripts
    { "type": "route", "name": "/api/scan/run GET", "path": "app/api/scan/run/route.ts", "line": 4 },
    { "type": "env", "name": "CRON_SECRET", "path": "src/lib/config/env.ts", "line": 12 }
  ],
  "claims": [
    // ≤2000 rows, doc order
    { "claim": "Set DOCUDRIFT_WEBHOOK_SECRET in .env", "path": "README.md", "line": 42, "kind": "env", "hint": 0.9 },
    { "claim": "POST /api/scan/run triggers a scan", "path": "docs/api.md", "line": 8, "kind": "endpoint", "hint": 0.9 }
  ]
}
```

Payload capped at 60 KB: if over, claims are truncated first (keep endpoint/env claims), then low-hint behavior claims, until it fits.

**NEVER send raw file contents to the LLM.** No file bodies, no code dumps, no doc prose beyond the claim lines themselves. This is a hard product invariant (privacy: repos may be private; cost: token explosion; security: leak surface). The signature_hint field is capped at 120 chars and itself passes the secret-stripper (docs/security.md §4).

## 2. Prompt design

System prompt (fixed, versioned in `lib/diff/prompt.ts`, version recorded in `stats_json.promptVersion`):

- Role: documentation-drift auditor.
- Inputs are symbols (what the code actually has) and claims (what the docs say).
- Task: for each claim decide whether the codebase matches it.
- Drift categories: `env` (var documented but not read / read but not documented), `endpoint` (route documented without code, or wrong method), `symbol` (documented identifier missing/renamed), `cli` (documented command/flag doesn't exist), `behavior` (docs claim behavior the code contradicts — "defaults to X", "supports Y").
- Confidence: 0.0–1.0, calibrated — exact absence of a documented env var with zero code reads = 0.95; weak behavioral mismatch = 0.4–0.6.
- Output: **strict JSON array only** — no prose, no markdown fences, no explanation outside the JSON.

User message: the two JSON arrays (compact serialization).

Model: `LLM_DIFF_MODEL`, default `meta-llama/llama-3.3-70b-instruct` via OpenRouter (`LLM_BASE_URL` + `LLM_API_KEY`). Config is endpoint-agnostic: any OpenAI-compatible `chat/completions` works. Temperature 0, `max_tokens` sized to claim count (roughly 220 tokens/drift, cap 8k).

## 3. Response validation

1. Strip code fences if the model wrapped output anyway (`` ```json ... ``` ``), find first `[` and last `]`, parse.
2. Parse failure or non-array ⇒ **LLM pass discarded**, deterministic pass alone stands, `stats_json.llmParseFailed=true`. Never retry more than once with a "reply with only the JSON array" nudge.
3. zod schema per item:
```ts
const DriftSchema = z.object({
  doc_claim: z.string().min(1).max(500),
  code_reality: z.string().min(1).max(500),
  confidence: z.number().min(0).max(1),
  proposed_fix: z.string().min(1).max(4000), // markdown snippet
  category: z.enum(['env', 'endpoint', 'symbol', 'cli', 'behavior']),
});
const DiffOutputSchema = z.array(DriftSchema).max(200);
```
4. Invalid items are dropped individually (`.safeParse` per item); a single bad row never voids the batch.
5. Every surviving string is sanitized (markdown sanitize, secret strip, path-traversal check on any embedded doc_path — docs/security.md §5) **before** persistence.

## 4. Threshold

- Default drift threshold **0.7**. Only drifts with `confidence >= threshold` become PRs.
- Per-repo override: `configs.threshold` (server action `setThreshold`, range 0.3–0.95, step 0.05).
- Drifts below threshold are still persisted with `status='dismissed'`-equivalent visibility on the dashboard (shown as "below threshold" so users see what was cut and can lower the bar). PRs are created only from ≥threshold drifts.

## 5. Deterministic fallback (LLM unavailable)

If the LLM call fails (network, 4xx/5xx, timeout 30s, parse failure), the scan **still produces honest drifts**:

| Rule | Condition | Confidence | Category |
|---|---|---|---|
| env documented, never read | claim kind `env` with var name X, no symbol `env` with name X (case-sensitive exact) | 0.9 | env |
| endpoint documented, no route | claim kind `endpoint` path P (+method M), no symbol `route` matching P and M | 0.9 | endpoint |
| endpoint exists, wrong verb | route P exists but not with method M | 0.8 | endpoint |
| symbol referenced, missing | claim kind `symbol` name S, no symbol with name S (exact, then case-insensitive) | 0.85 | symbol |
| CLI flag missing | claim kind `cli` flag F, no `cli_flag` symbol F | 0.85 | cli |
| script missing | claim kind `cli` `npm run S`, no `script` symbol S | 0.9 | cli |

Deterministic drifts get a mechanical proposed_fix (e.g. for env: "Remove the `X` mention from README.md line 42 — no code path reads `X`."). Behavior claims are **not** deterministically drift-able — they are reported in `stats_json` as "N behavioral claims pending LLM review" and skipped.

`runner.ts` merges: LLM output wins on overlap (richer prose), deterministic output is kept when the LLM omitted it (LLM omissions are the common failure mode, not hallucinations of *absence*).

## 6. Drift persistence

Each drift row: `(scan_id, doc_path, doc_line, code_path, code_line, category, claim, code_reality, confidence, proposed_fix)` — `code_path/code_line` filled from the matching symbol when one exists (deterministic rules always know it; LLM rows carry it only when the model cited a symbol that resolves). Drift rows are the join point for the dashboard (docs/data-model.md).
