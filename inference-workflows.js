import bs58 from 'bs58';

export function initInferenceWorkflows({panel,api,requireIdentity,identity,walletState,connectWallet}){
 const base='/api/inference-workflows';
 const section=document.createElement('section');
 section.innerHTML=`<h3>Private Inference Relay and Pay on Verified Inference</h3>
 <p data-availability>Checking confidential inference availability…</p>
 <details data-create hidden><summary>Create a workflow</summary>
 <form>
 <label>Workflow type<select name="kind"><option value="relay">Private Inference Relay</option><option value="paid">Pay on Verified Inference</option></select></label>
 <label>First operator wallet<input name="owner" required></label>
 <label>First model<select name="model" required></select></label>
 <label>First stage instructions<textarea name="instruction" required maxlength="800"></textarea></label>
 <fieldset data-relay><legend>Second stage</legend>
 <label>Second operator wallet<input name="owner2"></label>
 <label>Second model<select name="model2"></select></label>
 <label>Second stage instructions<textarea name="instruction2" maxlength="800"></textarea></label>
 </fieldset>
 <label data-price hidden>Price in USDC<input name="price" type="number" min="0.01" max="1000" step="0.000001"></label>
 <label>Final output fields, one per line (name:type)<textarea name="fields" required placeholder="invoiceTotal:number&#10;currency:string"></textarea></label>
 <p>Field types are string, number, and boolean. Share the workflow ID with each operator so they can review and approve it.</p>
 <button>Create agreement</button></form></details>
 <form data-open><label>Workflow ID<input name="id" required></label><button>Open agreement</button></form>
 <form data-recover><label>Run ID<input name="id" required></label><button>Recover run</button></form>
 <p role="status" aria-live="polite"></p><div data-view></div><div data-result></div>`;
 panel.append(section);
 const availability=section.querySelector('[data-availability]'),creation=section.querySelector('[data-create]');
 const form=creation.querySelector('form'), status=section.querySelector('[role=status]');
 const view=section.querySelector('[data-view]'),result=section.querySelector('[data-result]');
 let generation=0;
 const element=(tag,text)=>Object.assign(document.createElement(tag),{textContent:text});
 const action=(label,fn)=>{
  const button=element('button',label);button.type='button';button.onclick=()=>work(button,fn);return button;
 };
 async function work(button,fn){
  const current=generation;
  button.disabled=true;status.textContent='';
  try{
   await requireIdentity();
   const user=identity();
   const show=await fn(user);
   if(current===generation&&user===identity())show?.();
  }catch(error){if(current===generation)status.textContent=error.message;}
  finally{button.disabled=false;}
 }
 function updateKind(){
  const relay=form.elements.kind.value==='relay';
  form.querySelector('[data-relay]').hidden=!relay;
  for(const name of ['owner2','model2','instruction2'])form.elements[name].required=relay;
  form.querySelector('[data-price]').hidden=relay;
  form.elements.price.required=!relay;
 }
 form.elements.kind.onchange=updateKind;
 api(base+'/status').then(config=>{
  for(const option of form.elements.kind.options)option.disabled=!config[option.value];
  for(const model of config.models){
   form.elements.model.add(new Option(model,model));
   form.elements.model2.add(new Option(model,model));
  }
  availability.textContent=`Relay: ${config.relay?'available':'unavailable'} · Verified checkout: ${config.paid?'available':'unavailable'}`;
  creation.hidden=!config.relay&&!config.paid;
  form.elements.kind.value=config.relay?'relay':'paid';
  updateKind();
 }).catch(()=>{availability.textContent='Could not check inference availability.';});
 form.onsubmit=event=>{
  event.preventDefault();
  const data=new FormData(form);
  work(event.submitter,async()=>{
   const kind=data.get('kind');
   const stages=[{owner:data.get('owner').trim(),model:data.get('model'),instruction:data.get('instruction')}];
   if(kind==='relay')stages.push({owner:data.get('owner2').trim(),model:data.get('model2'),instruction:data.get('instruction2')});
   const fields=data.get('fields').trim().split(/\r?\n/).map(line=>{
    const [name,type,...extra]=line.trim().split(':');
    if(!name||!type||extra.length)throw Error('Use one name:type pair per line.');
    return {name:name.trim(),type:type.trim()};
   });
   const details=await api(base,{kind,stages,fields,price:kind==='paid'?Math.round(Number(data.get('price'))*1e6):null});
   return ()=>renderAgreement(details);
  });
 };
 section.querySelector('[data-open]').onsubmit=event=>{
  event.preventDefault();
  const id=new FormData(event.currentTarget).get('id').trim();
  work(event.submitter,async()=>{const details=await api(base+'/'+encodeURIComponent(id));return ()=>renderAgreement(details);});
 };
 section.querySelector('[data-recover]').onsubmit=event=>{
  event.preventDefault();
  const id=new FormData(event.currentTarget).get('id').trim();
  work(event.submitter,async()=>{const run=await api('/api/inference-runs/'+encodeURIComponent(id));return ()=>renderRun(run);});
 };
 function renderAgreement(details){
  const {agreement,id,buyer,digest,approvals}=details;
  view.replaceChildren(element('pre',JSON.stringify(details,null,2)));
  if(agreement.stages.some(s=>s.owner===identity())&&!approvals.includes(identity())){
   view.append(action('Approve exact agreement',async()=>{
    const updated=await api(base+'/'+id+'/approve',{digest});
    return ()=>renderAgreement(updated);
   }));
  }
  if(buyer!==identity()||!agreement.stages.every(s=>approvals.includes(s.owner)))return;
  const input=document.createElement('textarea');input.maxLength=16000;input.placeholder='Paste document text';input.setAttribute('aria-label','Document text');
  const consent=element('label',agreement.kind==='paid'?
   ' I accept the workflow terms and quoted price. I will review checkout in my wallet after the result passes validation.':
   ' I approve sending my text through the agreed workflow.');
  const agreed=document.createElement('input');agreed.type='checkbox';consent.prepend(agreed);
  view.append(input,consent,action('Run verified inference',async user=>{
   if(!agreed.checked||!input.value.trim())throw Error('Provide document text and accept the agreement first.');
   let version=0;
   if(agreement.kind==='paid'){
    if(walletState().account?.address!==user)await connectWallet();
    const {wallet,account}=walletState();
    const versions=wallet?.features['solana:signAndSendTransaction']?.supportedTransactionVersions||[];
    if(identity()!==user||account?.address!==user||!account.chains.includes('solana:mainnet')||(!versions.includes(0)&&!versions.includes(1)))throw Error('Connect a compatible Solana mainnet wallet first.');
    version=versions.includes(0)?0:1;
   }
   const runId=crypto.randomUUID();
   section.querySelector('[data-recover] input').value=runId;
   status.textContent='Running verified inference. Recovery ID: '+runId;
   const run=await api(base+'/'+id+'/run',{id:runId,document:input.value,consent:true,version});
   return ()=>{if(identity()===user){input.value='';renderRun(run);}};
  }));
 }
 function renderRun(run){
  const path='/api/inference-runs/'+run.id;
  result.replaceChildren(element('p',`Run ${run.id} · ${run.state}`));
  if(run.output)result.append(element('pre',JSON.stringify({output:run.output,evidence:run.evidence,commitment:run.commitment,opening:run.opening},null,2)));
  if(!run.checkout)return;
  const {summary,terms}=run.checkout;
  result.append(element('pre',JSON.stringify(summary,null,2)),element('p',terms));
  const recoveryKey='loom-inference-payment:'+identity()+':'+run.id;
  const txInput=document.createElement('input');txInput.placeholder='Solana transaction signature';txInput.setAttribute('aria-label','Solana transaction signature');
  txInput.value=sessionStorage.getItem(recoveryKey)||'';
  const pay=action('Review and sign USDC payment',async user=>{
   if(txInput.value.trim())throw Error('Confirm your existing transaction before signing again.');
   if(walletState().account?.address!==user)await connectWallet();
   const {wallet,account}=walletState();
   const sender=wallet?.features['solana:signAndSendTransaction'];
   if(identity()!==user||account?.address!==user||!account.chains.includes('solana:mainnet')||!sender)throw Error('Connect the same Solana mainnet wallet used for this run.');
   try{
    const signed=await sender.signAndSendTransaction({account,chain:'solana:mainnet',transaction:Uint8Array.from(atob(run.checkout.transaction),c=>c.charCodeAt(0))});
    if(!signed[0]?.signature)throw Error('No signature returned.');
    txInput.value=bs58.encode(signed[0].signature);
    sessionStorage.setItem(recoveryKey,txInput.value);
   }catch{throw Error('Check wallet history before retrying. If submitted, paste the transaction signature to confirm.');}
   return ()=>{status.textContent='Transaction submitted. Confirm after Solana finalization.';};
  });
  result.append(pay,txInput,action('Confirm finalized payment',async()=>{
   const updated=await api(path+'/confirm',{signature:txInput.value.trim()});
   return ()=>{sessionStorage.removeItem(recoveryKey);renderRun(updated);};
  }));
 }
 return {clear(){generation++;status.textContent='';view.replaceChildren();result.replaceChildren();section.querySelectorAll('form').forEach(f=>f.reset());updateKind();}};
}
