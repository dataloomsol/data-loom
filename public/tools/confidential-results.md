# Confidential Results API

Request an inventory report from two to five suppliers on a daily or weekly schedule. The buyer receives permission to read the report when every supplier approves an eligible private draft and the report fields. No separate checkout or supplier payout is included.

Each inventory draft must contain 20–10,000 JSON rows. Each row needs a unique string `sku`, a nonnegative integer `onHand`, and a nonnegative integer `weeklyDemand`. Suppliers can replace an approved snapshot by approving another private draft. The schedule keeps its original cadence.

The inventory recipe calculates two optional result fields across the combined inventory:

- `stockoutRisk` measures the share of rows where inventory is below the supplier's weekly demand estimate.
- `inventoryHealth` measures the share of rows where inventory is already zero.

Each approved field returns a band of `low` (below 10%), `moderate` (10% to below 30%), or `high` (30% and above). Every supplier must approve a field for it to appear. The recipe emits neither exact counts nor per-supplier results. Repeated reports can reveal changes in bands over time.

Use a Data Loom wallet session for these routes:

| Method | Route | Action |
| --- | --- | --- |
| GET | /api/confidential-results/status | Check availability |
| GET | /api/confidential-results | List plans for the signed-in wallet |
| POST | /api/confidential-results | Create a plan with title, suppliers, cadence, expiry in Unix milliseconds, and consent |
| PUT | /api/confidential-results/:id/grant | Approve a snapshot via `version`, `fields`, and `consent: true` |
| DELETE | /api/confidential-results/:id/grant | Revoke the signed-in supplier's approval |
| GET | /api/confidential-results/:id/latest | Read the buyer's latest available report and quote |
| DELETE | /api/confidential-results/:id | End the subscription as the buyer |

The receipt binds the result, recipe, schedule slot, and source commitments to the protected host's quote. Verify the quote and pinned workload measurements independently, then match its report data to the SHA-256 of the serialized report. Revocation, snapshot changes, and expiry block further API access to the affected result. Buyers may retain results they already retrieved.

Set `ENABLE_CONFIDENTIAL_RESULTS=true` to enable the worker and private routes on an approved protected host with attestation. The worker retries unavailable runs and skips missed schedule slots after a successful catch-up.
