# ── semblr ─────────────────────────────────────────────────────────────────
# See VISION.md for architecture and AGENTS.md for project context.

# Configuration is read from Semblr settings/env. For one-off rounds-dir overrides:
#   just --set SEMBLR_ROUNDS_DIR /custom/path index
# or set SEMBLR_ROUNDS_DIR in the environment.
SEMBLR_ROUNDS_DIR := env_var_or_default("SEMBLR_ROUNDS_DIR", "")

# Run the local verification suite
verify:
    npm run verify

# Run mutation testing against src/core/
# Slow — runs ~8 minutes, tests thousands of mutants
mutate:
    npx stryker run

# Index all new turns from pi session files
# Skips turns already indexed (by MD5 content hash)
index:
    OPENROUTER_API_KEY="${OPENROUTER_API_KEY:-$(pass show ai/openrouter 2>/dev/null || true)}" \
        SEMBLR_ROUNDS_DIR="{{SEMBLR_ROUNDS_DIR}}" \
        npx tsx scripts/digest-all.ts

# Digest a specific session file
# Usage: just digest-session <path-to-jsonl>
digest-session path:
    SEMBLR_ROUNDS_DIR="{{SEMBLR_ROUNDS_DIR}}" \
        npx tsx scripts/digest-session.ts {{path}}

# Rebuild the tool-call fulltext index (index-tools.<hostId>.fulltext.csv, per
# host) from existing round files, without re-embedding. Safe to re-run.
index-tools:
    SEMBLR_ROUNDS_DIR="{{SEMBLR_ROUNDS_DIR}}" \
        npx tsx scripts/digest-all.ts --tools-only

# Rebuild the BM25 keyword index (index.bm25.<hostId>.json, per host) from
# existing round files, without re-embedding. Safe to re-run.
rebuild-bm25:
    SEMBLR_ROUNDS_DIR="{{SEMBLR_ROUNDS_DIR}}" \
        npx tsx scripts/rebuild-bm25.ts

# Import Claude Code history from ~/.claude/projects into the same Semblr index
# Usage: just import-claude
#        just import-claude --dry-run
#        just import-claude --include-sidechains --limit 100
import-claude *args:
    OPENROUTER_API_KEY="${OPENROUTER_API_KEY:-$(pass show ai/openrouter 2>/dev/null || true)}" \
        SEMBLR_ROUNDS_DIR="{{SEMBLR_ROUNDS_DIR}}" \
        npx tsx scripts/import-claude-code.ts {{args}}

# Install the extension as a local pi package (loads on every startup)
install:
    pi install ./src/semblr.ts

# Remove the extension from pi settings
uninstall:
    pi remove ./src/semblr.ts

# Fix round files with mis-assigned tool results from parallel pi invocations.
# Re-parses session JSONL files and migrates broken round files.
# Usage: just fix-round-ids
#        just fix-round-ids --dry-run
fix-round-ids *args:
    SEMBLR_ROUNDS_DIR="{{SEMBLR_ROUNDS_DIR}}" \
        npx tsx scripts/fix-round-tool-ids.ts {{args}}

# Run all pending round migrations (idempotent — safe to re-run)
# Round migrations first, then index migration (model column), then the
# #106 prompt re-embed sweep (detect changed embedding inputs via the
# :prompt-row hash stamp and re-embed stale ones).
migrate *args:
    SEMBLR_ROUNDS_DIR="{{SEMBLR_ROUNDS_DIR}}" \
        npx tsx scripts/migrate-rounds.ts
    SEMBLR_ROUNDS_DIR="{{SEMBLR_ROUNDS_DIR}}" \
        npx tsx scripts/migrate-content-hash.ts {{args}}
    SEMBLR_ROUNDS_DIR="{{SEMBLR_ROUNDS_DIR}}" \
        npx tsx scripts/migrate-model-column.ts {{args}}
    OPENROUTER_API_KEY="${OPENROUTER_API_KEY:-$(pass show ai/openrouter 2>/dev/null || true)}" \
        SEMBLR_ROUNDS_DIR="{{SEMBLR_ROUNDS_DIR}}" \
        npx tsx scripts/migrate-prompt-embeddings.ts {{args}}

