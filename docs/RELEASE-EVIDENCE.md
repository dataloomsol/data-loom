# Release evidence

| Component | Release scope | Source and evidence |
| --- | --- | --- |
| Data Loom marketplace | Production | [Live service status](https://dataloom.live/api/status) and [deployment verification guide](CONFIDENTIAL-DEPLOYMENT.md) |
| Two-Key Clean Room | Solana mainnet and Data Loom production | [Mainnet integration commit](https://github.com/dataloomsol/data-loom/commit/49ae6f2), [live feature status](https://dataloom.live/api/clean-room/status), and [bytecode verification](SOLANA-VERIFICATION.md) |
| Post-Quantum Sealed Uploads | Data Loom production | [Measurement publication commit](https://github.com/dataloomsol/data-loom/commit/b9fbf93), [live feature status](https://dataloom.live/api/sealed-uploads/status), and [TDX measurements](sealed-uploads-production-measurements.json) |
| Quantum-Safe Confidential Inference | Separate production pilot with approved-wallet access | [Feature commit](https://github.com/dataloomsol/data-loom/commit/90e5c67), [pilot status](https://43580ddb334d94b625de73cb458eee69f42c3ee5-9200.dstack-pha1-prod5.phala.network/api/status), and [pilot TDX measurements](quantum-inference-pilot-measurements.json) |
| Private Data Commissions | Data Loom production | [Feature commit](https://github.com/dataloomsol/data-loom/commit/27fd6e7), [live feature status](https://dataloom.live/api/data-commissions/status), and [verified TDX measurements](sealed-uploads-production-measurements.json). A synthetic sealed delivery passed coverage, and the prepayment download stayed locked. |
| Private Data Royalties | Data Loom production | [Feature commit](https://github.com/dataloomsol/data-loom/commit/b6b66ed), [production status](https://dataloom.live/api/status), and [verified TDX measurements](sealed-uploads-production-measurements.json). A private draft could not publish before source approval. |
| Model Improvement Bonuses | Data Loom production | [Feature commit](https://github.com/dataloomsol/data-loom/commit/34baee7), [live feature status](https://dataloom.live/api/improvement-bonuses/status), and [production measurements](sealed-uploads-production-measurements.json). A synthetic comparison qualified after contributor consent. |
| Private Data Swaps | Data Loom production | [Feature commit](https://github.com/dataloomsol/data-loom/commit/937082f), [live feature status](https://dataloom.live/api/data-swaps/status), and [production measurements](sealed-uploads-production-measurements.json). A synthetic swap released only new rows after both approvals, and its quote passed verification. |
| Private Data Escrow | Local and LiteSVM verification | [Program source and test instructions](../programs/private-data-escrow/README.md) |

[Public CI runs](https://github.com/dataloomsol/data-loom/actions/workflows/verify.yml) cover source builds and synthetic tests. [Release history](../RELEASE-HISTORY.md) describes the dates and provenance of early releases.

## Signing releases

Use GitHub-verified signatures for new maintainer commits. For release tags, configure a trusted signing key, create a signed annotated tag with `git tag -s TAG COMMIT`, and verify it with `git tag -v TAG` before pushing. Publish the tag and link to the corresponding CI run and deployment evidence.
