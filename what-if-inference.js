export function initWhatIfInference({panel,api,requireIdentity,identity}){
 const base='/api/what-if-inference';
 const fields=[
  ['complianceCertificate','Compliance certificate'],
  ['insuranceEvidence','Proof of insurance'],
  ['businessRegistration','Business registration']
 ];
 const section=document.createElement('section');
 section.hidden=true;
 section.innerHTML=`<h3>Private What-If Inference</h3>
 <p>Test one missing document at a time against a private supplier onboarding policy. The supplier can run the case once and receives only an approved next step, if one was found.</p>
 <details><summary>Create supplier case</summary>
 <form data-create>
  <label>Supplier wallet address<input name="supplier" required></label>
  <label>Policy version<input name="version" maxlength="64" required></label>
  <label>Private reviewer policy<textarea name="policy" minlength="20" maxlength="3000" required></textarea></label>
  <fieldset><legend>Evidence already verified</legend>
   ${fields.map(([id,label])=>`<label><input type="checkbox" name="present" value="${id}"> ${label}</label>`).join('')}
  </fieldset>
  <fieldset><legend>Missing evidence you approve testing</legend>
   ${fields.map(([id,label])=>`<label><input type="checkbox" name="change" value="${id}"> ${label}</label>`).join('')}
  </fieldset>
  <label class="consent"><input name="consent" type="checkbox" required> I approve these tests and release of the corresponding guidance to this supplier.</label>
  <button>Create case</button>
 </form></details>
 <form data-open><label>Case ID<input name="id" required></label><button>Open case</button></form>
 <p role="status" aria-live="polite"></p><div data-case></div>`;
 panel.append(section);
 const message=section.querySelector('[role=status]'),result=section.querySelector('[data-case]');
 const open=section.querySelector('[data-open]'),create=section.querySelector('[data-create]');
 let revision=0;
 api(base+'/status').then(config=>{section.hidden=!config.enabled}).catch(()=>{});
 async function work(button,fn,onSuccess){
  const current=++revision;
  button.disabled=true;
  try{
   await requireIdentity();
   const wallet=identity();
   const data=await fn();
   if(current===revision&&wallet===identity()){message.textContent='';onSuccess?.();render(data);}
  }catch(error){if(current===revision)message.textContent=error.message;}
  finally{button.disabled=false;}
 }
 function render(data){
  open.elements.id.value=data.id;
  result.replaceChildren();
  const label=document.createElement('p');
  label.textContent=`Case ${data.id} · ${data.state} · Policy ${data.version}`;
  result.append(label);
  if(data.role==='reviewer'){
   const share=document.createElement('p');
   share.textContent='Share the case ID with the supplier.';
   result.append(share);
  }
  if(data.role==='supplier'&&data.state==='open'){
   const button=document.createElement('button');
   button.type='button';button.textContent='Approve and run what-if analysis';
   button.onclick=()=>work(button,()=>{
    message.textContent='Running verified confidential inference…';
    return api(base+'/'+data.id+'/run',{consent:true});
   });
   result.append(button);
  }
  if(data.result){
   const guidance=document.createElement('p');
   guidance.textContent=data.result.guidance||(data.result.outcome==='baseline-clear'?
    'The model cleared the current evidence in this simulation.':'No single approved change cleared the review flag in this simulation.');
   const note=document.createElement('p');note.textContent='Simulation only. Actual approval requires reviewer verification.';
   const details=document.createElement('details'),summary=document.createElement('summary'),receipt=document.createElement('pre');
   summary.textContent='Verified inference receipts';
   receipt.textContent=JSON.stringify(data.result.receipt,null,2);
   details.append(summary,receipt);
   result.append(guidance,note,details);
  }
 }
 create.onsubmit=event=>{
  event.preventDefault();
  const data=new FormData(create),present=data.getAll('present');
  const payload={supplier:data.get('supplier').trim(),version:data.get('version').trim(),policy:data.get('policy'),
   facts:Object.fromEntries(fields.map(([id])=>[id,present.includes(id)])),changes:data.getAll('change'),consent:data.has('consent')};
  work(event.submitter,()=>api(base,payload),()=>{if(create.elements.policy.value===payload.policy)create.reset();});
 };
 open.onsubmit=event=>{
  event.preventDefault();
  const id=open.elements.id.value.trim();
  work(event.submitter,()=>api(base+'/'+encodeURIComponent(id)));
 };
 return {clear(){revision++;message.textContent='';result.replaceChildren();create.reset();open.reset();}};
}
