export function initSealedRules({panel,api,requireIdentity,identity}){
 const base='/api/sealed-rules';
 const section=document.createElement('section');
 section.className='account-record';
 section.innerHTML=`<h3>Sealed Rules, Sealed Data</h3>
 <p>Apply a private policy to a partner’s private case in attested compute. Each input stays private to its submitter. Both wallets can see the verdict and attestation.</p>
 <p data-status role="status">Checking attested runtime…</p>
 <div data-controls hidden>
  <details><summary>Create a case as policy owner</summary>
   <form data-create>
    <label>Partner wallet <input name="partner" required></label>
    <label>Private rules (JSON) <textarea name="rules" rows="5" required placeholder='[{"field":"insured","op":"eq","value":true}]'></textarea></label>
    <p>Every rule must pass. Use <code>eq</code> for an exact match and <code>min</code> or <code>max</code> for numeric limits.</p>
    <label class="consent"><input name="consent" type="checkbox" required> I approve evaluating this policy and sharing the verdict with this partner.</label>
    <button>Create case</button>
   </form>
  </details>
  <form data-open><label>Case ID <input name="caseId" required></label><button>Open or refresh case</button></form>
  <p data-feedback role="status"></p>
  <div data-case></div>
 </div>`;
 panel.append(section);
 const q=selector=>section.querySelector(selector);
 const open=q('[data-open]'),create=q('[data-create]'),feedback=q('[data-feedback]'),detail=q('[data-case]');
 const make=(tag,text)=>Object.assign(document.createElement(tag),{textContent:text});
 let revision=0;
 api(base+'/status').then(({enabled})=>{
  q('[data-status]').textContent=enabled?'':'Waiting for the attested runtime.';
  q('[data-controls]').hidden=!enabled;
 }).catch(()=>{q('[data-status]').textContent='Could not check the attested runtime.';});

 function json(text){
  try{return JSON.parse(text);}
  catch{throw Error('Enter valid JSON.');}
 }
 async function act(button,request,onSuccess){
  const turn=++revision;
  button.disabled=true;
  feedback.textContent='';
  try{
   await requireIdentity();
   const wallet=identity();
   const result=await request();
   if(turn===revision&&wallet===identity()){
    onSuccess?.();
    render(result);
   }
  }catch(error){
   if(turn===revision)feedback.textContent=error.message;
  }finally{button.disabled=false;}
 }
 function render(row){
  open.elements.caseId.value=row.id;
  const url=base+'/'+encodeURIComponent(row.id);
  const state={'awaiting-case':'Waiting for partner submission',ready:'Both inputs committed',complete:'Verdict ready'};
  detail.replaceChildren(make('h4',state[row.state]),make('p','Case ID '+row.id),
   make('p','Policy commitment'),make('code',row.policyCommitment));
  if(row.caseCommitment)detail.append(make('p','Case commitment'),make('code',row.caseCommitment));
  if(row.state==='awaiting-case'&&row.role==='reviewer'){
   detail.append(make('p','Send this case ID to the partner so they can submit their private facts.'));
  }
  if(row.state==='awaiting-case'&&row.role==='partner'){
   const form=document.createElement('form');
   form.innerHTML=`<label>Private case facts (JSON) <textarea name="facts" rows="4" required placeholder='{"insured":true}'></textarea></label>
    <label class="consent"><input name="consent" type="checkbox" required> I approve evaluating these facts and sharing the verdict with the policy owner.</label>
    <button>Commit private case</button>`;
   form.onsubmit=event=>{
    event.preventDefault();
    const fields=new FormData(form);
    act(event.submitter,()=>api(url+'/case',{facts:json(fields.get('facts')),consent:fields.has('consent')}));
   };
   detail.append(form);
  }
  if(row.state==='ready'){
   const run=make('button','Evaluate once and share verdict');
   run.type='button';
   run.onclick=()=>act(run,()=>api(url+'/run',{consent:true}));
   detail.append(run);
  }
  if(row.result){
   const evidence=make('details','');
   evidence.append(make('summary','View verdict attestation'),make('pre',JSON.stringify(row.result,null,2)));
   detail.append(make('p',row.result.report.verdict==='approve'?'Approve':'Review'),evidence);
  }
 }
 create.onsubmit=event=>{
  event.preventDefault();
  const fields=new FormData(create);
  act(event.submitter,()=>api(base,{partner:fields.get('partner').trim(),rules:json(fields.get('rules')),
   consent:fields.has('consent')}),()=>create.reset());
 };
 open.onsubmit=event=>{
  event.preventDefault();
  const id=open.elements.caseId.value.trim();
  act(event.submitter,()=>api(base+'/'+encodeURIComponent(id)));
 };
 return {clear(){
  revision++;
  feedback.textContent='';
  detail.replaceChildren();
  create.reset();
  open.reset();
 }};
}
