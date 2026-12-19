import {renderCorrectionBounties} from './correction-bounties.js';
export function initDataSubscriptions({panel,api,requireIdentity,identity,paymentWallet}) {
  const base='/api/data-subscriptions';
  const section=document.createElement('section');
  section.hidden=true;
  section.innerHTML=`<h3>Private Data Subscriptions and Refresh Grants</h3>
    <p>Offer passing revisions to an existing license holder. No additional payment is collected here.</p>
    <form data-offer>
      <label>Licensed root dataset ID<input name="root" required></label>
      <label>Buyer wallet<input name="buyer" required></label>
      <label>Access expires (local time)<input name="expires" type="datetime-local" required></label>
      <label>Minimum record count<input name="minRows" type="number" min="1" max="10000" value="1" required></label>
      <label>Timestamp field<input name="timestampField" maxlength="100" required></label>
      <label>Maximum row age (hours)<input name="maxAgeHours" type="number" min="1" max="8760" value="24" required></label>
      <label>Required fields and types, one per line<textarea name="fields" placeholder="sku:string&#10;quantity:number" required></textarea></label>
      <fieldset><legend>Confidential Data Refresh Grant (optional)</legend>
        <p>Set both values to share only the declared scalar fields in each retained snapshot.</p>
        <label>Minimum interval between releases (hours)<input name="intervalHours" type="number" min="1" max="720"></label>
        <label>Snapshot retention (days)<input name="retentionDays" type="number" min="1" max="365"></label>
      </fieldset>
      <label class="consent"><input name="consent" type="checkbox" required> Offer access to passing revisions under the root license restrictions</label>
      <button>Create subscription offer</button>
    </form>
    <form data-manage>
      <label>Subscription ID<input name="id" required></label>
      <label>Revision ID (for review and release)<input name="version"></label>
      <label class="consent"><input name="releaseConsent" type="checkbox"> Reserve this draft for subscription delivery and share it if it passes</label>
      <button value="view">View checks and downloads</button>
      <button value="accept">Accept offer</button>
      <button value="release">Check and release revision</button>
      <button value="stop">Stop subscription</button>
    </form>
    <button data-list type="button">My subscriptions</button>
    <p role="status" aria-live="polite"></p>
    <div data-results></div>
    <p><a href="/tools/private-data-subscriptions.md">Subscription and verification guide</a></p>`;
  panel.append(section);
  api(base+'/status').then(config=>{section.hidden=!config.enabled;}).catch(()=>{});
  const status=section.querySelector('[role=status]');
  const results=section.querySelector('[data-results]');
  const manage=section.querySelector('[data-manage]');
  let revision=0;
  function clear() {
    revision++;
    status.textContent='';
    results.replaceChildren();
  }
  async function run(button,fn) {
    clear();
    const current=revision;
    button.disabled=true;
    try {
      await requireIdentity();
      const wallet=identity();
      const render=await fn();
      if(render&&current===revision&&wallet===identity())render();
    } catch(error) {
      if(current===revision)status.textContent=error.message;
    } finally {
      button.disabled=false;
    }
  }
  function report(item) {
    const block=document.createElement('details');
    const label=document.createElement('summary');
    label.textContent=`${item.report.passed?'Passed':'Failed'} · ${item.report.version}`;
    const content=document.createElement('pre');
    content.textContent=JSON.stringify({report:item.report,attestation:item.attestation},null,2);
    block.append(label,content);
    if(item.download){
      const link=document.createElement('a');
      link.href=item.download;
      link.textContent=item.report.snapshot?'Download retained snapshot':'Download licensed revision';
      block.append(link);
    }
    results.append(block);
  }
  section.querySelector('[data-offer]').onsubmit=event=>{
    event.preventDefault();
    const values=new FormData(event.currentTarget);
    const fields=values.get('fields').split(/\r?\n/).map(line=>line.trim()).filter(Boolean).map(line=>{
      const split=line.lastIndexOf(':');
      return {name:line.slice(0,Math.max(split,0)).trim(),type:split<0?'':line.slice(split+1).trim()};
    });
    run(event.submitter,async()=>{
      const offer=await api(base,{root:values.get('root').trim(),buyer:values.get('buyer').trim(),
        expires:new Date(values.get('expires')).getTime(),consent:values.has('consent'),
        criteria:{minRows:Number(values.get('minRows')),timestampField:values.get('timestampField'),
          maxAgeHours:Number(values.get('maxAgeHours')),fields,
          ...(values.get('intervalHours')||values.get('retentionDays')?{refresh:{
            intervalHours:Number(values.get('intervalHours')),retentionDays:Number(values.get('retentionDays')),
          }}:{})}});
      return ()=>{
        manage.elements.namedItem('id').value=offer.id;
        status.textContent='Offer created. Share this ID privately with the buyer: '+offer.id;
      };
    });
  };
  section.querySelector('[data-list]').onclick=event=>run(event.currentTarget,async()=>{
    const {subscriptions}=await api(base);
    return ()=>{
      status.textContent=subscriptions.length?'Select a subscription to review.':'No subscriptions.';
      for(const item of subscriptions){
        const button=document.createElement('button');
        button.type='button';
        button.textContent=`${item.state} · ${item.id}`;
        button.onclick=()=>{
          manage.elements.namedItem('id').value=item.id;
          manage.requestSubmit(manage.querySelector('[value=view]'));
        };
        results.append(button);
      }
    };
  });
  manage.onsubmit=event=>{
    event.preventDefault();
    const values=new FormData(manage),action=event.submitter.value;
    const path=base+'/'+encodeURIComponent(values.get('id').trim());
    run(event.submitter,async()=>{
      if(action==='view'){
        const {subscription:s,releases}=await api(path+'/releases');
        const bounties=s.criteria.refresh?await api(path+'/correction-bounties'):[];
        return ()=>{
          status.textContent=`${s.state} · Expires ${new Date(s.expires).toLocaleString()} · Root ${s.root}`;
          const terms=document.createElement('pre');
          terms.textContent=JSON.stringify({criteria:s.criteria,license:s.terms},null,2);
          results.append(terms);
          releases.forEach(report);
          if(s.criteria.refresh)renderCorrectionBounties(results,{subscription:s,bounties,path,api,identity,paymentWallet,run});
        };
      }
      if(action==='release'){
        if(!values.has('releaseConsent'))throw Error('Approve subscription delivery before checking a revision.');
        const result=await api(path+'/releases',{version:values.get('version').trim(),consent:true});
        return ()=>{
          status.textContent=result.report.passed?'Passed. The buyer can download this revision.':'Failed. The revision remains private.';
          report(result);
        };
      }
      if(action==='accept'&&!confirm('Accept the reviewed criteria, expiry and root license restrictions?'))return null;
      if(action==='stop'&&!confirm('Stop this subscription and revoke future downloads?'))return null;
      await api(path+'/'+action,action==='accept'?{consent:true}:{});
      return ()=>{status.textContent=action==='accept'?'Subscription accepted.':'Subscription stopped.';};
    });
  };
  return {clear};
}
