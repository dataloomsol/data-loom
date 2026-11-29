import {readFileSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';

const path=process.argv[2];
const elf=readFileSync(path);
function require(condition,message){
  if(!condition)throw Error(message);
}
const safeOffset=(offset,length)=>{
  require(offset>=0&&length>=0&&offset+length<=elf.length,'ELF section is out of bounds');
  return elf.subarray(offset,offset+length);
};
require(elf.length>=64&&elf.subarray(0,7).equals(Buffer.from([0x7f,69,76,70,2,1,1])),
  'Expected little-endian ELF64');
const sectionOffset=Number(elf.readBigUInt64LE(40));
const sectionSize=elf.readUInt16LE(58);
const sectionCount=elf.readUInt16LE(60);
const stringIndex=elf.readUInt16LE(62);
require(sectionSize===64&&stringIndex<sectionCount&&Number.isSafeInteger(sectionOffset),'Unsupported section table');
const header=i=>safeOffset(sectionOffset+i*sectionSize,sectionSize);
const contents=h=>safeOffset(Number(h.readBigUInt64LE(24)),Number(h.readBigUInt64LE(32)));
const names=contents(header(stringIndex));
let text;
for(let i=0;i<sectionCount;i++){
  const h=header(i),start=h.readUInt32LE(0),end=names.indexOf(0,start);
  require(end>=start,'Invalid section name');
  if((h.readBigUInt64LE(8)&4n)===0n)continue;
  require(names.subarray(start,end).toString()==='.text'&&!text,'Unexpected executable section');
  text=contents(h);
}
require(text?.length&&text.length%8===0,'Misaligned executable section');

// The allowed ALU subset has defined fixed-width semantics and excludes division,
// modulo, register-controlled shifts, and indirect calls. This is an opcode
// check and a branch-target check. It does not model pointer provenance.
const allow=new Set([0x05,0x07,0x0f,0x15,0x17,0x18,0x1d,0x35,0x4f,0x55,0x57,
  0x5d,0x71,0x73,0x79,0x7a,0x7b,0x85,0x95,0xa5,0xad,0xb7,0xbf]);
const jumps=new Set([0x05,0x15,0x1d,0x35,0x55,0x5d,0xa5,0xad]);
const continuations=new Set(),ops=[],targets=[];
for(let i=0;i<text.length;i+=8){
  const op=text[i];
  require(allow.has(op),`Unexpected opcode 0x${op.toString(16)} at instruction ${i/8}`);
  ops.push(op);
  if(jumps.has(op))targets.push(i+8*(1+text.readInt16LE(i+2)));
  if(op===0x18){
    const next=i+8;
    require(next+8<=text.length&&text.subarray(next,next+4).every(byte=>byte===0),'Invalid wide immediate');
    continuations.add(next);
    i=next;
  }
}
require(targets.every(target=>target>=0&&target<text.length&&!continuations.has(target)),
  'A branch targets non-instruction data');
const digest=createHash('sha256').update(elf).digest('hex');
// Kernel-check the exact decoded opcode list against the fixed subset.
writeFileSync(path+'.Opcodes.lean',`
set_option maxRecDepth 8192
set_option maxHeartbeats 2000000
def emittedOpcodes : List Nat := [${ops.join(',')}]
def allowedOpcodes : List Nat := [${[...allow].join(',')}]
theorem emitted_opcodes_in_fixed_subset :
    emittedOpcodes.all (fun op => allowedOpcodes.contains op) = true := by decide
`);
console.log(`sBPF opcode and branch checks passed for ${ops.length} instructions. SHA-256 ${digest}`);
