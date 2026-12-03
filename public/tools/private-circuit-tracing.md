# Private Circuit Tracing

Data Loom accepts an explicitly authorized prompt from a signed-in user over the same post-quantum hybrid encryption used for Sealed Uploads. The browser verifies a purpose-bound Intel TDX quote using independently approved workload measurements before it sends the prompt. It also verifies the hardware quote over the released summary.

The first worker uses the published circuit-tracer method with Gemma 2 2B IT and the Gemma Scope per-layer transcoders. It traces up to three greedy continuation tokens for prompts up to 96 tokens including chat formatting. The summary contains up to five transcoder feature IDs, layers and coarse relative influence bands. Bands compare features within one run. They are derived from the strongest influence per feature per next-token graph, normalized within each graph and summed across traced steps.

The summary contains no prompt, completion, token positions, raw activations or graph edges. The worker keeps them in memory and does not export graphs. Data Loom serves the summary to the requesting session, and the user can download a copy. The attribution is an approximation for the traced continuation and its bounded graph.

## Set up an independent staging workload

1. Use a CPU-capable confidential VM with resources isolated from the live marketplace. Install the worker dependencies in a reviewed environment from `workers/circuit-tracing/requirements.txt`. During preparation, preload the read-only Hugging Face cache with the exact model and transcoder revisions listed in `worker.py`. Gemma access is subject to its model terms. Use a deployment-pinned dependency and container image digest.
2. Run `worker.py` as an unprivileged process in that VM, with no network routes, no external inference provider, core dumps disabled, and no persistent writable storage except the Unix-socket directory. The worker runs offline in CPU mode. Mount the socket directory inside the Data Loom server in the same attested VM, with permissions limited to the worker and app.
3. Set `CIRCUIT_TRACING_SOCKET` in both processes to their respective absolute paths to the shared socket. Set `ENABLE_PRIVATE_CIRCUIT_TRACING=true` only for a measured, independently approved workload with the worker installed. The worker creates the socket after a synthetic trace passes. Use new independently verified measurement JSON for that workload.
4. Check `GET /api/private-circuit-tracing/status`, then verify a synthetic sealed prompt in the Account panel before accepting sensitive data. A status of `enabled: false` indicates that the gated workload or worker is unavailable.

The deployment must keep the worker and all model inputs inside the attested boundary. Run the worker with OS-enforced network and resource isolation, and use independently distributed measurements for its complete workload.

## Isolated release

The dedicated trace deployment uses `circuit-tracing.html` and `circuit-tracing-server.mjs`. Build the frontend with `npx vite build --config deploy/vite.circuit.config.mjs`. The isolated Compose references a digest-pinned release containing that build, the Node dependency lockfile, server source, the offline worker, the worker preparation script and the pinned upstream circuit-tracer source.

The preparation container caches the approved model and transcoders. Runtime tracing runs as a non-root user with networking disabled and a read-only model mount. It shares only a Unix socket with the trace API. The trace API has its own wallet sessions and database and has no marketplace or payment credentials.
