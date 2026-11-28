# Private Data Subscriptions

Open **Account → Manage tools and grants → Private Data Subscriptions**. A contributor creates an offer for a buyer who already holds a standard download license for the root dataset. The buyer reviews the offer and accepts it with their signed-in wallet. The offer specifies an expiry, allowed age of every row, minimum record count, and required JSON field types. The subscription extends the root license restrictions to passing revisions and collects no additional payment.

To release an update, save a private direct revision of the original licensed root. Submit its dataset ID under the accepted subscription. Data Loom checks the committed contents inside confidential compute. Freshness uses the timestamp supplied in every row, measured at the time of evaluation. It does not independently verify when a record was collected. Checks cover structure, minimum row count, and the specified field types.

An evaluated revision is reserved for subscription delivery. A passing revision is downloadable by its designated buyer until expiry, stop, or a dataset pause. A failed revision stays unavailable to that buyer and its report is visible to the contributor. Correct the data and submit a new version to retry. Stopping a subscription cannot recall copies already downloaded.

Each report binds the subscription, version commitment, criteria, license digest, status, and check time. To verify it, hash the UTF-8 bytes of `JSON.stringify(report)` in the returned field order using SHA-256 and compare with `attestation.reportData`. Verify the Phala quote against the approved Data Loom workload. The quote's report data must contain that digest followed by zero padding. Reports contain pass or fail flags rather than rows or observed counts.