# Erase embeddings for short prompts from index.csv and round JSON files
# (Idempotent — safe to re-run)
erase-short-embeddings *args:
    SEMBLR_ROUNDS_DIR="{{SEMBLR_ROUNDS_DIR}}" \
        npx tsx scripts/erase-short-embeddings.ts {{args}}

# Query the index with a natural language query (via pi + semblr extension)
# Usage: just query "<your question>"
query query *args:
    echo "search interactions for '{{query}}'" | pi --print --no-builtin-tools -e ./src/semblr.ts

# Create a frozen local corpus snapshot for retrieval evaluation
# Usage: just snapshot
#        just snapshot --out /tmp/semblr-snapshot
snapshot *args:
    npx tsx scripts/snapshot.ts {{args}}

# Evaluate retrieval against a snapshot corpus using weak labels
# Usage: just eval /path/to/unpacked-snapshot
#        just eval /path/to/unpacked-snapshot /tmp/eval.json
eval corpus out="docs/eval/baseline-weak.local.json":
    npx tsx scripts/eval-retrieval.ts --corpus {{corpus}} --sessions {{corpus}}/sessions --out {{out}}

# Evaluate retrieval against local golden labels across all declared modes (frozen tier default)
# Usage: just eval-golden /path/to/unpacked-snapshot
#        just eval-golden /path/to/unpacked-snapshot /path/to/golden-labels.json
# The second positional is the golden-labels path; the report goes to the
# --out default (docs/eval/golden-eval.local.json) unless overridden via
# just eval-golden <corpus> <golden> <out>.
eval-golden corpus golden="docs/eval/golden-labels.local.json" out="docs/eval/golden-eval.local.json":
    npx tsx scripts/eval-retrieval.ts --corpus {{corpus}} --sessions {{corpus}}/sessions --golden {{golden}} --out {{out}}

# Evaluate only similarity-mode golden labels (frozen tier default)
# Usage: just eval-golden-similarity /path/to/unpacked-snapshot
eval-golden-similarity corpus golden="docs/eval/golden-labels.local.json" out="docs/eval/golden-eval-similarity.local.json":
    npx tsx scripts/eval-retrieval.ts --corpus {{corpus}} --sessions {{corpus}}/sessions --golden {{golden}} --mode similarity --out {{out}}

# Evaluate only tool-mode golden labels (frozen tier default)
# Usage: just eval-golden-tool /path/to/unpacked-snapshot
eval-golden-tool corpus golden="docs/eval/golden-labels.local.json" out="docs/eval/golden-eval-tool.local.json":
    npx tsx scripts/eval-retrieval.ts --corpus {{corpus}} --sessions {{corpus}}/sessions --golden {{golden}} --mode tool --out {{out}}

# Build a local weak baseline from a snapshot without overwriting the committed maintainer baseline
# Usage: just build-baseline-weak /path/to/unpacked-snapshot
#        just build-baseline-weak /path/to/unpacked-snapshot /tmp/baseline.json
build-baseline-weak corpus out="docs/eval/baseline-weak.local.json":
    npx tsx scripts/eval-retrieval.ts --corpus {{corpus}} --sessions {{corpus}}/sessions --out {{out}}

# Build a local golden-label candidate pool plus editable worksheet from a snapshot (frozen tier default)
# Usage: just build-golden-pool /path/to/unpacked-snapshot
#        just build-golden-pool /path/to/unpacked-snapshot /tmp/golden-pool.local.json
build-golden-pool corpus out="docs/eval/golden-pool.local.json" worksheet="docs/eval/golden-worksheet.local.md":
    npx tsx scripts/build-golden-pool.ts --corpus {{corpus}} --sessions {{corpus}}/sessions --out {{out}} --worksheet {{worksheet}} --count 300

# Ingest maintainer worksheet selections into the local golden labels artifact (frozen tier default)
# Usage: just ingest-golden-labels
#        just ingest-golden-labels /path/to/golden-pool.json
# The first positional is the pool path; the worksheet and output paths keep
# their defaults unless passed as further positionals.
ingest-golden-labels pool="docs/eval/golden-pool.local.json" worksheet="docs/eval/golden-worksheet.local.md" out="docs/eval/golden-labels.local.json":
    npx tsx scripts/ingest-golden-labels.ts --pool {{pool}} --worksheet {{worksheet}} --out {{out}}

