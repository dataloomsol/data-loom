const base='/api/sustained-quality';

export function qualityMarkup(data,agreements,escape){
 const existing=new Set(agreements.filter(a=>a.state==='active'||a.state==='proposed').map(a=>a.entry));
 const proposed=data.entries?.filter(entry=>entry.qualified&&!existing.has(entry.id))??[];
 const form=proposed.length? `<form data-quality-propose>
  <label>Qualified bid<select name="entry">${proposed.map(e=>`<option value="${escape(e.id)}">${escape(e.label)} · ${escape(e.model)}</option>`).join('')}</select></label>
  <label>Minimum accuracy (%)<input name="minimum" type="number" step="1" min="1" max="100" value="${escape(data.bidding.minAccuracyPercent)}" required></label>
  <label>Bonus per qualifying check (USDC)<input name="price" type="number" min="0.01" max="1000" step="0.000001" required></label>
  <label>Check every<select name="cadence"><option value="1">Day</option><option value="7">Week</option><option value="30">30 days</option></select></label>
  <label>Scheduled checks<input name="rounds" type="number" min="2" max="12" step="1" value="4" required></label>
  <button>Propose quality agreement</button>
 </form>`:'';
 return `<h4>Pay for Sustained Quality</h4>
 <p>Two consecutive verified passes qualify a bonus. Each payout needs buyer approval. The provider receives 70%.</p>
 ${form}${agreements.map(a=>`<article class="account-record">
  <h4>${escape(a.model)} · ${escape(a.state)}</h4>
  <p>${escape(a.minimum)}% minimum · ${escape(a.price/1e6)} USDC per qualifying check · ${escape(a.rounds)} checks every ${escape(a.cadence)} day(s)</p>
  ${a.nextRun?`<p>Next check ${escape(new Date(a.nextRun).toLocaleString())}</p>`:''}
  ${a.state==='proposed'&&a.role==='provider'?`<button class="secondary" data-quality-action="accept" data-id="${escape(a.id)}">Accept agreement</button>`:''}
  ${a.state!=='cancelled'&&a.state!=='complete'?`<button class="secondary" data-quality-action="cancel" data-id="${escape(a.id)}">Cancel future checks</button>`:''}
  ${a.runs.map(r=>`<div><p>Check ${escape(r.round)} · ${escape(r.state)}${r.result?` · ${escape(r.result.correct)}/${escape(r.result.total)} correct`:''}${r.qualified?' · Bonus qualified':''}</p>
   ${r.signature?`<p>Finalized payment <a href="https://explorer.solana.com/tx/${encodeURIComponent(r.signature)}">View transaction</a></p>`:''}
   ${r.qualified&&!r.signature&&a.role==='buyer'?`<button class="secondary" data-quality-action="pay" data-id="${escape(a.id)}" data-run="${escape(r.id)}">Review and pay ${escape(a.price/1e6)} USDC</button>
    ${r.checkout?`<form data-quality-confirm data-id="${escape(a.id)}" data-run="${escape(r.id)}"><label>Submitted signature<input name="signature" required></label><button>Verify payment</button></form>`:''}`:''}
  </div>`).join('')}
 </article>`).join('')}`;
}

export function qualityApi(api){
 const round=(id,run)=>base+'/'+encodeURIComponent(id)+'/runs/'+encodeURIComponent(run);
 return {
  list:campaign=>api(base+'/campaign/'+encodeURIComponent(campaign)),
  propose:(campaign,form)=>api(base,{campaign,entry:form.get('entry'),minimum:Number(form.get('minimum')),
    price:Math.round(Number(form.get('price'))*1e6),cadence:Number(form.get('cadence')),rounds:Number(form.get('rounds'))}),
  accept:id=>api(base+'/'+encodeURIComponent(id)+'/accept',{consent:true}),
  cancel:id=>api(base+'/'+encodeURIComponent(id)+'/cancel',{}),
  checkout:(id,run,version)=>api(round(id,run)+'/checkout',{accept:true,version}),
  confirm:(id,run,signature)=>api(round(id,run)+'/confirm',{signature}),
 };
}
