const base = '/api/improvement-bonuses';
export function initImprovementBonuses({api, identity, paymentWallet}) {
  const panel = document.querySelector('#improvement-bonuses');
  const form = panel.querySelector('form');
  const list = panel.querySelector('[data-bonuses]');
  const feedback = panel.querySelector('[role=status]');
  let generation = 0;

  function add(parent, tag, text = '') {
    const child = document.createElement(tag);
    child.textContent = text;
    parent.append(child);
    return child;
  }
  async function refresh() {
    const current = generation;
    const wallet = identity();
    if (!wallet) return;
    const status = await api(base + '/status');
    if (current !== generation || !status.enabled) return;
    const [{bonuses}, drafts] = await Promise.all([api(base),api('/api/my/datasets')]);
    if (current !== generation) return;
    panel.hidden = false;
    for (const field of [form.elements.benchmark,form.elements.baseline]) {
      const value = field.value;
      field.replaceChildren(new Option('Choose a private draft',''),
        ...drafts.filter(item=>item.state==='draft').map(item=>new Option(item.title,item.id)));
      field.value = [...field.options].some(option=>option.value===value) ? value : '';
    }
    list.replaceChildren();
    if (!bonuses.length) add(list,'p','No bonus agreements yet.');
    function action(parent, title, run) {
      const button=add(parent,'button',title);
      button.type='button';
      button.className='secondary';
      button.onclick=async()=>{
        button.disabled=true;
        try { await run(); if(current===generation)await refresh(); }
        catch(error){ if(current===generation)feedback.textContent=error.message; }
        finally { button.disabled=false; }
      };
    }
    for (const bonus of bonuses) {
      const card=add(list,'article');
      card.className='account-record';
      const buyer=bonus.buyer===wallet;
      const path=base+'/'+bonus.study;
      add(card,'h4',bonus.price/1e6+' USDC · minimum '+bonus.threshold+' points');
      add(card,'p','Holdout '+bonus.benchmark+' · Baseline '+bonus.baseline);
      add(card,'p','Candidate '+bonus.candidate);
      if (bonus.result) add(card,'p',(bonus.result.qualified?'Qualified':'Threshold not met')+' · rounded change '+bonus.result.delta+' points');
      else add(card,'p',bonus.accepted?'Ready to evaluate':'Awaiting contributor acceptance');
      if (!buyer && !bonus.accepted) action(card,'Accept bonus and permit this evaluation',async()=>{
        await api(path+'/accept',{consent:true});
      });
      if (buyer && bonus.accepted && !bonus.result) action(card,'Run confidential comparison',async()=>{
        await api('/api/data-ablation/studies/'+bonus.study+'/run',{});
      });
      if (buyer && status.payments && bonus.result?.qualified && !bonus.signature) {
        action(card,bonus.hasCheckout?'Resume the same payment':'Review and pay the bonus',async()=>{
          if (!window.confirm('Pay '+bonus.price/1e6+' USDC on Solana? The contributor receives 70% and Data Loom receives 30%. Network fees are separate.')) return;
          const signer=await paymentWallet(wallet);
          if (current!==generation) return;
          const quote=await api(path+'/checkout',{accept:true,version:signer.version});
          if (!quote.simulation) throw Error('Payment simulation was not confirmed.');
          const signature=await signer.send(quote.transaction);
          if (current!==generation) return;
          feedback.textContent='Payment submitted. Keep this signature to verify it again: '+signature;
          await api(path+'/confirm',{signature});
          feedback.textContent='Bonus payment verified.';
        });
        if (bonus.hasCheckout) {
          const input=add(add(card,'label','Submitted signature'),'input');
          action(card,'Verify finalized payment',async()=>{await api(path+'/confirm',{signature:input.value.trim()});});
        }
      }
      if (bonus.signature) {
        const link=add(card,'a','View finalized bonus payment ↗');
        link.href='https://explorer.solana.com/tx/'+encodeURIComponent(bonus.signature);
      }
    }
  }
  document.addEventListener('loom-identity-change',()=>{
    const current=++generation;
    panel.hidden=true;
    form.reset();
    list.replaceChildren();
    feedback.textContent='';
    void refresh().catch(error=>{if(current===generation)feedback.textContent=error.message;});
  });
  panel.querySelector('[data-refresh]').onclick=()=>refresh().catch(error=>{feedback.textContent=error.message;});
  form.onsubmit=async event=>{
    event.preventDefault();
    const current=generation;
    const button=form.querySelector('button');
    button.disabled=true;
    try {
      const {benchmark,baseline,candidate,threshold,price}=Object.fromEntries(new FormData(form));
      await api(base,{benchmark,baseline,candidate:candidate.trim(),threshold:Number(threshold),
        price:Math.round(Number(price)*1e6),consent:true});
      if(current!==generation)return;
      form.reset();
      feedback.textContent='Bonus proposed. The contributor can review it in Account.';
      await refresh();
    } catch(error){if(current===generation)feedback.textContent=error.message;}
    finally{button.disabled=false;}
  };
}
