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
