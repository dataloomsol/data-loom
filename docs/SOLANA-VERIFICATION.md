# Solana program verification

## Two-Key Clean Room

The recorded mainnet deployment uses these public values:

| Field | Value |
| --- | --- |
| Program | `AuW3ngRav7hCPKSg3hj44CdHSv3Jc7jwrh36Y3y6QaLr` |
| ProgramData | `ACKxha56ToPs5Z7judDCGYKFURG4TqSiasVkQZXAdmtK` |
| Upgrade authority | `2D62VWkneJduLzDkKcPUXmJtDxSbn4Ts7bxAkwq5oKSx` |
| Recorded deployment slot | `475422117` |
| Built ELF | 4,112 bytes |
| Built ELF SHA-256 | `f378a6234a7db838092eb45d54cab53e9fe25f0adb00c1a205b2333f3a45c97a` |

The deployed program is upgradeable. Check the current authority and bytecode before relying on this record. The public [Clean Room status](https://dataloom.live/api/clean-room/status) lists the active verifier. The verifier checks the offchain report and its hardware attestation before signing the result commitment. The on-chain program checks signatures and state transitions.

### Reproduce and compare

Use a separate checkout of source revision `34a74fe`, Node 24, elan, and the [pinned Lean toolchain](../programs/two-key-clean-room/lean-toolchain). These commands read mainnet state and send no transactions.

```sh
npm ci
npm ci --prefix programs/two-key-clean-room
npm run build --prefix programs/two-key-clean-room
npm test --prefix programs/two-key-clean-room
program=AuW3ngRav7hCPKSg3hj44CdHSv3Jc7jwrh36Y3y6QaLr
solana --url mainnet-beta program show "$program"
solana --url mainnet-beta program dump "$program" mainnet-dump.so
python3 - <<'PY'
from hashlib import sha256
from pathlib import Path

built = Path("programs/two-key-clean-room/build/two_key_clean_room_candidate.so").read_bytes()
dump = Path("mainnet-dump.so").read_bytes()
assert len(built) == 4112
assert sha256(built).hexdigest() == "f378a6234a7db838092eb45d54cab53e9fe25f0adb00c1a205b2333f3a45c97a"
assert dump.startswith(built) and all(byte == 0 for byte in dump[len(built):])
print("Mainnet ELF matches the candidate and the remaining allocation is zero padding")
PY
```

The Lean checks cover access bounds and selected transition properties. The emitted opcode checks and LiteSVM tests cover parts of the compiled behavior. [Implementation and proof limits](../programs/two-key-clean-room/README.md)

## Independent review scope

An independent audit is pending. Review priorities are the upgrade authority and verifier custody, quote-to-result binding, account parsing and authorization, commitment opening and replay, and the escrow vault’s settlement and refund behavior. The escrow program’s local tests use synthetic balances. [Escrow implementation and test instructions](../programs/private-data-escrow/README.md)
