# Agent Data Missions

Choose a private baseline, shared ID field, category field and value, minimum number of new IDs, and a maximum USDC price. Sellers opt in each published version and specify the two fields to use. The approved confidential host evaluates up to five matching listings in price order. The shortlist contains qualifying versions and their prices, with a hardware-attested report. It excludes exact counts and dataset rows. Each version can be checked once per buyer per UTC day.

Users can run a mission from Account or give their agent its scoped key. It expires after 24 hours and can be revoked. The agent can run the fixed mission and read its recommendation, with no purchasing permission.

```http
POST /api/agent/v1/data-missions/MISSION_ID/run
Authorization: Bearer MISSION_KEY
Content-Type: application/json

{}
```

A buyer can review one standard marketplace checkout per mission. Data Loom checks the listing price, version, permissions and mission again when preparing the order. The buyer signs with their Solana wallet. The USDC limit applies to the listing price. Network fees and account rent are separate. A prepared checkout locks that mission to the order, with transaction recovery handled by the existing marketplace flow.

The first version uses exact category matching and compares distinct normalized IDs, with no free-form agent instructions or automatic payments. A match indicates coverage by those IDs.

## Private Data Gap Orders

A seller can specifically authorize exact shortfall disclosure for a published version. A mission that finds some qualifying records but falls short of its target can then show how many more records the buyer needs. The buyer can send one gap order to a contributor from the mission. The listing price plus the collection price must fit the mission budget. The listing is licensed separately.

The contributor submits the exact quantity through the sealed Private Data Commissions flow. The confidential host checks the pinned baseline and source versions, rejects IDs already in either dataset, and checks category coverage. A failed comparison closes the delivery with a generic rejection. The contributor receives the requested quota and delivery status. The buyer can approve payment after a passing result, and the delivery unlocks after finalized Solana payment.
