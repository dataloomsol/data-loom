import LeanSVM
import Std.Tactic.BVDecide

open LeanSVM

namespace TwoKeyCleanRoom

-- Persistent state: 0 empty, 1 proposed (first approval), 2 approved, 3 complete, 4 cancelled.
-- Operations: 1 propose, 2 approve, 3 record result, 4 cancel.
@[inline] def nextState (state op : UInt8) (authorized active : Bool) : UInt8 :=
  if authorized && active then
    if state == 0 && op == 1 then 1
    else if state == 1 && op == 2 then 2
    else if state == 2 && op == 3 then 3
    else if (state == 1 || state == 2) && op == 4 then 4
    else state
  else state

theorem result_requires_both_approvals (state : UInt8) (authorized active : Bool)
    (h : nextState state 3 authorized active = 3) (fresh : state ≠ 3) :
    state = 2 ∧ authorized = true ∧ active = true := by
  unfold nextState at h
  bv_decide

theorem approved_requires_proposal (state : UInt8) (authorized active : Bool)
    (h : nextState state 2 authorized active = 2) (fresh : state ≠ 2) :
    state = 1 ∧ authorized = true ∧ active = true := by
  unfold nextState at h
  bv_decide

theorem terminal_states_cannot_change (state op : UInt8) (authorized active : Bool)
    (h : state = 3 ∨ state = 4) : nextState state op authorized active = state := by
  unfold nextState
  bv_decide

theorem expired_cannot_change (state op : UInt8) (authorized : Bool) :
    nextState state op authorized false = state := by
  simp [nextState]

-- Offsets carry a kernel-checked extent. The extent proof is erased by Lean.
structure Span (capacity width : Nat) where
  offset : UInt64
  fits : offset.toNat + width ≤ capacity

/-- The same arithmetic used by the pointer helpers is non-wrapping if the
    loader supplied a region with its entire extent in the address space. -/
theorem span_address_no_wrap {capacity width : Nat} (span : Span capacity width)
    (base : UInt64) (mapped : base.toNat + capacity < 2^64) :
    (base + span.offset).toNat = base.toNat + span.offset.toNat ∧
    base.toNat + span.offset.toNat + width < 2^64 := by
  have fits := span.fits
  have bound : base.toNat + span.offset.toNat < 2^64 := by omega
  constructor
  · rw [UInt64.toNat_add]
    exact Nat.mod_eq_of_lt bound
  · omega

@[inline] def atSpan {capacity width : Nat} (base : Ptr) (span : Span capacity width) : Ptr :=
  base + span.offset

@[inline] def loadByte {capacity : Nat} (base : Ptr) (span : Span capacity 1) :
    SolanaM UInt8 := loadU8 (atSpan base span) 0

@[inline] def loadWord {capacity : Nat} (base : Ptr) (span : Span capacity 8) :
    SolanaM UInt64 := loadU64 (atSpan base span) 0

@[inline] def storeByte {capacity : Nat} (base : Ptr) (span : Span capacity 1)
    (value : UInt8) : SolanaM Unit := storeU8 (atSpan base span) 0 value

@[inline] def storeWord {capacity : Nat} (base : Ptr) (span : Span capacity 8)
    (value : UInt64) : SolanaM Unit := storeU64 (atSpan base span) 0 value

theorem nonproposal_transition_requires_valid_state (state op : UInt8)
    (authorized active : Bool) (notProposal : op ≠ 1)
    (changes : nextState state op authorized active ≠ state) :
    state ≥ 1 ∧ state ≤ 4 := by
  unfold nextState at changes
  bv_decide

@[inline] def currentSlot : SolanaM UInt64 := do
  let buffer ← stackAlloc 40
  SolanaM.require ((← getClock buffer) == 0) Err.unsupportedSysvar
  loadWord buffer (⟨0, by decide⟩ : Span 40 8)

@[inline] def nonzero (ptr : Ptr) : SolanaM Bool := do
  let a ← loadWord ptr (⟨0, by decide⟩ : Span 32 8)
  let b ← loadWord ptr (⟨8, by decide⟩ : Span 32 8)
  let c ← loadWord ptr (⟨16, by decide⟩ : Span 32 8)
  let d ← loadWord ptr (⟨24, by decide⟩ : Span 32 8)
  pure ((a ||| b ||| c ||| d) != 0)

