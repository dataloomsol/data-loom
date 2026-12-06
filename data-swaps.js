const base='/api/data-swaps';
export function initDataSwaps({api,identity}) {
  const panel=document.querySelector('#private-data-swaps');
  const form=panel.querySelector('form');
  const results=panel.querySelector('[data-swaps]');
  const feedback=panel.querySelector('[role=status]');
  let generation=0;
  function add(parent,tag,value='') {
    const child=document.createElement(tag);
    child.textContent=value;
    parent.append(child);
    return child;
  }
  function pick(select,drafts) {
    const value=select.value;
    select.replaceChildren(new Option('Choose a private draft',''),...drafts.map(draft=>new Option(draft.title,draft.id)));
    if ([...select.options].some(option=>option.value===value)) select.value=value;
  }
  async function refresh() {
    const current=generation, wallet=identity();
    if (!wallet) return;
    const settings=await api(base+'/status');
    if (current!==generation || !settings.enabled) return;
    const [{swaps},datasets]=await Promise.all([api(base),api('/api/my/datasets')]);
    if (current!==generation) return;
    const drafts=datasets.filter(item=>item.state==='draft');
    panel.hidden=false;
    panel.querySelector('[data-terms]').textContent=settings.terms;
    pick(form.elements.dataset,drafts);
    results.replaceChildren();
    if (!swaps.length) add(results,'p','No private swaps for this wallet.');
    function action(card,title,run) {
      const button=add(card,'button',title);
      button.className='secondary';
      button.type='button';
      button.onclick=async()=>{
        button.disabled=true;
        try { await run(); if (current===generation) await refresh(); }
        catch(error){ if(current===generation)feedback.textContent=error.message; }
        finally {button.disabled=false;}
      };
    }
    for (const swap of swaps) {
      const path=base+'/'+swap.id;
      const requester=swap.requester===wallet;
      const card=add(results,'article');
      card.className='account-record';
      add(card,'h4',requester?'Sent invitation':'Received invitation');
      add(card,'p','Minimum new IDs for you: '+(requester?swap.rules.minForRequester:swap.rules.minForPartner)+
        ' · Minimum for them: '+(requester?swap.rules.minForPartner:swap.rules.minForRequester));
      add(card,'p','Match field: '+swap.rules.identifier+' · Access: '+swap.rules.days+' days');
      if (swap.closed || (swap.accessUntil??swap.reviewUntil)<=Date.now()) {
        add(card,'p',swap.closed?'Closed':'Expired');
        continue;
      }
      if (swap.report) {
        add(card,'p','Your coverage: '+((requester?swap.report.requesterThresholdMet:swap.report.partnerThresholdMet)?'Passed':'Below threshold'));
        add(card,'p','Their coverage: '+((requester?swap.report.partnerThresholdMet:swap.report.requesterThresholdMet)?'Passed':'Below threshold'));
        add(card,'a','View attested report ↗').href=path+'/receipt';
      }
      if (swap.accessUntil) {
        add(card,'p','Access until '+new Date(swap.accessUntil).toLocaleString());
        add(card,'a','Download new rows ↗').href=path+'/download';
        continue;
      }
      if (!swap.datasetB) {
        if (requester) add(card,'p','Waiting for your partner to select a version.');
        else {
          const select=add(add(card,'label','Private draft to compare'),'select');
          pick(select,drafts);
          action(card,'Agree to private comparison',async()=>{
            if (!select.value) throw Error('Choose a private draft first.');
            await api(path+'/join',{dataset:select.value,consent:true});
          });
        }
      } else if (!swap.report) action(card,'Check both datasets privately',()=>api(path+'/check',{consent:true}));
      else if (swap.report.requesterThresholdMet && swap.report.partnerThresholdMet) {
        if (requester?swap.approvedA:swap.approvedB) add(card,'p','Waiting for the other contributor’s approval.');
        else action(card,'Approve exchange',async()=>{
          if (window.confirm('Give the other contributor time-limited access to new rows under the displayed terms?')) {
            await api(path+'/approve',{consent:true});
          }
        });
      }
      action(card,'Close invitation',()=>api(path+'/close',{consent:true}));
    }
  }
  document.addEventListener('loom-identity-change',()=>{
    const current=++generation;
    panel.hidden=true;
    form.reset();
    feedback.textContent='';
    results.replaceChildren();
    void refresh().catch(error=>{if(current===generation)feedback.textContent=error.message;});
  });
  panel.querySelector('[data-refresh]').onclick=()=>refresh().catch(error=>{feedback.textContent=error.message;});
  form.onsubmit=async event=>{
    event.preventDefault();
    const current=generation;
    const button=form.querySelector('button');
    button.disabled=true;
    try {
      const {partner,dataset,identifier,minForRequester,minForPartner,days}=Object.fromEntries(new FormData(form));
      await api(base,{partner:partner.trim(),dataset,identifier,minForRequester:Number(minForRequester),
        minForPartner:Number(minForPartner),days:Number(days),consent:true});
      if (current!==generation) return;
      form.reset();
      feedback.textContent='Invitation sent. Your partner can review it under Account.';
      await refresh();
    } catch(error){if(current===generation)feedback.textContent=error.message;}
    finally{button.disabled=false;}
  };
}
