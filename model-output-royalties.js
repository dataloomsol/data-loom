const base='/api/model-output-royalties';
const money=value=>(Number(value)/1e6).toLocaleString(undefined,{maximumFractionDigits:6})+' USDC';

export function initModelOutputRoyalties({api,identity,paymentWallet}){
  const panel=document.querySelector('#model-output-royalties');
  const create=panel.querySelector('[data-model-product]');
  const purchase=panel.querySelector('[data-model-purchase]');
  const status=panel.querySelector('[role=status]');
  const list=panel.querySelector('[data-model-list]');
  const result=panel.querySelector('pre');
  let generation=0;

  function append(parent,tag,text){
    const el=document.createElement(tag);
    el.textContent=text;
    parent.append(el);
    return el;
  }
  function action(parent,label,run){
    const button=append(parent,'button',label);
    button.className='secondary';
    button.type='button';
    button.onclick=()=>runAction(button,run);
  }
  async function runAction(button,run){
    const wallet=identity();
    button.disabled=true;
    try{await run();}
    catch(error){if(identity()===wallet) status.textContent=error.message;}
    finally{button.disabled=false;}
  }
  async function render(){
    const current=++generation;
    const wallet=identity();
    panel.hidden=!wallet;
    list.replaceChildren();
    if(!wallet) return;
    const [availability,data]=await Promise.all([api(base+'/status'),api(base)]);
    if(current!==generation) return;
    panel.querySelector('[data-model-terms]').textContent=availability.terms;
    purchase.hidden=!availability.enabled;
    panel.querySelector('[data-model-availability]').textContent=availability.enabled
      ? 'Confidential output sales are available.'
      : 'New output sales require verified confidential inference and payments.';
    for(const product of data.products){
      const card=append(list,'article','');
      card.className='account-record';
      append(card,'h4',product.title);
      append(card,'p','Product ID '+product.id+' · '+money(product.price)+' per answer');
      for(const source of product.sources) append(card,'p',source.dataset+' · '+source.basisPoints/100+'% · '+(source.approved?'Approved':'Awaiting approval'));
    }
    for(const grant of data.grants){
      const card=append(list,'article','');
      card.className='account-record';
      append(card,'h4','Source authorization · '+grant.title);
      append(card,'p','Operator '+grant.operator+' · Dataset '+grant.dataset+' · Version '+grant.commitment);
      append(card,'p',grant.basisPoints/100+'% of each '+money(grant.price)+' sale');
      action(card,grant.approved?'Revoke future authorization':'Authorize this version',async()=>{
        const approve=!grant.approved;
        if(!window.confirm(approve?'Allow this product to use this version in confidential inference for paid answers?':'Revoke this product’s access for future checkouts? Existing payment transactions may still settle.')) return;
        await api(base+'/'+grant.product+'/sources/'+grant.dataset,{approve});
        await render();
      });
    }
    for(const payout of data.earnings){
      const row=append(list,'p','Royalty received · '+money(payout.amount)+' · '+payout.dataset+' ');
      const link=append(row,'a','View payment');
      link.href='https://explorer.solana.com/tx/'+encodeURIComponent(payout.signature);
      link.target='_blank';
      link.rel='noopener noreferrer';
    }
    for(const order of data.orders){
      const card=append(list,'article','');
      card.className='account-record';
      append(card,'h4','Output order · '+order.id);
      append(card,'p',money(order.price)+' · '+order.state);
      const path=base+'/orders/'+order.id;
      if(order.state==='paid'){
        action(card,'Open answer and usage receipt',async()=>{
          const paid=await api(path);
          if(identity()===wallet) result.textContent=paid.answer+'\n\n'+JSON.stringify({
            usage:paid.usage,commitment:paid.commitment,verificationSalt:paid.verificationSalt,
            evidence:paid.evidence,signature:paid.signature
          },null,2);
        });
        continue;
      }
      if(availability.enabled) action(card,'Review royalty split and pay',async()=>{
        const signer=await paymentWallet(wallet);
        const quote=await api(path+'/checkout',{version:signer.version,accept:true});
        if(!quote.simulation) throw Error('Payment simulation was not confirmed.');
        const summary=quote.summary;
        const splits=summary.royalties.map(item=>item.recipient+' receives '+money(item.amount));
        if(!window.confirm([
          'Pay '+money(summary.price)+' on Solana mainnet, plus applicable network costs?',
          'Operator receives '+money(summary.sellerAmount),
          'Data Loom receives '+money(summary.platformAmount),
          ...splits
        ].join('\n'))) {await render();return;}
        const signature=await signer.send(quote.transaction);
        status.textContent='Transaction submitted. Signature '+signature;
        try{await api(path+'/confirm',{signature});}
        finally{await render();}
      });
      if(order.state==='checkout'){
        const input=append(append(card,'label','Submitted transaction signature'),'input','');
        action(card,'Verify submitted payment',async()=>{
          await api(path+'/confirm',{signature:input.value.trim()});
          await render();
        });
      }
    }
  }
  action(panel.querySelector('[data-model-refresh]'),'Refresh products and royalties',render);
  create.onsubmit=event=>{
    event.preventDefault();
    void runAction(event.submitter,async()=>{
      const fields=Object.fromEntries(new FormData(create));
      const saved=await api(base,{title:fields.title,price:Math.round(Number(fields.price)*1e6),
        sources:JSON.parse(fields.sources),consent:true});
      create.reset();
      status.textContent='Product ID '+saved.id+'. Share it after all source owners approve.';
      await render();
    });
  };
  purchase.onsubmit=event=>{
    event.preventDefault();
    void runAction(event.submitter,async()=>{
      const fields=Object.fromEntries(new FormData(purchase));
      const path=base+'/products/'+encodeURIComponent(fields.product.trim());
      const product=await api(path);
      if(!window.confirm('Prepare an answer from '+product.title+' for '+money(product.price)+'? You can review payment afterward.')) return;
      status.textContent='Preparing a verified confidential answer.';
      await api(path+'/orders',{question:fields.question,consent:true});
      purchase.reset();
      status.textContent='Verified answer prepared. Review its order below.';
      await render();
    });
  };
  document.addEventListener('loom-identity-change',()=>{
    status.textContent='';
    result.textContent='';
    create.reset();
    purchase.reset();
    void render().catch(error=>{status.textContent=error.message;});
  });
}
