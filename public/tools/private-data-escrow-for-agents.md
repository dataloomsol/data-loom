# Private Data Escrow for AI Agents

This wallet-authenticated API lets a buyer delegate one aggregate comparison on a licensed JSON dataset version. It requires an approved confidential host and the `ENABLE_AGENT_DATA_ESCROW` feature flag.

Use the Data Loom wallet session for each call. All paths below are under `/api/agent-data-escrow`.

1. The buyer sends `POST /` with `dataset` (version UUID), `agent` (Solana wallet), `left` and `right` (distinct numeric field names), `minutes` (1–60), and `consent: true`.
2. The dataset owner reviews the exact agreement and digest in `GET /`, then sends `POST /<id>/approve` with `digest` and `consent: true`.
3. The designated agent sends `POST /<id>/run` with an empty JSON object. The dataset must be an array of 10–10,000 objects with finite numeric values in both approved fields. The result includes the counts of rows where the left value is lower, the right value is lower, or the values are equal.
4. The buyer or owner can send `POST /<id>/cancel` before consumption. A successful run consumes the grant before returning the comparison. If the response is lost after consumption, another job requires a new approval.

The operation releases aggregate counts. It does not return dataset rows, issue a download grant, move funds, or call a model. Approve only scope and counts you are comfortable releasing to the named agent. Use fresh approval for each job.
