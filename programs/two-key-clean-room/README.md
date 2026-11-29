# Two-Key Clean Room

This local integration uses Toly Yakovenko’s Lean SVM compiler to anchor a Data Loom Confidential Clean Room agreement and report in Solana state. It loads the resulting sBPF binary into LiteSVM, uses ephemeral wallets, and sends no transactions to a public cluster.

## Run locally

Install Node.js 24 and elan. From the Data Loom repository root, install the app dependencies with `npm ci`. Then run:

```sh
cd programs/two-key-clean-room
npm ci
npm run build
npm test
```

Lake fetches the pinned Lean SVM revision. The build emits `build/two_key_clean_room_candidate.so` for sBPF v0, which this LiteSVM release can load. The test uses Solana v1 transaction messages, creates real program-owned accounts in LiteSVM, and uses Data Loom's existing aggregate analyzer with synthetic inputs.

## Approval and result flow

1. Share the exact serialized Data Loom agreement and a fresh 32-byte random opening privately with both parties. Each party can recompute the agreement commitment. The first wallet signs a proposal with the new room address, the second wallet, the designated verifier, the agreement commitment, and the expiry slot.
2. The second wallet checks those fields and signs an approval carrying the same agreement commitment. A check for expiry uses the Solana Clock slot, with the expiry slot itself excluded. Either owner can cancel before completion while the agreement is active.
3. A verifier authenticates the report offchain. The designated verifier signs a transaction with the agreement commitment and a salted result commitment. The program accepts one result per room account. To open the commitment, a recipient needs the original report and result opening.

Use a fresh secret opening for each commitment, and preserve the original JSON property order when recomputing a commitment. Room addresses are included in both commitment hashes. This separates approvals and results across rooms. The program exposes both owners’ public wallet addresses, the verifier address, the expiry slot, state, and commitments. Dataset IDs, rows, match fields, result values, and openings stay offchain.

Lean checks the transition properties for authorized approval, authorized finalization, expiry, and terminal states. LiteSVM exercises the compiled program’s signer and account checks. The verifier signature is the on-chain trust boundary. The contract itself does not validate the hardware quote, recompute the aggregate, or enforce Data Loom's per-dataset release budget across room accounts. The live Clean Room retains that budget in its existing backend. The local harness uses a synthetic report, and the website does not yet issue or require on-chain approvals.

[Lean SVM upstream](https://github.com/aeyakovenko/lean-svm/tree/1a7b89d57008e2e5cd60a1400cb9ba8dbf0cfc08)


## Candidate safety verification

The candidate build checks bounded offsets and widths for the room data, instruction data, and clock buffer in Lean. It also proves that base-plus-offset arithmetic does not wrap given a mapped region with sufficient address-space headroom. These proofs are erased. The runtime still checks account length, account ownership, writability, both required signer conditions, instruction length, expiry, and commitment binding. It rejects duplicate account slots before reading full account headers.

Lean proves that an accepted non-proposal transition already implies the input state is in range. The candidate removes that separate state-range check, leaving the transition check that rejects invalid states. Invalid states can therefore return a different program error code.

The build decodes the emitted ELF, checks the opcode subset and branch targets, and runs Lean on the decoded opcode list. LiteSVM executes the candidate, including malformed payload rejection. The opcode proof does not establish pointer provenance or end-to-end source-to-binary refinement. The remaining verification boundary includes the runtime ABI and parsing helpers, emitted memory addresses, calls, and syscalls.

This candidate is separate from the finalized mainnet artifact. The build writes the candidate to its own path.
