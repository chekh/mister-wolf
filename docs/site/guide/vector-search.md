# Vector Search (experimental, 3.15.0)

Optional semantic search over the intelligence layer of memory — wiki pages,
decisions, rules, lessons and region reviews. **Off by default**: a stock wolf
install has no vector code paths, no native dependencies and no model files;
everything works exactly as before until you opt in.

## What it adds

Two retrieval modes on top of the existing five:

- `--mode vector` — embeds the question and returns the nearest fragments
  from the vector base (freshness-checked like adaptive);
- `--mode hybrid` — merges adaptive and vector rankings (reciprocal rank
  fusion), then applies the usual freshness and budget pipeline.

Use case: questions phrased in words that do not appear in the knowledge
itself (morphology, paraphrases, cross-language phrasing). The wave-3.15.0
measurements on real projects: the intelligence layer is cheap to index
(hundreds of fragments, seconds to minutes, megabytes), and vector is the
only mode that reaches decision records behind Russian morphology that no
lexical mode can hit. Cross-language question-to-English-document recall is
partial (1 of 5 reference cases) — see Limits.

## Setup

```bash
# 1. optional runtime (not installed with wolf; pinned for darwin/x64 compat)
npm install -g onnxruntime-node@1.19.2

# 2. enable in .wolf/config.yaml
# embeddings:
#   enabled: true

# 3. first build downloads the model (~118 MB) into the user config dir
wolf embeddings build
```

Model: `Xenova/multilingual-e5-small` ONNX INT8 (384 dims). Retrieval prefixes
`query: ` / `passage: ` are applied automatically, including Russian text.

## Commands

| command                            | action                                             |
| ---------------------------------- | -------------------------------------------------- |
| `wolf embeddings status`           | availability, model, fragment count, worker state  |
| `wolf embeddings build`            | incremental indexing of the intelligence layer     |
| `wolf embeddings pause` / `resume` | cooperative stop at a batch edge / continue        |
| `wolf embeddings rebuild`          | purge the vector base and build from scratch       |
| `wolf embeddings purge`            | delete the vector cache (knowledge is not touched) |

The vector base lives next to the knowledge cache
(`cache/vectors-v1-<project>.sqlite`) and is fully rebuildable: deleting it
never loses knowledge. `wolf doctor` reports embeddings availability.

## Resource contract

One indexing worker per machine (lock file, heartbeat 5 s, stolen after
30 s of silence); ONNX runs single-threaded; batches of 8 with a 100 ms
pause; incremental by content hash — only changed fragments re-embed;
background indexing is off (build runs when you call it). A build stops at
`resources.max_storage_mb` (default 256) with a hint.

## What gets indexed

By default (`indexing.mode: smart`): wiki pages, live decisions, rules,
lessons, region reviews. Journals, metrics and history are never indexed.
`indexing.mode: all` adds documentation sections (for comparison only —
the 3.15.0 measurements show ~×20 indexing cost for +1–3 hits on
document-targeted questions).

## Configuration

```yaml
embeddings:
  enabled: false
  provider: onnx-e5-small
  model: multilingual-e5-small
  quantization: int8
  resources:
    threads: 1
    batch_size: 8
    batch_pause_ms: 100
    worker_idle_timeout_sec: 60
    max_storage_mb: 256
  indexing:
    mode: smart # smart | all
    incremental: true
  storage:
    engine: blob # vec0 is reserved for a later release
    precision: float32
  retrieval:
    mode: disabled # disabled | vector | hybrid
    fallback: adaptive
```

Unlisted or broken keys fall back to defaults; `retrieval.mode` gates
whether `vector`/`hybrid` queries are allowed or fall back to adaptive with
a `mode_fallback` marker.

## Limits (prototype)

- Each CLI invocation loads the model (~1.2–2 s cold start); in-process
  hosts (MCP) pay it once per session.
- Without the optional runtime or model, `vector`/`hybrid` fall back to
  adaptive — no errors, no behavior change.
- Cross-language recall (Russian question → English document) is partial
  with the compact model; a stronger model is a reserved config change,
  not a 3.15.0 path.
- `storage.engine: vec0` is accepted in config and explicitly rejected at
  runtime ("outside 3.15.0").