def entrypoint (input : Ptr) : SolanaM Unit := do
  let (room, authority, ix, programId) ← Input.parse2 input
  -- Duplicate slots have only an 8-byte header. Reject before reading a key or owner.
  SolanaM.require ((← rawLoadU8 room) == ABI.nonDupMarker) Err.invalidAccountData
  SolanaM.require ((← rawLoadU8 authority) == ABI.nonDupMarker) Err.invalidAccountData
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr room) programId) Err.illegalOwner
  SolanaM.require (← AccountView.isWritable room) Err.invalidAccountData
  SolanaM.require ((← AccountView.dataLen room) == 176) Err.invalidAccountData
  SolanaM.require (← AccountView.isSigner authority) Err.missingRequiredSignature
  SolanaM.require (ix.len >= 1) Err.invalidInstructionData
  let op ← loadByte ix.ptr (⟨0, by decide⟩ : Span 1 1)
  let data := AccountView.dataPtr room
  let actor := AccountView.keyPtr authority
  let state ← loadByte data (⟨0, by decide⟩ : Span 176 1)
  let now ← currentSlot
  if op == 1 then
    SolanaM.require (ix.len == 113) Err.invalidInstructionData
    SolanaM.require (← AccountView.isSigner room) Err.missingRequiredSignature
    let partner := atSpan ix.ptr (⟨1, by decide⟩ : Span 113 32)
    let verifier := atSpan ix.ptr (⟨33, by decide⟩ : Span 113 32)
    let agreement := atSpan ix.ptr (⟨65, by decide⟩ : Span 113 32)
    let expires ← loadWord ix.ptr (⟨97, by decide⟩ : Span 113 8)
    -- Reserved bytes keep the instruction layout extensible without accepting ambiguous encodings.
    SolanaM.require ((← loadWord ix.ptr (⟨105, by decide⟩ : Span 113 8)) == 0) Err.invalidInstructionData
    SolanaM.require (← nonzero partner) Err.invalidArgument
    SolanaM.require (← nonzero verifier) Err.invalidArgument
    SolanaM.require (← nonzero agreement) Err.invalidArgument
    SolanaM.require (!(← pubkeyEq actor partner) && !(← pubkeyEq actor verifier) &&
      !(← pubkeyEq partner verifier)) Err.invalidArgument
    let next := nextState state op true (now < expires)
    SolanaM.require (next != state) Err.invalidArgument
    pubkeyCopy (atSpan data (⟨8, by decide⟩ : Span 176 32)) actor
    pubkeyCopy (atSpan data (⟨40, by decide⟩ : Span 176 32)) partner
    pubkeyCopy (atSpan data (⟨72, by decide⟩ : Span 176 32)) verifier
    pubkeyCopy (atSpan data (⟨104, by decide⟩ : Span 176 32)) agreement
    storeWord data (⟨168, by decide⟩ : Span 176 8) expires
    storeByte data (⟨0, by decide⟩ : Span 176 1) next
  else
    -- The nonproposal transition theorem makes a separate state-range guard redundant.
    let expires ← loadWord data (⟨168, by decide⟩ : Span 176 8)
    let first ← pubkeyEq actor (atSpan data (⟨8, by decide⟩ : Span 176 32))
    let second ← pubkeyEq actor (atSpan data (⟨40, by decide⟩ : Span 176 32))
    let verifier ← pubkeyEq actor (atSpan data (⟨72, by decide⟩ : Span 176 32))
    if op == 2 || op == 3 then
      SolanaM.require (ix.len == (if op == 2 then 33 else 65)) Err.invalidInstructionData
      SolanaM.require (← pubkeyEq (atSpan ix.ptr (⟨1, by decide⟩ : Span 33 32)) (atSpan data (⟨104, by decide⟩ : Span 176 32))) Err.invalidArgument
    else
      SolanaM.require (op == 4 && ix.len == 1) Err.invalidInstructionData
    let authorized := if op == 2 then second else if op == 3 then verifier else first || second
    let next := nextState state op authorized (now < expires)
    SolanaM.require (next != state) Err.invalidArgument
    if op == 3 then
      SolanaM.require (← nonzero (atSpan ix.ptr (⟨33, by decide⟩ : Span 65 32))) Err.invalidArgument
      pubkeyCopy (atSpan data (⟨136, by decide⟩ : Span 176 32)) (atSpan ix.ptr (⟨33, by decide⟩ : Span 65 32))
    storeByte data (⟨0, by decide⟩ : Span 176 1) next

end TwoKeyCleanRoom
