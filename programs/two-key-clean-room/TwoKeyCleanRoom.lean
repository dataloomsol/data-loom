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

@[inline] def currentSlot : SolanaM UInt64 := do
  let buffer ← stackAlloc 40
  SolanaM.require ((← getClock buffer) == 0) Err.unsupportedSysvar
  loadU64 buffer 0

@[inline] def nonzero (ptr : Ptr) : SolanaM Bool := do
  let a ← loadU64 ptr 0
  let b ← loadU64 ptr 8
  let c ← loadU64 ptr 16
  let d ← loadU64 ptr 24
  pure ((a ||| b ||| c ||| d) != 0)

def entrypoint (input : Ptr) : SolanaM Unit := do
  let (room, authority, ix, programId) ← Input.parse2 input
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr room) programId) Err.illegalOwner
  SolanaM.require (← AccountView.isWritable room) Err.invalidAccountData
  SolanaM.require ((← AccountView.dataLen room) == 176) Err.invalidAccountData
  SolanaM.require (← AccountView.isSigner authority) Err.missingRequiredSignature
  SolanaM.require (ix.len >= 1) Err.invalidInstructionData
  let op ← loadU8 ix.ptr 0
  let data := AccountView.dataPtr room
  let actor := AccountView.keyPtr authority
  let state ← loadU8 data 0
  let now ← currentSlot
  if op == 1 then
    SolanaM.require (ix.len == 113) Err.invalidInstructionData
    SolanaM.require (← AccountView.isSigner room) Err.missingRequiredSignature
    let partner := ix.ptr + 1
    let verifier := ix.ptr + 33
    let agreement := ix.ptr + 65
    let expires ← loadU64 ix.ptr 97
    -- Reserved bytes keep the instruction layout extensible without accepting ambiguous encodings.
    SolanaM.require ((← loadU64 ix.ptr 105) == 0) Err.invalidInstructionData
    SolanaM.require (← nonzero partner) Err.invalidArgument
    SolanaM.require (← nonzero verifier) Err.invalidArgument
    SolanaM.require (← nonzero agreement) Err.invalidArgument
    SolanaM.require (!(← pubkeyEq actor partner) && !(← pubkeyEq actor verifier) &&
      !(← pubkeyEq partner verifier)) Err.invalidArgument
    let next := nextState state op true (now < expires)
    SolanaM.require (next != state) Err.invalidArgument
    pubkeyCopy (data + 8) actor
    pubkeyCopy (data + 40) partner
    pubkeyCopy (data + 72) verifier
    pubkeyCopy (data + 104) agreement
    storeU64 data 168 expires
    storeU8 data 0 next
  else
    SolanaM.require (state >= 1 && state <= 4) Err.invalidAccountData
    let expires ← loadU64 data 168
    let first ← pubkeyEq actor (data + 8)
    let second ← pubkeyEq actor (data + 40)
    let verifier ← pubkeyEq actor (data + 72)
    if op == 2 || op == 3 then
      SolanaM.require (ix.len == (if op == 2 then 33 else 65)) Err.invalidInstructionData
      SolanaM.require (← pubkeyEq (ix.ptr + 1) (data + 104)) Err.invalidArgument
    else
      SolanaM.require (op == 4 && ix.len == 1) Err.invalidInstructionData
    let authorized := if op == 2 then second else if op == 3 then verifier else first || second
    let next := nextState state op authorized (now < expires)
    SolanaM.require (next != state) Err.invalidArgument
    if op == 3 then
      SolanaM.require (← nonzero (ix.ptr + 33)) Err.invalidArgument
      pubkeyCopy (data + 136) (ix.ptr + 33)
    storeU8 data 0 next

end TwoKeyCleanRoom
