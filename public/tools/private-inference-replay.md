# Private Inference Replay

Open **Account → Manage tools and grants → Private Inference Replay**. Seal the original request and save its replay ID. Approve a run to send the exact same prompt and structured output instructions to the configured baseline and candidate models. The comparison shows change indicators and check transitions for owner-approved fields, with a verified Phala receipt for each run.

The upload uses a browser-verified host quote. Supply independently verified measurements for the current host. The request is encrypted at rest while queued for replay. Successful completion deletes the stored request. Use **Remove replay** to delete a saved or failed request, or to remove a completed summary. Raw model answers are processed in memory and omitted from the stored summary. Protect the wallet and use report field names that are safe to display.

This flow accepts newly sealed requests. It does not import historical prompts or messages. Replays compare model behavior under the configured structured output instructions. Reproducibility depends on the model identifiers and provider routing. Use approved versioned model IDs to compare model revisions. Runs are limited to one attempt per wallet per UTC day.

## Configuration

Set `ENABLE_INFERENCE_REPLAY=true` and configure distinct `INFERENCE_REPLAY_BASELINE_MODEL` and `INFERENCE_REPLAY_CANDIDATE_MODEL` values approved for the Phala route. The feature needs an approved attested host and verified confidential inference. The status endpoint is `/api/inference-replay/status`. Production deployment and live model qualification are separate from local development.
