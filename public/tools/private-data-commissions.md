# Private Data Commissions

An authenticated buyer invites a specific contributor, sets a USDC price, and specifies the ID field, category field, and minimum count for each category. Both agree to the internal-evaluation license. The contributor collects the data and submits a JSON array using a separately verified TDX measurement file.

The browser seals delivery to the approved Phala host. Within that host, Data Loom rejects malformed IDs or categories, duplicate normalized IDs, and unmet quotas. These checks assess structure and coverage. They do not establish when a record was collected, factual accuracy, or ownership. Quotes, results, and downloads are restricted to the assigned wallets. The buyer sees a coverage report before checkout.

This is pay-on-acceptance. The buyer reviews the mainnet USDC transaction and signs it. Only a finalized exact-match payment unlocks the encrypted delivery. An interrupted payment can be recovered with its transaction signature. The same quote can be resumed while it is valid. Expired checkouts cannot be replaced in this release, so a second charge cannot be prepared for the same delivery. There is no upfront escrow.

Set `ENABLE_DATA_COMMISSIONS=true` on a verified confidential host. Checkout also requires the existing mainnet payments configuration.