# Pre-fill the golden worksheet by judging pool candidates against the round
# data with an LLM (issue #173); the judge report records each verdict's reason
# Usage: just label-golden-pool /path/to/unpacked-snapshot
label-golden-pool corpus pool="docs/eval/golden-pool.local.json" out="docs/eval/golden-worksheet.local.md" report="docs/eval/golden-judge-report.local.json":
    npx tsx scripts/label-golden-pool.ts --corpus {{corpus}} --pool {{pool}} --out {{out}} --report {{report}}

# ─── Expanded local tier (issue #165) ─────────────────────────────────────────
# Separate local paths for the expanded worksheet workflow: a sampled-corpus
# eval (from scripts/sample-eval-corpus.ts), pool, worksheet, labels and
# baseline under docs/eval/*.expanded.local.*. The frozen-tier defaults above
# are untouched; these artifacts are git-ignored and never committed.

# Build an expanded baseline report from a sampled corpus without touching the
# committed weak baseline
# Usage: just build-baseline-expanded /path/to/sampled-corpus
build-baseline-expanded corpus out="docs/eval/baseline-expanded.local.json":
    npx tsx scripts/eval-retrieval.ts --corpus {{corpus}} --sessions {{corpus}}/sessions --out {{out}}

# Build the expanded local pool plus editable worksheet from a sampled corpus
# Usage: just build-pool-expanded /path/to/sampled-corpus
build-pool-expanded corpus out="docs/eval/golden-pool.expanded.local.json" worksheet="docs/eval/golden-worksheet.expanded.local.md" baseline="docs/eval/baseline-expanded.local.json":
    npx tsx scripts/build-golden-pool.ts --corpus {{corpus}} --sessions {{corpus}}/sessions --out {{out}} --worksheet {{worksheet}} --baseline {{baseline}}

# Ingest maintainer worksheet selections into the expanded local labels artifact
# Usage: just ingest-labels-expanded
#        just ingest-labels-expanded /path/to/sampled-corpus   # also record --corpus hash
ingest-labels-expanded corpus="" pool="docs/eval/golden-pool.expanded.local.json" worksheet="docs/eval/golden-worksheet.expanded.local.md" out="docs/eval/golden-labels.expanded.local.json":
    #!/usr/bin/env bash
    set -eu
    args=(--pool "{{pool}}" --worksheet "{{worksheet}}" --out "{{out}}")
    if [ -n "{{corpus}}" ]; then args+=(--corpus "{{corpus}}"); fi
    npx tsx scripts/ingest-golden-labels.ts "${args[@]}"

# Pre-fill the expanded worksheet by judging pool candidates against the round
# data with an LLM (issue #173)
# Usage: just label-pool-expanded /path/to/sampled-corpus
label-pool-expanded corpus pool="docs/eval/golden-pool.expanded.local.json" out="docs/eval/golden-worksheet.expanded.local.md" report="docs/eval/golden-judge-report.expanded.local.json":
    npx tsx scripts/label-golden-pool.ts --corpus {{corpus}} --pool {{pool}} --out {{out}} --report {{report}}

# Evaluate the expanded labels across all declared modes
# Usage: just eval-expanded /path/to/sampled-corpus
eval-expanded corpus golden="docs/eval/golden-labels.expanded.local.json" out="docs/eval/golden-eval.expanded.local.json":
    npx tsx scripts/eval-retrieval.ts --corpus {{corpus}} --sessions {{corpus}}/sessions --golden {{golden}} --out {{out}}

# Evaluate only similarity-mode expanded golden labels
# Usage: just eval-expanded-similarity /path/to/sampled-corpus
eval-expanded-similarity corpus golden="docs/eval/golden-labels.expanded.local.json" out="docs/eval/golden-eval-similarity.expanded.local.json":
    npx tsx scripts/eval-retrieval.ts --corpus {{corpus}} --sessions {{corpus}}/sessions --golden {{golden}} --mode similarity --out {{out}}

# Evaluate only tool-mode expanded golden labels
# Usage: just eval-expanded-tool /path/to/sampled-corpus
eval-expanded-tool corpus golden="docs/eval/golden-labels.expanded.local.json" out="docs/eval/golden-eval-tool.expanded.local.json":
    npx tsx scripts/eval-retrieval.ts --corpus {{corpus}} --sessions {{corpus}}/sessions --golden {{golden}} --mode tool --out {{out}}
