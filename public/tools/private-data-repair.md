# Private Data Repair

Open **Account → Manage tools and grants → Private Data Repair**. A buyer with an active licensed dataset version can seal evaluation cases and review a draft brief. Only an explicitly released brief reaches the dataset contributor’s inbox.

The first workflow covers invoice extraction. Provide a JSON array of 5–100 evaluations with unique case IDs, expected values, and observed values. An omitted observed field means the model missed it. Totals are integer cents, currencies are three uppercase letters, and dates use ISO YYYY-MM-DD.

```json
[
  {
    "id": "example-001",
    "expected": {"totalCents": 2250, "currency": "USD", "invoiceDate": "2026-12-11"},
    "observed": {"totalCents": 2250, "invoiceDate": "2026-12-11"}
  }
]
```

This single-case example illustrates the format. A report requires at least five submitted cases for each released pattern. Counts appear in bands of 5–9, 10–19, or 20+. The protected runtime compares supplied field values directly and produces fixed requests for new labeled examples. It does not infer root causes or verify that the buyer’s case labels are correct. Raw inputs and model outputs are processed in memory and excluded from stored briefs. Identical evidence with different IDs cannot be independently verified as distinct underlying invoices.

Set `ENABLE_DATA_REPAIR=true` on an approved Phala host with an active attestation verifier. The browser needs independently verified host measurements to seal the upload. See `/api/data-repair/status` for availability.
