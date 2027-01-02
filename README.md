# Semblr

**Semantic context assembly for AI agents — experimental.**

> **⚠️  Experimental.** We are actively testing the core claims below. They are hypotheses, not settled facts. Everything here is subject to change as we gather data.

Semblr stores every conversation round permanently, embeds it, and retrieves the most relevant rounds on each user prompt — by meaning, not by recency. We want to find out whether semantic retrieval beats lossy summarization in practice.

Runs as a [pi coding agent](https://pi.dev) extension at `src`.


## Installation

Semblr runs as a [pi coding agent](https://pi.dev) extension.

### Dependencies

#### Runtime

- **[pi coding agent](https://pi.dev/install)** — the prerequisite runtime. Must be installed before using Semblr.
- **[Node.js](https://nodejs.org/)** >= 22 — required by the extension runtime and scripts.
- **Embedding provider API key** — by default Semblr uses pi's `openrouter` provider with `openai/text-embedding-3-small`; configure the provider/API key through pi, or set a Semblr embedding endpoint override.

#### Development

- **[Node.js](https://nodejs.org/)** >= 22 with npm
- **TypeScript** (`typescript`) — type checking the extension and scripts
- **Biome** — linting and formatting (external dependency, provided by the environment — never installed via npm; see the Biome note below)
- **`@earendil-works/pi-coding-agent`** — pi SDK types for type checking
- **`@types/node`** — Node.js type declarations

Install dev dependencies:

```bash
npm install
```

### Setup

```bash
# Clone the repository
git clone <repo-url> semblr
cd semblr

# Install project dependencies (for indexing scripts)
npm install
```

### Loading the extension

The extension lives at `src/semblr.ts` (not `.pi/extensions/`), so pi does **not** auto-load it. Two ways to activate:

**Temporarily (per session):**
```bash
pi -e ./src/semblr.ts
```

**Permanently (installed as a local pi package):**
```bash
just install        # runs pi install ./src/semblr.ts
```
This registers the extension in your pi settings and loads it on every startup. To remove it later:
```bash
just uninstall      # runs pi remove ./src/semblr.ts
```

### Commands

When the extension is loaded, pi exposes:

```text
/semblr:import-claude [--dry-run] [--include-sidechains] [--limit N]
/semblr:recent-read-stats
```

- `/semblr:import-claude` — imports Claude Code JSONL history from `~/.claude/projects` into the shared Semblr round repository and vector index.
- `/semblr:recent-read-stats` — displays detailed grouping and chain-read statistics for the current session.

## Premise

Current AI agent sessions degrade as they accumulate context. Pi's compaction mechanism summarises past rounds to free memory, but the summaries lose detail. Semblr replaces this with a different approach:

1. **Save every round permanently.** Each user prompt + full assistant response sequence (tool calls, thinking, final answer) is saved as an individual JSON file.
2. **Embed prompt, response, and combined text.** Three texts are sent to the configured embedding API: the user prompt (noise-collapsed first: large code fences, JSON dumps, and zero-variety repetition runs are replaced by short placeholders, then clipped to the configured `embeddingMaxTokens` budget; the raw prompt stays verbatim in the round file), the clipped response (by default truncated to ~24KB, context-injection artifacts stripped), and the concatenation of both (`cleanedPrompt + "\n\n" + clippedResponse`). The prompt and response vectors are stored in a per-host SQLite embedding-index artifact. The combined vector is stored in the round file for semantic grouping.
3. **Retrieve by relevance.** On every user prompt, the prompt is embedded and the closest rounds are injected into context — up to a dynamic token budget (at most `contextBudgetRatio` of the context window and `contextRelevanceMaxEntries` entries; the recency list is capped analogously). Injection scores every merged index row in its own model's vector space: one query vector per embedding model present in the merged index — the configured model reuses the cached query vector, foreign models embed the same derived query text. Rows whose vector dimension does not match their query vector's dimension are skipped on every scoring path — never scored, never producing NaN. A foreign model whose query embedding fails is omitted and its rows are skipped; if the configured model's query embedding fails, the error propagates and the injection path degrades to recency-only. Separately, `search_interactions` embeds its query once with each distinct model represented in the searched index; within that tool search, every stored vector is compared only with a query vector from the same model.
4. **Drill-down via tools.** By default, rounds are shown as a compact numbered index. The LLM uses `get_round_details()` to expand a round and `get_tool_details()` to inspect individual tool calls within it.

The result: context that is **always roughly the same size, always the most relevant, and never lossy** — even across sessions.

## Injected Context Structure

In collapsed mode, Semblr injects historical rounds as three distinct sections in the user prompt (after the system message, before the current conversation). Each section is independently gated — it only appears when its data is non-empty.

### Context building references

This section appears when **any list** is present. It explains the format of what follows and how to use the expansion tools. The lists themselves are self-describing — they carry their own headers and instructions — so the preamble only provides the shared format and tool reference.

*Exact prompt:*

```
[CONTEXT BUILDING REFERENCES]
The lists below show past conversation rounds. Each entry contains only the user prompt — responses and tool calls are collapsed.
Use get_round_details("hash.json") to expand a round's full conversation.
Use get_tool_details("hash.json", N) to inspect tool call N within a round.

Format: [index: N] hash.json [score | N tools | size]: followed by the user
prompt (indented). Very long prompts are elided mid-section — use get_round_details
for the full text.
```

Each list entry is clamped to a head+tail window (default ~400 chars: 260 head + 140 tail) so long prompts cannot blow up the initial context (#106). The middle of an over-budget prompt is replaced with an `… [N chars elided] …` marker; the full prompt stays in the round file on disk and remains reachable via `get_round_details`. Set `contextPromptHeadChars` to `0` to disable the clamp.

The relevance list is bounded on top of the per-entry clamp (#106): at most `contextRelevanceMaxEntries` (default 20) entries fit, within a token budget of `contextBudgetRatio` (default 8%) of the model's context window at best match. The budget is charged for what is actually injected — section header, preamble, and each rendered entry — not for the full round content stored on disk.

The recency list carries the same per-entry clamp plus its own bounds (#106): at most `contextRecencyMaxEntries` (default 20) rounds across all topic groups, within a flat token budget of `contextBudgetRatio` of the context window. When the bounds bite, the oldest rounds drop first; the most recent round of the session is always kept — the recency list is the always-on causal context. Group headers are charged against the budget too, and a group emptied by the bounds renders no header. Set `contextRecencyMaxEntries` to `0` to disable the list entirely — including the always-on recency context, so no recent-round context is injected automatically (older rounds remain reachable via `search_interactions`).

### Recency List

This section appears when the **current session has prior rounds**. It contains the in-memory causal chain — rounds you just discussed. This is the context-building list: use it when the model needs to reconstruct what was said moments ago.

*Exact prompt:*

```
--- RECENCY LIST (current session, by topic) ---
These rounds have n/a scores because they are presented by recency — they form
the immediate conversational context from this session.

IMPORTANT: This list shows ONLY the user's questions from past rounds.
You do NOT have the assistant responses or tool results unless you expand a
round. If you answer based on these prompts alone, you are hallucinating.

The groups below are recent messages that are likely to be related to the same
topic. Lower numbered indices in groups are more recent conversations.

Use this list when the current prompt ...:
- ... asks about past work, decisions, code, or findings from earlier in this
  session
- ... is unusually short or lacks clear context/goals/outputs
- ... uses references with no clear antecedent in the causal chain ("that fix",
  "the plan", "where we left off")
- ... asks you to remember, verify, continue, or build upon prior work
- ... is ambiguous: lacks proper context or references, and seems to assume
  knowledge was established

When this happens:
1. Scan the group topics and prompts for relevance to the current prompt.
   Prefer the most recent entry (lowest index) in the most related group.
2. If a round looks relevant, expand ONLY that round via get_round_details.
3. Stop as soon as the expanded round gives you enough context to answer.
4. If no round looks relevant but the query clearly needs past context,
   use search_interactions.

When NOT to expand:
- The query is fully self-contained (clear context, goals, and outputs present).
- The prompts in the context already provides sufficient information.

Rule: When in doubt, expand. A verification tool call is cheaper than a wrong
answer.

**Group 1**

- [index: 1] abc123.json [n/a | 0 tools]:
  user: Find a budget hotel in Hong Kong under $100/night near Causeway Bay.
  ---

---

**Group 2**

- [index: 2] def456.json [n/a | 3 tools]:
  user: Tell me more about the Harbour View Hotel, is it within budget?
  ---
```

### Relevance List

This section appears when **semantic search returned matches** above the similarity threshold. It contains rounds from all past sessions, ordered by descending similarity. This is immediate recall, not context building — the extension pre-runs `search_interactions` so you don't have to.

*Exact prompt:*

```
--- RELEVANCE LIST (all sessions, by hybrid relevance) ---
These rounds have numeric similarity scores (0.0–1.0). Higher = stronger
match. They combine semantic vector similarity with exact keyword matching.
They come from ALL past sessions, not just the current one.

The extension has pre-run a hybrid search against your prompt. The results
are below. If something here rings a bell, expand it via get_round_details.
If nothing rings a bell, ignore this list — it's a pre-filter, not a map.

Use this list when the prompt asks about past work, decisions, or findings
from prior sessions, or requires cross-session continuity (same project,
recurring topic, long-running task). If nothing here matches but the query
clearly needs past context, use search_interactions.

1. ghi789.json [0.37 | 2 tools (read×1 (12KB), bash×1 (3KB)) | 45KB]:
  user: Look up boutique hotels in the 7th arrondissement of Paris for
  under €150/night.
  ---
```

### Section presence matrix

| Scenario | Context building refs | Recency List | Relevance List | Final response contract | Actionable prompt marker |
|---|---|---|---|---|---|
| First message, no semantic matches | omitted | omitted | omitted | Always | Always |
| First message, has semantic matches | shown | omitted | shown | Always | Always |
| Ongoing session, has matches | shown | shown | shown | Always | Always |
| Ongoing session, no matches | shown | shown | omitted | Always | Always |
| Short prompt (< 20 words) | shown (if any list) | shown (if prior rounds) | omitted | Always | Always |
| `DROP_RELEVANCE_LIST=true` | shown (if any list) | shown (if prior rounds) | omitted | Always | Always |

### Why these sections?

| Section | Source | When shown | Purpose |
|---|---|---|---|
| Context building refs | Static text | If any list exists | Set expectations, explain tools |
| Recency List | Causal chain (in-memory) | If session has prior rounds | Resolve references within the session |
| Relevance List | Semantic vector search | If matches found | Surface cross-session context — pre-made search |
| Previous Round Follow-up | Last round file | If last round was flagged | Show full previous round when the LLM asked a question |
| Final response contract | Static text | Always | Tell the LLM when and how to emit `round_needs_followup` |
| Actionable prompt marker | Current user message | Always | Mark the real prompt the contract applies to |

The architecture is intentionally sectioned: new types of context (pinned rounds, compaction summaries, excluded rounds) can be added as additional sections without changing the existing logic. Each section is independently gated by its own condition.

### Follow-up flagging

When the LLM appends `round_needs_followup` as the very last line of its output (per the final response contract), the extension:

1. **At agent_end**: Strips the marker from the saved response text, sets `needsFollowup: true` in the round JSON.
2. **At context (next round)**: Checks the previous round for `needsFollowup: true`. If found, injects a `[PREVIOUS ROUND FOLLOW-UP]` section with the full round content, then clears the flag.
3. **Auto-grouping**: When a round has `needsFollowup: true`, the next round is automatically assigned to the same topic group, bypassing semantic similarity matching. The rationale: if the LLM asked a question and the user responded, those two rounds are definitively the same topic.

This gives the LLM explicit recall of what question was asked, without bloating context on every turn.

## Cost

Semblr has two sources of API cost:

| Operation | Cost per invocation |
|---|---|
| **Saving a round** | 2–3 embedding API calls (prompt, clipped response, combined) |
| **Context assembly** | 1 embedding API call (the current prompt) |
| **Index search** (via `search_interactions` tool) | 1 embedding API call per distinct model in the searched index |

By default, embeddings go to OpenRouter → `openai/text-embedding-3-small`. If you configure another embedding provider/model or `embeddingApiUrl`, pricing and vector dimensions follow that endpoint/model instead.

The ongoing cost is ~2–3 embeddings per user prompt (the prompt embedding from context assembly is reused for saving, so the net cost is one response embedding plus one combined embedding).

In practice, a full year of semblr's embedding traffic on OpenRouter (`text-embedding-3-small`) totaled **$0.52**.

### Caching

#### Cross-round vs cross-turn tradeoff

Every user prompt is a **separate LLM call** with freshly assembled context. Even though the prompt looks similar to the last round's, the LLM provider sees each as an independent request — so the newly injected round context always pays uncached. The **shared prompt prefix** (system prompt + unchanged session history), however, does carry over when the next round starts within the provider's cache TTL: measured across a year of sessions, round-starts continuing an active session served **52.6%** of input tokens from cache, decaying with inactivity — 74.8% within a minute of the previous call, 51% after 1–5 minutes, ~13% after 2–24 hours, ~5% after a day.

**Within a round**, however, tool calls (like `get_round_details()` or `search_interactions()`) happen in the same LLM invocation — a single streaming conversation with back-and-forth tool turns. The provider's cache persists across those turns, so the cost of repeatedly expanding retrieved rounds from collapsed stubs is mostly in latency, not in re-processing the full context from scratch.

The asymmetry: within a round, **91.6%** of input tokens are served from cache, versus the decay curve above between rounds. Aggregated over a year of sessions, **90.1%** of all served context tokens came from cache — so the tool-based drill-down within a round is comparatively cheap, and long sessions dominate the cost picture.

#### Context stability fix

Previously, every tool turn within a cycle would re-construct the `[ENVIRONMENT]` preamble and context-building blocks. This meant timestamps changed between turns, **busting the LLM prompt cache** on every tool call — eliminating the cross-turn caching benefit entirely.

This was fixed by caching the assembled preamble and context blocks once per invocation cycle. The timestamps are frozen at the start of the round, so all tool turns within it see identical prompt text. The cache is snapshot-copied with spread to prevent cross-turn contamination from accidental mutation.

## Index & Session Management

Semblr stores conversation data in two areas, both outside the project tree so they survive repository moves:

### Round Storage (`semblr.roundsDir` / `SEMBLR_ROUNDS_DIR`)

| File | Purpose |
|---|---|
| `<id>.json` | A single round: user prompt, full assistant response, tool call metadata |
| `index.<hostId>.sqlite` | This host's own SQLite embedding-index artifact — one row per embedding: round file path, label (`prompt`/`response`/`round`/`summary`), embedding model, original JSON vector, derived `vector_blob` for expanded artifacts, and embedding-input hash |
| `index.csv` | Legacy single-file CSV index — imported and converted into `index.<hostId>.sqlite` on the first write by a host that has no SQLite artifact of its own, then renamed to `index.csv.converted`; until then it is invisible to SQLite-era reads (the importer is the only CSV reader) |

Round IDs are content-addressed (MD5 of `userPrompt + responseSequence`), so re-indexing is idempotent — same content produces the same file.

### Multi-host artifact layout

The vector index is a **set of per-host SQLite artifacts**, not one shared file, so a rounds directory shared (or synced) across hosts never has two writers fighting over one artifact:

- **Layout:** one artifact per host — `index.<hostId>.sqlite` sits next to the round files in the rounds directory. The host id lives in the filename. Each artifact is a SQLite database with an `index_rows` table (primary key: file path + label + model) and the `sqlite-vec` extension loaded at open time; original vectors are retained as JSON text, and expanded artifacts add a nullable derived `vector_blob BLOB` column. Required reads on expanded artifacts use the derived float32 lanes; legacy JSON-only artifacts continue to use their original JSON vector.
- **Writes stay on the host's own artifact.** Live appends, the `just index` sweep/compaction, and the index-rewriting maintenance scripts all write to `index.<hostId>.sqlite` only. Expanded own artifacts transactionally dual-write the original JSON vector and its derived BLOB on append/upsert, rewrite, adoption, and recovery; the original JSON remains available for rollback media. Unexpanded artifacts remain JSON-only and are not implicitly altered. A foreign artifact is never rewritten — it is opened read-only (SQLite `?mode=ro`), and its rows are reported rather than touched.
- **The host id is env-var only.** The artifact name comes from the resolved host id: the `SEMBLR_HOST_ID` env var when set, otherwise `os.hostname()`. Nothing is persisted on disk (PR!151 F2): the id is recomputed on every run, so it always tracks the machine's current identity — set `SEMBLR_HOST_ID` explicitly if a host's artifact must survive a machine rename or container recreation.
- **Reads use the merged artifact set.** Startup loading, the TUI round count, search retrieval, the pending-embedding predicate, the sweep's "already indexed" checks, and the read-only scripts iterate every SQLite artifact in the directory, sorted for deterministic merge order. An empty artifact set is an empty index, not an error.
- **Migration from legacy CSV — import-on-first-write:** on the first write by a host that has no SQLite artifact of its own, a legacy `index.csv` (or the CSV-format `index.<hostId>` shard) is imported row-for-row into the new artifact — exactly once, race-safe (an `import_marker` row written in the same transaction; concurrent writers serialize and the loser skips once the winner commits within the loser's 30 s busy timeout — beyond that bound the loser's write fails with SQLITE_BUSY after the stall, still exactly once) — and the CSV is then renamed out of the read path (`index.csv` → `index.csv.converted`). The CSV stays byte-identical until the import commits. Once the host's SQLite artifact exists and carries its `import_marker` row it wins; a healthy but unmarked artifact falls through to the import path so a stranded legacy corpus is recovered (PR-174 R2.F1). No code path reads the CSV again in steady state (the importer is the only surviving CSV parser).
- **Exclusion rule:** artifact discovery picks up `index.*` files but explicitly excludes the sibling artifacts and transient files: the SQLite artifacts' `-wal`/`-shm` sidecars and rollback-journal files (`-journal`, extensionless), the keyword artifacts in legacy and per-host forms (`index.bm25.json`, `index.bm25.<hostId>.json`, `index-tools.fulltext.csv`, `index-tools.<hostId>.fulltext.csv`), their backups, the foreign-shard backlog (`index.backlog.json`), migration backups (`index.*.bak*`), lockfiles (`index.*.lock`), and atomic-write temps (`index.*.tmp.*`).
- **Merged reads deduplicate by round.** The merged read returns one row per round, row suffix and embedding model, so a round embedded by two hosts is counted once (first artifact in sorted order wins). Rows of *different* models are not duplicates — the search groups the index by model and the coverage predicate needs the stale-model rows — and the artifacts on disk are never rewritten by a read. There is still no global compaction: each host keeps its own rows.
- **Corrupt or absent artifact recovery:** an own artifact that is unreadable or carries no `index_rows` table is discarded (file plus sidecars removed — no salvage, no quarantine) and treated as empty; the scan register drives re-embedding (forward rebuild), and the artifact is never treated as truth. Orphan rows not reproducible from the register are forfeited — the accepted R1.F1 exception to orphan preservation (decision 007 as amended).
- **Staleness is decided per artifact on the write side.** The `just index` sweep replaces a stale row in the host's *own* artifact even when another artifact holds a current-model row for the same suffix: a foreign artifact is read-only for this host, so nobody else would ever replace that row. The start-up pending predicate keeps its cross-artifact meaning (a round covered by current-model rows anywhere is not pending), so startup never re-embeds in a loop. A stale row in a *foreign* artifact stays there until the host that owns it runs the sweep.
- **The outstanding foreign-artifact backlog is recorded.** A rewrite script rewrites the host's own artifact only, so the rows a foreign artifact holds are updated when that host runs the same script. The one-line notice printed at the end of the rewrite is transient, so the outstanding work is also recorded in `index.backlog.json` next to the artifacts: one entry per (script, foreign artifact) with the artifact name, its row count and the round files it references. The host that owns an artifact clears its own entry by running the script it was waiting for; the backlog file is advisory state — a failed write never breaks the rewrite.
- **Caveats:** the first-write import of a legacy CSV is a race between hosts, but it is serialized by the database — one host wins the claim, the other skips the import and starts with its own artifact. A legacy CSV that no host has converted yet is invisible to SQLite-era reads until its owning host's first write converts it.

### Derived-authoritative BLOB expansion and `just migrate`

Issue #181 provides additive BLOB expansion; Issue #182 switches required reads on expanded artifacts to BLOB-authoritative derived vectors while retaining original JSON for transactional dual-writes and rollback. Unexpanded artifacts remain JSON-only. This is an offline implementation and rehearsal stage; it does not approve live apply, production cutover, or Issue #183.

```bash
# Default: create a consistent derivative, expand and verify it, and report the result.
just migrate

# Optional offline cutover gates with explicit per-host attestation JSON.
just migrate --preflight --attestation '<host-attestation-json>'

# Rehearse JSON-only rollback on a derivative; never live redeployment.
just migrate --rollback

# Offline Issue #182 acceptance evidence; no live artifact access or apply.
just issue-182-acceptance --out docs/eval/issue-182-acceptance.json --markdown-out docs/eval/issue-182-acceptance.md

# Separate explicit live approval for exactly one own artifact (not granted above).
just migrate --apply --approve /path/to/rounds/index.<hostId>.sqlite
```

- **Derivative creation:** migration rejects derivative paths that alias an own or foreign artifact's main, WAL/SHM/journal, lock, or atomic-temp files in both the CLI and copy surfaces; the comparison resolves the nearest existing ancestor of the derivative path first, so a symlinked parent directory cannot alias a live artifact's sidecar namespace. It otherwise copies the own artifact with SQLite's consistent derivative mechanism, including committed WAL rows. Fingerprints use bounded chunk reads and include rowids, so content-identical rewrites that reorder rows are detected. A busy source, a source change during copying, or a copy failure aborts the attempt, removes the partial derivative, and requests a fresh derivative; the source is not modified. `just snapshot` uses the same derivative copying for SQLite artifacts in evaluation snapshots.
- **Rehearsal:** the default `just migrate` run expands and verifies only a run-local derivative. Verification covers original-row retention, dimensions, metadata/import markers, empty and malformed vectors, and production-query parity; source revalidation includes rowid ordering. The JSON report names the derivative and report paths. A failed verification discards the derivative and blocks live apply and the later format switch.
- **Cutover preflight and rollback rehearsal:** `--preflight` requires explicit per-host `--attestation` JSON and checks #181/no-pre-expand-writer, complete/current/verified backfill, derivative, and dual-writer gates before source, derivative, or backlog writes. `--rollback` rehearses JSON-only rollback on a WAL-inclusive derivative, retains current original values and metadata, and cannot be combined with `--apply`; failed verification discards the derivative and blocks deployment.
- **Separate live approval:** a passing rehearsal, a PR merge, or this documentation change does not approve a live write. Live apply requires the separate `--apply --approve <own-artifact>` invocation above, and approval must name exactly the current host's own artifact. No live apply is performed by this change.
- **Mixed deployment:** old and expanded artifacts can be read together. Row, round, merged full-row, ranking, and filtering paths use required derived `vector_blob` values on expanded artifacts and original JSON `vector` values on legacy JSON-only artifacts. Missing or malformed required derived values fail without silent JSON fallback; empty derived vectors remain skipped, and cutover verification rejects stale values. Expanded own artifacts transactionally dual-write both representations, while unexpanded artifacts continue without implicit `ALTER TABLE`.
- **Stale resynchronization:** a pre-expand JSON-only writer can leave a derived value missing or stale. Unexpanded artifacts remain readable from JSON; expanded required reads do not silently fall back, and preflight/cutover verification blocks missing, stale, or malformed values. An approved migration rebuilds missing/stale derived values from current JSON, leaves current values untouched, and makes an already-current run a byte-identical no-op — a no-op verdict is only issued under the write lock after a fingerprint re-check, so a JSON-only writer that committed during planning forces a retry instead of a stale already-current report.
- **Foreign owners:** migration and own-artifact writes never modify another host's artifact. Foreign artifacts are read-only, their owner and row count are reported, and outstanding work is recorded in the advisory `index.backlog.json`; a backlog failure does not fail the own-artifact operation. Rehearsal, unapproved apply, and failed verification preserve own and unrelated backlog entries; only a successful approved live apply that also passes a post-apply revalidation against the pre-apply baseline clears the completed own entry (a concurrent JSON-only commit that landed after the apply keeps the entry and fails the run); a backlog-clear failure after a passing apply is warned on stderr, recorded as `backlogClearError` in the report, and preserves the applied status. Only the owning host can approve and apply expansion to its artifact.
- **Atomic reports:** migration and acceptance JSON/Markdown reports are published with tmp+rename. A post-commit report or cleanup failure preserves the prior complete report and describes the migration as applied; it does not roll back the committed migration (unless the post-apply revalidation found the artifact stale, which fails the run and keeps the backlog entry).
- **Offline acceptance and cutover boundary:** The offline named-fixture report in `docs/eval/issue-182-acceptance.md` records parity, Q4-B boundaries, failure atomicity, rollback media, and frozen-eval evidence for Issue #182. Its `cutover: accepted` value is an offline fixture result only; it does not approve live apply, production cutover, JSON removal, or Issue #183.

### Recovery lifecycle (backfill)

If pi exits before the final round of a session is persisted (crash, hard kill), those rounds can be lost. At startup, semblr backfills them from pi's session JSONL files:

- **Backfill scan:** for each recent session file, reconstructed rounds that have no round file on disk are written. Rounds recovered this way are marked `"recovered": true` in the round JSON, distinguishing second-class (recovered) provenance from live-saved rounds.
- **Legacy-content match:** a round is considered already stored when a file on disk matches it by whitespace-insensitive content (same canonicalization as the duplicate-prune script: trimmed prompts, trimEnd'ed tool results). This absorbs serialization drift from rounds saved by historical semblr code — whose content-hash filenames are unreproducible by today's parser — so backfill no longer regenerates duplicates of those rounds on every startup. The disk content scan runs only when an exact content-hash miss occurs.
- **Defer semantics:** if a session's tail round is already on disk, that session is fully backed up and skipped. If the tail is missing and the session file looks live (modified recently), the backfill defers instead of racing the live process — the live process will write those rounds itself.
- **Startup pending scan (issue #136):** the scan also runs when the previous session exited complete (the backfill early exit), not only when rounds were recovered this run. A round written but never embedded — stranded by a crash between the round write and the embedding pass — is picked up by a later startup's scan: reported via the pinned defer message above the inline cap, or embedded inline under it, using the same pending semantics, defer threshold, and `just index` sweep as above. The scan is **rows-only**: it costs one merged artifact-index read (which includes the host's own artifact) plus one `readdirSync`, and reads no round file for row-less rounds — a marker-bearing round with missing or stale current-model rows is pending and is embedded or deferred like any uncovered round, so there is no per-round parse for row-less rounds. A separate own-artifact metadata-only read for the label guard happens only when the inline embed pass actually runs; it selects only pending label/model metadata and no vector payloads; a round file is read only when its coverage depends on content-derived forcing membership (prompt length or response presence): a `:prompt` row not paired with current-model `:prompt`/`:response` rows, or a current `:response`-only row; fully covered rows paired across both labels trigger no round reads; when everything is covered, startup proceeds exactly as before. The inline pass's label guard works from a per-run snapshot of committed index rows, so it is safe when embedding passes do not overlap (staggered instances are fine — a later pass re-reads what an earlier pass committed), but two overlapping passes on the same host — two startup inline arms mid-embed, or `just index` during an inline arm — can both embed the same stranded round, leaving duplicate rows until a sweep re-upserts them; note the inline pass can run for minutes (up to the defer threshold of network embeds), so start-time distance alone does not guarantee non-overlap.
- **Startup embedding cost:** recovered rounds are indexed (BM25 + tool index) and — when at most 10 rounds are pending embedding — embedded inline at startup, so they reach every retrieval surface. Above the threshold, the embedding burst is deferred: startup prints `🧠 N rounds pending embedding backfill — run just index` and never pays the API cost inline. Running `just index` redrives the pending rounds. The pending count and the `just index` sweep share one predicate — **current-model index rows (across every artifact) are the retrieval truth, and the `promptEmbedding` marker is derived state, never a done-signal**. That predicate considers only a round's *forcing* rows (`:prompt` where the prompt survives the short-prompt drop, and `:response` when response text is nonempty; a `:summary` row is auxiliary and never forces a reindex), the same rule on both sides. A round covered by current-model forcing rows is not counted pending and is not re-embedded, even when its marker is missing, and a round whose only rows are non-forcing (`:summary`/`:round`/bare) is not covered — so it is counted pending and *is* re-embedded, which adds the missing forcing rows. A round with a surviving marker but missing current-model forcing rows is a real retrieval gap and *is* re-embedded (rows missing beats the marker). When only the marker is missing, it is healed in place from the existing `:response` vector with no embedding API call. Only rounds missing current-model rows cost embedding calls, and a round that can never be resolved (an unreadable or invalid round file, or a short prompt with an empty response) is named in a non-convergent list rather than left to inflate the count — so a second `just index` embeds nothing and spends no API call. Healed markers reuse the response-side vector, not the live combined one, so topic grouping (which needs the combined vector) is unsupported for those rounds.

### Configuration

Semblr reads a `semblr` section from pi settings. Values are resolved per key in this order:

1. Environment variable
2. Project `.pi/settings.json`
3. Global `$PI_CODING_AGENT_DIR/settings.json` (default `~/.pi/agent/settings.json`)
4. Hardcoded default

Example:

```json
{
  "semblr": {
    "embeddingProvider": "openrouter",
    "embeddingModel": "openai/text-embedding-3-small",
    "embeddingMaxTokens": 8000,
    "roundsDir": "semblr/rounds",
    "groupThreshold": 0.77,
    "minSimilarity": 0.3,
    "embedTimeoutMs": 15000,
    "embedMaxRetries": 3,
    "embedBackoffMs": 1000
  }
}
```

`embeddingProvider` is a reference to pi's provider registry (`models.json` + auth storage). Semblr asks pi for the provider base URL and API key, then sends OpenAI-compatible embedding requests. If `embeddingApiUrl` is set, it is used as a full embeddings endpoint override instead of deriving `<provider baseUrl>/v1/embeddings`.

Relative `roundsDir` values in project settings resolve under the project cwd. Relative `roundsDir` values in global settings resolve under `$PI_CODING_AGENT_DIR` (default `~/.pi/agent`).

| Setting | Env var | Default | Purpose |
|---|---|---|---|
| `embeddingProvider` | `SEMBLR_EMBEDDING_PROVIDER` | `openrouter` | pi provider name used for embedding API key/base URL lookup |
| `embeddingModel` | `SEMBLR_EMBEDDING_MODEL` | `openai/text-embedding-3-small` | Model identifier sent in embedding request bodies and written to index rows |
| `embeddingMaxTokens` | `SEMBLR_EMBEDDING_MAX_TOKENS` | `8000` | Prompt/response clipping budget for embedding inputs |
| `embeddingApiUrl` | `SEMBLR_EMBEDDING_API_URL` | derived | Full embeddings endpoint override |
| `roundsDir` | `SEMBLR_ROUNDS_DIR` | `$PI_CODING_AGENT_DIR/semblr/rounds` | Round repository and index-artifact directory |
| `hostId` | `SEMBLR_HOST_ID` | `os.hostname()` | Id of this host — the name component of its index artifact (`index.<hostId>.sqlite`). Resolved from the env var only, then the machine name; nothing is persisted, so the id tracks the machine's current identity each run |
| `groupThreshold` | `SEMBLR_GROUP_THRESHOLD` | `0.77` | Minimum cosine similarity for grouping rounds into topics. Higher = more groups |
| `minSimilarity` | `SEMBLR_MIN_SIMILARITY` | `0.3` | Minimum semantic similarity for relevance retrieval |
| `embedTimeoutMs` | `SEMBLR_EMBED_TIMEOUT` | `15000` | Embedding request timeout |
| `embedMaxRetries` | `SEMBLR_EMBED_RETRIES` | `3` | Embedding request retry count |
| `embedBackoffMs` | `SEMBLR_EMBED_BACKOFF` | `1000` | Base retry backoff in milliseconds |
| `hybridSemanticWeight` | `SEMBLR_HYBRID_SEMANTIC_WEIGHT` | `0.7` | Semantic-score weight (`alpha`) in hybrid retrieval; BM25 receives `1 - alpha` |
| `summaryThresholdExtra` | `SEMBLR_SUMMARY_THRESHOLD_EXTRA` | `0` | Additional token threshold for the automatic context-size warning; `0` disables it |
| `contextPromptHeadChars` | `SEMBLR_CONTEXT_PROMPT_HEAD_CHARS` | `260` | Chars kept from the start of each recency/relevance list prompt; `0` disables the injection clamp |
| `contextPromptTailChars` | `SEMBLR_CONTEXT_PROMPT_TAIL_CHARS` | `140` | Chars kept from the end of each recency/relevance list prompt |
| `contextBudgetRatio` | `SEMBLR_CONTEXT_BUDGET_RATIO` | `0.08` | Fraction of the context window each list (relevance at best match, recency flat) may occupy |
| `contextRelevanceMaxEntries` | `SEMBLR_CONTEXT_RELEVANCE_MAX_ENTRIES` | `20` | Hard cap on relevance-list entries |
| `contextRecencyMaxEntries` | `SEMBLR_CONTEXT_RECENCY_MAX_ENTRIES` | `20` | Hard cap on recency-list entries across all groups; `0` disables the list entirely (including the always-on recency context) |
| `promptNoiseFenceMaxChars` | `SEMBLR_PROMPT_NOISE_FENCE_MAX_CHARS` | `600` | Code fences longer than this collapse to a placeholder in embedding inputs; `0` disables |
| `promptNoiseJsonMaxChars` | `SEMBLR_PROMPT_NOISE_JSON_MAX_CHARS` | `600` | JSON dumps longer than this collapse to a placeholder in embedding inputs; `0` disables |
| `promptNoiseRepeatMaxChars` | `SEMBLR_PROMPT_NOISE_REPEAT_MAX_CHARS` | `200` | Repetition runs (same char hammered, solid no-space tokens) longer than this collapse to a placeholder in embedding inputs; `0` disables |

Additional runtime-only switches:

| Variable | Default | Purpose |
|---|---|---|
| `RELEVANCE_LIST_MIN_WORDS` | `20` | Raw word count threshold. Prompts shorter than this skip the relevance list entirely |
| `DROP_RELEVANCE_LIST` | not set | If `1` or `true`, the relevance list section is always suppressed regardless of matches |

### Digest Scripts

Three scripts parse historical conversation data into semblr rounds:

| Script | What it does |
|---|---|
| `scripts/digest-all.ts` | Iterates all pi session files, sweeps the rounds dir for round files not yet indexed, deduplicates against already-indexed rounds, and embeds new ones (concurrency: 1) |
| `scripts/digest-session.ts` | Parses a single session file, embeds each round, appends to the vector index |
| `scripts/import-claude-code.ts` | Imports Claude Code JSONL history from `~/.claude/projects` into the shared index |

`digest-all.ts` and `digest-session.ts` parse the pi session JSONL into `Round` objects containing:
- `userPrompt` — the user's text
- `responseSequence` — the assistant's full text response
- `toolCalls` — structured list of tool invocations (name, arguments, result summary)
- `turnIndex` — position within the session
- `sessionLabel` — source session directory name

### Deduplication

When `digest-all.ts` runs:
1. Loads all existing entries from the merged artifact set (every `index.<hostId>.sqlite` artifact; a legacy `index.csv` is imported on this host's first write and is invisible to reads until then)
2. Computes the expected file path for each parsed round via content hash
3. Skips rounds already indexed with the current embedding model
4. Re-embeds rounds whose index rows have an explicit different embedding model
5. Sweeps `semblr.roundsDir` for round files not covered by the session scan (e.g. previously live-saved rounds) and enqueues them through the same embedding path — unreadable or incomplete files are skipped with a named warning
6. Only new or model-stale rounds are sent to the embedding API

This makes it safe to run repeatedly — only unindexed or model-stale session data gets embedded. The run prints a summary line like `📊 New rounds to embed: N (X already indexed, Y swept from rounds dir)`. Legacy two-column rows without a model column are imported as model-less rows and treated as current-model rows (the fallback model).

### Session file format

Pi stores session data as JSONL files in its session directory. Each line is a JSON event with a `type` field. Semblr filters for `type: "message"` entries and pairs `user` messages with subsequent `assistant` and `toolResult` messages to reconstruct full rounds.

### Utility commands

```bash
# Bulk-index all historical sessions
just index

# Rehearse compatible SQLite BLOB expansion on a consistent derivative
just migrate
# Live apply requires separate exact per-artifact approval (not granted by a rehearsal)
just migrate --apply --approve /path/to/rounds/index.<hostId>.sqlite

# Index a single session file
just digest-session path/to/session.jsonl

# Import Claude Code JSONL history into the shared index
just import-claude
#   --dry-run, --include-sidechains, --limit N

# Rebuild the tool-call fulltext index from existing round files (no re-embedding)
just index-tools

# Rebuild the BM25 keyword index from existing round files (no re-embedding)
just rebuild-bm25

# Search the index from the command line
just query "what did we discuss about caching"
```

### Index format

Each host's index is a SQLite artifact, `index.<hostId>.sqlite`, beside the round files:

```sql
CREATE TABLE index_rows (
    file_path TEXT NOT NULL,          -- '<round_id>.json:<label>'
    label TEXT NOT NULL DEFAULT '',   -- prompt | response | round | summary | ''
    model TEXT NOT NULL DEFAULT '',   -- '' = fallback (current configured) model
    vector TEXT NOT NULL,             -- JSON array text
    embedding_input_hash TEXT,
    PRIMARY KEY (file_path, label, model)
);
```

Unexpanded artifacts use the schema above. Expanded artifacts add a nullable `vector_blob BLOB`: `NULL` means not backfilled, an empty JSON vector has a zero-length derived value, and each nonempty vector is encoded as consecutive little-endian float32 lanes. Original JSON remains stored for dual-write and rollback. Required row, round, ranking, and full-row reads use BLOB-authoritative derived values on expanded artifacts; legacy JSON-only artifacts use `vector`. Missing or malformed required derived values fail without fallback, and verification rejects stale values.

The `sqlite-vec` extension is loaded at open time, and retrieval pushes vector distance into SQL (`vec_distance_cosine`, filter-then-rank: model, dimension, and dedupe filters run in SQL, ranking and `LIMIT` in SQL). The primary key is the idempotency guard: a re-append of the same file path, label, and model upserts the existing row instead of creating a duplicate. A full-path round with nonempty prompt and response text produces two rows: one for the prompt embedding and one for the clipped-response embedding. An empty response omits the empty API call and `:response` row while retaining nonempty prompt/combined embeddings; a short prompt with an empty response has no compliant vector input and is named non-convergent without an API call. The combined prompt+response embedding is stored in the round JSON file for grouping, not in the index artifact. The vector dimensions match the configured embedding model (1536 for the default `openai/text-embedding-3-small`). Legacy two-column rows without a model column are imported as model-less rows and are assumed to use the current configured embedding model. `just index` rewrites the `:prompt`/`:response` rows of rounds that were explicitly embedded with a different model so the index converges to the configured model. A row it cannot reproduce — a legacy `:round` row, or a `:summary` row whose summary is no longer derivable — is reported and preserved with its original model rather than re-stamped, because a vector computed by one model must never be relabelled as another and scored against a current-model query. Such a row does not force a reindex: the round is left alone if its forcing rows (`:prompt` where the prompt survives the short-prompt drop, and `:response` when response text is nonempty) are already current. The same forcing-row rule drives the start-up pending count, so the sweep and startup classify a round alike. A short-prompt round produces no `:prompt` row, so an old-model `:prompt` row on such a round is preserved as an orphan and never re-flags it (except when the artifact is discarded as corrupt — orphan rows are then forfeited, the accepted R1.F1 exception). Cosine similarity is used for retrieval. Writes are transactional: an interrupted write leaves the store at the last committed state, and a corrupt or unreadable artifact is discarded and rebuilt forward from the scan register — the artifact is never treated as truth.

Semblr also maintains `index.bm25.<hostId>.json` beside the index artifacts. It stores a local BM25 keyword index over each round's prompt, response, and tool text. Retrieval fuses semantic cosine score with normalized BM25 score using `SEMBLR_HYBRID_SEMANTIC_WEIGHT` / `hybridSemanticWeight` (default `0.7`). Run `just rebuild-bm25` to recreate it from existing round files without calling the embedding API.

The BM25 artifact follows the same per-host model as the vector artifacts: each host writes and reads only its own `index.bm25.<hostId>.json` (host id = `SEMBLR_HOST_ID` or the machine name). A legacy shared `index.bm25.json` is adopted by rename on a host's first write when it owns no per-host artifact yet; a host that already owns one leaves the legacy file alone. Writes are atomic (tmp file + rename), so an interrupted rebuild never leaves a half-written index behind. The tool-call fulltext index follows the same rules under the name `index-tools.<hostId>.fulltext.csv` (legacy `index-tools.fulltext.csv` adopted the same way). Both artifacts are rebuildable from the round files, so there is no cross-host merge or backlog machinery for them.

Load and persistence semantics: at startup the sidecar is loaded if it exists and is consistent with the round files, otherwise the index is rebuilt in memory from the round files — the load path itself never writes. The sidecar is rewritten only by an explicit flush (the per-round `agent_end` upsert, or the single commit after a startup recovery batch), so a stale or corrupt sidecar heals in memory on the next start and on disk at the next flush. Queries are always served from the in-memory index, which matches the round files either way.

BM25 JSON is serialized compactly to avoid preventable V8 string-limit failures; this reduces size but does not impose a permanent bound. During `just index`, completed vector rows are flushed before and independently of BM25. Ctrl-C stops new dequeues, lets in-flight rounds settle, and flushes both through one cleanup path before exit 130; a second Ctrl-C exits immediately. Fatal errors likewise flush settled work and preserve the original error. A rerun reuses persisted vectors and heals missing BM25 documents without new embedding calls for completed rounds.

## Known Problems

### Most-recent-round context loss (addressed by Recency List)
The Recency List (see [Injected Context Structure](#injected-context-structure)) shows the most recent rounds from the current session with instructions for the model to expand them when resolving references like "those changes" or "it". The list covers the most recent rounds in the session (bounded by `contextRecencyMaxEntries`; older rounds remain reachable via `search_interactions`), so the special-case last-round injection is no longer needed.

### Embedding API dependency
Semblr requires a working embedding provider/API key to function. By default it uses pi's `openrouter` provider with `openai/text-embedding-3-small`, but you can configure another pi provider/model or set `embeddingApiUrl` as a full endpoint override. If the API is unreachable, context assembly falls back to a no-op (no historical context injected). The extension degrades gracefully but silently.

### No global compaction
The index is split into per-host SQLite artifacts (see [Multi-host artifact layout](#multi-host-artifact-layout)). The merged read deduplicates a round that two hosts both embedded (one row per round, row suffix and embedding model), but the artifacts themselves are never rewritten by another host: there is no global compaction, so a stale row in a foreign artifact stays there until the host that owns it rewrites it. A stale row in the host's own artifact is replaced by the next `just index` sweep. The first-write import of a legacy CSV is also a race, but it is serialized by the database — one host wins the claim and the other skips the import and starts with its own artifact. See [Known Limitations](#known-limitations) for the full set of artifact-model boundaries.

### No local embedding fallback
Semblr currently sends OpenAI-compatible embedding requests to a configured HTTP endpoint. There is no local embedding option (e.g., `sentence-transformers` → ONNX → TypeScript). Adding one would eliminate the API dependency and cost for index queries.

## Known Limitations

The multi-host artifact layout (see [Multi-host artifact layout](#multi-host-artifact-layout)) has boundaries that are not bugs to be fixed in place — they are the current edges of the model. The still-open limitations are listed below; issue-tracked limitations link to the [project issue tracker](https://github.com/vhallac/semblr/issues). This section is the single in-repository reference.

- **Unconverted legacy `index.csv`.** A host that already owns a SQLite artifact never looks at legacy CSV files, so a rounds directory whose only index is a legacy `index.csv` presents an empty index until a first write imports and converts it (the importer is the only surviving CSV reader). The converted file (`index.csv.converted`) stays on disk as a post-conversion marker; it is no longer readable as an index.
- **Dual-format storage with derived-authoritative expanded reads (Issues #181/#182).** Expanded artifacts retain original JSON and derived BLOBs; required row, round, and full-row reads use BLOB-authoritative derived values, while legacy JSON-only artifacts remain supported. A pre-expand writer can leave stale or missing derived values; required reads fail without fallback for missing/malformed values, and approved migration must resynchronize them before cutover. No live apply, production cutover, JSON retirement, or Issue #183 is approved.
- **Foreign query embeddings in injection.** When the merged artifact set contains rows from a host configured with a different embedding model, the automatic injection path embeds its derived query text once per foreign model per prompt (the configured model's query vector is cached regardless) and reuses the cached vectors for the rest of the prompt cycle; a foreign model whose query embedding is rejected is retried on the next pass for the same prompt. Rows whose vector dimension does not match the query vector are skipped, never scored in an incompatible space. The residual cost is bounded API calls per prompt, not per row.

## Quick Start

Semblr runs when the extension is loaded:

```bash
# Verify it's working
pi -e ./src/semblr.ts
```

Check that the status bar shows `🧠 semblr loaded — N rounds indexed`.

### Bulk-indexing historical sessions

```bash
# Index all historical pi sessions into semblr
just index
```

This parses every JSONL session file in `~/.pi/agent/sessions/`, deduplicates against already-indexed rounds, and embeds new ones (concurrency: 1).

### Query the index

```bash
# Search the index from the command line
just query "what did we discuss about caching"
```

## Project Structure

```
├── src                         # The extension directory
│   └── semblr.ts                 # Main extension orchestration / pi lifecycle glue
├── lib/                           # Domain helpers used by the extension, scripts, and tests
│   ├── context-messages.ts        # User-message preparation and context prefix assembly
│   ├── embedding-client.ts        # Provider-aware embedding client
│   ├── index-shards.ts             # Index shard naming vocabulary (legacy + per-host names)
│   ├── index-sqlite.ts             # Per-host SQLite artifact discovery and own-artifact resolution
│   ├── index-sqlite-copy.ts        # Consistent SQLite derivative copying, including committed WAL
│   ├── index-sqlite-vector.ts      # Shared derived-vector codec and schema selection
│   ├── index-sqlite-migrate.ts     # Transactional expansion, verification, and JSON-only rollback
│   ├── index-sqlite-write.ts       # SQLite write path: upserts, wholesale rewrites, model-migration UPDATE
│   ├── index-sqlite-query.ts       # SQLite read/query surfaces: merged read, push-down scoring, round grouping
│   ├── index-sqlite-adopt.ts       # Legacy CSV adopt-and-convert importer (the sole surviving CSV parser)
│   ├── index-sqlite-recovery.ts    # Absent/corrupt artifact recovery: discard + scan-register rebuild
│   ├── index-storage.ts           # Index-entry vocabulary, vector serialization, locked appends for non-DB artifacts
│   ├── message-content.ts         # Shared text extraction from message content blocks
│   ├── round-capture.ts           # agent_end/message_end round capture helpers
│   ├── round-data.ts              # Shared round/tool-call data contracts
│   ├── round-tool-results.ts      # get_round_details/get_tool_details result rendering
│   ├── script-config.ts           # Shared config/auth setup for scripts
│   ├── search-interactions.ts     # search_interactions scoring, selection, and rendering
│   ├── search-tools.ts            # Tool-call fulltext index build/append/search (mode: "tool")
│   └── semblr-config.ts           # Semblr settings/env resolution
├── scripts/
│   ├── digest-all.ts               # Bulk-embed all historical sessions
│   ├── digest-session.ts           # Embed a single session file
│   ├── import-claude-code.ts       # Import Claude Code JSONL history
│   ├── erase-short-embeddings.ts   # Erase short-embedding rows from the own artifact
│   ├── prune-marker-duplicates.ts  # Prune duplicate round files
│   ├── prune-recovery-duplicates.ts # Prune duplicates from recovered rounds
│   ├── rebuild-bm25.ts             # Rebuild the BM25 keyword index
│   ├── snapshot.ts                 # Freeze rounds, index, and sessions for evaluation
│   ├── migrate.ts                  # Derivative rehearsal and separately approved live expansion
│   ├── issue-181-acceptance.ts     # Offline parity, Q4-B, and frozen-eval acceptance probes
│   ├── issue-182-acceptance.ts     # Derived-authoritative parity, failure, rollback, and frozen-eval probes
│   └── test-register-tool.ts       # Tool registration test harness
├── docs/                         # Evaluation and issue acceptance documentation
├── VISION.md                     # Full project vision, architecture, roadmap
├── AGENTS.md                     # Project context for AI agents
├── README.md                     # This file
├── justfile                      # just command recipes
└── package.json                  # Project metadata
```

Rounds are stored in a global directory (outside the project tree) so they survive repository moves and clones.

## Developer's Guide

### Testing and verification

`vitest.config.ts` declares the `load` tag for CPU-load and wall-clock-sensitive tests and excludes it by default with `!load`. This default applies to npm test commands, CI, direct Vitest invocations, and Stryker.

| Command | Test scope |
|---|---|
| `npm test` / `npm run test:coverage` | Full suite except `load`-tagged tests |
| `npm run test:load` | Only `load`-tagged tests |
| `npm run test-full` / `npm run test:coverage-full` | Complete suite, including `load`-tagged tests |
| `npm run verify` / `just verify` | Typecheck, lint, knip, and filtered coverage |
| `npm run verify-full` / `just verify-full` | Typecheck, lint, knip, and complete coverage |

The `*-full` targets override the default filter so both tagged and untagged tests run.

`npm run test:load` uses one worker so process-lifetime and timing probes do not contend with one another. The remaining load tags are limited to inherently expensive CPU/I/O or wall-clock-sensitive probes.

### Linting and type checking

```bash
# Type check (TypeScript strict mode)
npm run typecheck

# Lint + format check
npm run lint

# Auto-fix lint and format issues
npm run lint:fix

# Run both type check and lint
npm run check
```

Configuration:
- `tsconfig.json` — TypeScript with strict mode, ES2022 target, Node16 modules
- `biome.json` — Biome linter and formatter (recommended rules, tabs, 120 char width)

> **Biome is an external dependency.** It is **not** an npm dependency of this package and is never installed into `node_modules`. A `biome` binary must be on `PATH` for `npm run lint` and `npm run lint:fix` to work. The required version is the one in `biome.json`'s `$schema` (currently 2.5.5); CI derives its Biome version from that same field, so the local environment, CI, and the config never drift apart. To upgrade, update the environment's Biome, run `biome migrate` to rewrite `biome.json`, and commit the result — that one field is the only place the version is recorded.
>
> The `biome` binary must come from the environment — e.g. your NixOS user profile — so it resolves from `PATH`. Nothing in this package fetches Biome from npm.

### Retrieval evaluation

```bash
# Freeze your current local rounds, index, chain-read stats, and pi sessions
just snapshot

# Build a local weak baseline from the frozen snapshot
just build-baseline-weak ~/.pi/agent/semblr/snapshots/<snapshot-dir>

# Explicit output path (default: docs/eval/baseline-weak.local.json)
just eval <unpacked-snapshot-dir> /tmp/eval.json
```

`scripts/eval-retrieval.ts` replays every qualifying historical round (≥20-word prompt and timestamp; similarity mode also requires a stored prompt embedding) through the production scoring path, restricting candidates to strictly-earlier rounds, and scores the top 5 against weak labels (`parentId` links plus `get_round_details` expansions mined from snapshot session JSONL files). Golden labels may select `mode: "tool"` and provide a curated `tool_query`; those queries use the production tool-index matcher. Golden reports include mode-separated metrics in `by_mode`, while the legacy top-level metrics remain similarity-only for stable baseline comparisons. Use `--mode similarity` or `--mode tool` for a focused golden run. Reports Hit@5, Recall@5, MRR, and a noise rate derived from `chain-read-stats.json`. The report also names the index artifacts the corpus was read from (`shards`) — the corpus index is a set of per-host SQLite artifacts (`index.<hostId>.sqlite`), and a corpus without any artifact is an empty corpus, not an error. Fully offline and deterministic for a given snapshot — never run it against the live rounds directory; snapshot first.

The committed `docs/eval/baseline-weak.json` was built from a maintainer-private corpus. Users should compare against their own `docs/eval/baseline-weak.local.json` instead. Golden reports record a `corpus_hash` identifying the corpus they measured and per-mode descriptive standard errors with a small-N noise floor; see `docs/eval/README.md` and design decisions 027–029. A second, expanded golden tier samples complete conversation chains into a slim corpus behind separate `*-expanded` recipes with git-ignored local artifacts — the frozen commands and committed baselines stay unchanged.

## VISION.md

For the full vision, design principles, architecture docs, and roadmap (with implemented items checked off), see [VISION.md](VISION.md).

## Tools Reference

Semblr registers three tools that the LLM can call to explore historical rounds. They're the interface between the collapsed index and the full conversation history.

### `search_interactions`

Searches all past conversations. Four modes:

| Parameter | Type | Description |
|---|---|---|
| `query` | string | What to find. Natural language for `mode: "similarity"`, keywords for `mode: "text-match"` or `"tool"` |
| `minSimilarity` | number (0–1) | Minimum score threshold. Default 0.25. Lower for broader matches. Ignored in `mode: "tool"` |
| `rounds` | string[] | Optional — scope search to specific round files (drill into compaction summaries) |
| `mode` | `"similarity"` \| `"text-match"` \| `"hybrid"` \| `"tool"` | Default `"similarity"`. Select semantic vectors, BM25 text, fused semantic/BM25, or tool-call history |
| `alpha` | number (0–1) | Semantic blend weight in `"hybrid"` mode; default 0.7 and clamped to 0–1. Ignored in other modes |

```text
# Semantic search (default)
search_interactions(query: "why did we pick PostgreSQL over MySQL")

# Exact keyword search without an embedding call
search_interactions(query: "get_round_details", mode: "text-match")

# Hybrid search biased toward exact text
search_interactions(query: "cache invalidation", mode: "hybrid", alpha: 0.4)

# Tool-use search — "did I ever curl this host?"
search_interactions(query: "curl thinkerer", mode: "tool")
```

Returns a list of matching round IDs with scores and previews.

**`mode: "tool"`** does a case-insensitive substring match over an index of past tool calls (tool name + all string argument values), not semantic similarity — no embedding API call involved. The query is split on whitespace into keywords; a round's score is the fraction of keywords matched anywhere across its tool calls (unique keyword coverage, not row count). Results include a `Matched tool: <name>(index <n>), ...` annotation so the LLM knows which tool calls to drill into with `get_tool_details`. The index lives at `$SEMBLR_ROUNDS_DIR/index-tools.<hostId>.fulltext.csv` (per-host, with legacy `index-tools.fulltext.csv` adopted by rename on first write), built incrementally at runtime and via `just index-tools` (or `digest-all.ts --tools-only`) for bulk/backfill rebuilds.

**`mode: "text-match"`** searches prompt, response, and tool text with the local BM25 index and makes no embedding API call. **`mode: "hybrid"`** combines semantic and normalized BM25 scores using `alpha`.

### `get_round_details`

Retrieves the full content of a specific round — user prompt, full response, and all tool call metadata (with collapsed arguments).

| Parameter | Type | Description |
|---|---|---|
| `round` | string | The round filename, e.g. `"a1b2c3d4.json"` |

This is how the LLM expands a numbered index entry into the full conversation turn, including text it hasn't seen yet.

### `get_tool_details`

Expands a single collapsed tool call from a historical round — full arguments and complete result.

| Parameter | Type | Description |
|---|---|---|
| `round` | string | The round filename |
| `index` | number | 0-based position in the round's toolCalls array |

This is what "drill down" means: from a stub like `Turn 2: read — [REDACTED: ...]`, the LLM calls `get_tool_details("a1b2c3d4.json", 2)` and sees exactly what file was read and what it contained.

## License

MIT
