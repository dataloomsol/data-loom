# Quantum-Safe Confidential Inference

The browser checks a fresh Intel TDX quote against independently verified workload measurements before sending a prompt. X-Wing (ML-KEM-768 and X25519) establishes a shared secret. Separate AES-256-GCM keys protect the prompt and response between the browser and the attested Data Loom host. The host uses the existing Phala inference gateway, verifies its receipt, and returns the answer and receipt inside the encrypted response.

The Phala inference runtime processes the prompt. The hybrid encryption described here covers the browser-to-Data-Loom exchange. The Phala gateway hop and Intel attestation use their existing trust policies.

## Enable for approved wallets

On an independently approved confidential deployment with a verified Phala startup receipt, set `ENABLE_QUANTUM_INFERENCE=true` and `QUANTUM_INFERENCE_WALLETS` to a comma-separated list of approved Solana addresses. Publish the independently verified measurements for that deployment and verify a synthetic prompt before using sensitive data. Each deployment instance handles one sealed inference request at a time. Requests use the configured Phala account and can incur provider usage costs. The feature prepares no wallet payments.

## Production pilot

The pilot runs on a separate Phala VM and keeps its own wallet sessions. Use the approved wallet and load the independently verified pilot measurements before submitting a prompt. The marketplace operates on its existing host.

- [Open the pilot](https://43580ddb334d94b625de73cb458eee69f42c3ee5-9200.dstack-pha1-prod5.phala.network/)
- [Pilot TDX measurements](https://github.com/dataloomsol/data-loom/blob/main/docs/quantum-inference-pilot-measurements.json)
