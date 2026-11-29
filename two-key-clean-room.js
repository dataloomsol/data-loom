import bs58 from 'bs58';

const sampleAgreement = {
  room: 'demo-clean-room', policy: 'matched-conversion-rate-v1',
  left: {version: 'campaign-v3'}, right: {version: 'purchases-v7'}
};
const addressEncoder = new TextEncoder();
const roomAddress = 'So11111111111111111111111111111111111111112';
const hex = bytes => [...bytes].map(byte=>byte.toString(16).padStart(2,'0')).join('');
const sha = async bytes => new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
function unhex(value){
  if(!/^[a-f0-9]{64}$/.test(value))throw Error('Enter a 32-byte lowercase hex value.');
  return Uint8Array.from(value.match(/../g),part=>parseInt(part,16));
}
function decodeAddress(value){
  if(!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value))throw Error('Enter a valid room address.');
  const bytes=bs58.decode(value);
  if(bytes.length!==32)throw Error('Enter a valid room address.');
  return bytes;
}
export async function checkOpening({kind,room,document,opening}){
  if(!['agreement','result'].includes(kind))throw Error('Choose a document type.');
  const payload=await sha(addressEncoder.encode(document));
  const salt=unhex(opening),address=decodeAddress(room);
  if(salt.every(byte=>byte===0))throw Error('The opening must be random and nonzero.');
  const domain=addressEncoder.encode(`dataloom-two-key-${kind}-v1\0`);
  const input=new Uint8Array(domain.length+96);
  input.set(domain);input.set(address,domain.length);input.set(payload,domain.length+32);input.set(salt,domain.length+64);
  return hex(await sha(input));
}
export function initTwoKeyCleanRoom({panel}){
  const section=document.createElement('section');
  section.innerHTML=`<h3>Two-Key Clean Room</h3>
    <p>Local verification preview. Two wallet approvals let a designated verifier anchor one result on Solana. Solana submissions are unavailable in this preview.</p>
    <p>Check an agreement or report against a commitment you already trust. These fields stay in this tab.</p>
    <form>
      <label>Document type<select name="kind"><option value="agreement">Agreement</option><option value="result">Result report</option></select></label>
      <label>Solana room address<input name="room" required maxlength="44" autocomplete="off"></label>
      <label>Original compact JSON<textarea name="document" required maxlength="20000" autocomplete="off" spellcheck="false"></textarea></label>
      <label>Private opening<input name="opening" type="password" required maxlength="64" autocomplete="off"></label>
      <label>Expected commitment<input name="expected" required maxlength="64" autocomplete="off"></label>
      <button type="submit">Check commitment</button>
      <button type="button" data-demo>Load fictional example</button>
    </form>
    <p role="status" aria-live="polite"></p>`;
  panel.append(section);
  const form=section.querySelector('form'),status=section.querySelector('[role=status]');
  let revision=0;
  function clear(){
    revision++;
    form.reset();
    status.textContent='';
  }
  section.querySelector('[data-demo]').onclick=async()=>{
    const current=++revision;
    const salt=hex(crypto.getRandomValues(new Uint8Array(32)));
    const document=JSON.stringify(sampleAgreement);
    const expected=await checkOpening({kind:'agreement',room:roomAddress,document,opening:salt});
    if(current!==revision)return;
    for(const [name,value] of Object.entries({kind:'agreement',room:roomAddress,document,opening:salt,expected})){
      form.elements.namedItem(name).value=value;
    }
    status.textContent='Fictional agreement loaded. Check its opening below.';
  };
  form.onsubmit=async event=>{
    event.preventDefault();
    const current=++revision;
    const values=Object.fromEntries(new FormData(form));
    try{
      unhex(values.expected.trim());
      JSON.parse(values.document);
      const computed=await checkOpening({...values,room:values.room.trim(),opening:values.opening.trim()});
      if(current!==revision)return;
      status.textContent=computed===values.expected.trim()
        ? 'Commitment matches this document and room.'
        : 'Commitment does not match.';
    }catch(error){
      if(current===revision)status.textContent=error instanceof SyntaxError?'Enter the original valid JSON.':error.message;
    }
  };
  return {clear};
}
