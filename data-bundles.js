const base='/api/data-bundles';

export function initDataBundles({api,requireIdentity,escape,identity,paymentWallet}){
  const panel=document.querySelector('#data-bundles');
  const status=panel.querySelector('[data-bundles-status]');
  const list=panel.querySelector('[data-bundles-list]');
  const form=panel.querySelector('[data-bundles-create]');
  let offers=[], generation=0;

  const button=(action,label)=>`<button class="secondary" type="button" data-bundle-action="${action}">${label}</button>`;
  async function refresh(){
    const current=generation;
    await requireIdentity();
    const [settings,rows]=await Promise.all([api(base+'/status'),api(base)]);
    if(current!==generation)return;
    offers=rows;
    status.textContent=settings.enabled?'':'Confidential coverage is unavailable.';
    list.innerHTML=rows.map(b=>{
      const {offer,order}=b;
      return `<article class="account-record" data-bundle-id="${escape(b.id)}">
        <h4>${escape(offer.title)}</h4><p>${escape(offer.price/1e6)} USDC · ${escape(offer.minRecords)} records · ${escape(offer.minCategories)} qualifying categories</p>
        ${b.sources?`<ul>${b.sources.map(s=>`<li>${escape(s.dataset)} · ${escape(s.weight)}% of contributor share · ${s.approved?'Approved':'Awaiting approval'}</li>`).join('')}</ul>`:''}
        ${b.contributor&&!b.ownApproval&&!b.withdrawn?button('approve','Approve bundle terms'):''}
        ${b.creator&&!b.ready&&!b.withdrawn?button('evaluate','Verify combined coverage'):''}
        ${(b.creator||b.contributor)&&!b.withdrawn?button('withdraw','Withdraw offer'):''}
        ${b.ready?button('coverage','Check coverage proof'):''}
        ${b.ready&&!b.contributor&&!order?.signature&&settings.payments?button('pay','Review and pay'):''}
        ${order?.signature?button('result','Open purchased report'):''}
        ${order&&!order.signature?`<form data-bundle-confirm><label>Solana payment signature<input name="signature" required></label><button>Verify payment</button></form>`:''}
        <pre data-bundle-output hidden></pre>
      </article>`;
    }).join('');
    if(!rows.length&&settings.enabled)status.textContent='No bundle offers yet.';
  }

  async function run(control,action){
    if(control)control.disabled=true;
    const current=generation;
    status.textContent='';
    try{await action();}
    catch(error){if(current===generation)status.textContent=error.message;}
    finally{if(control)control.disabled=false;}
  }
  panel.querySelector('[data-bundles-refresh]').onclick=e=>void run(e.currentTarget,refresh);
  form.onsubmit=e=>{
    e.preventDefault();
    void run(e.submitter,async()=>{
      await requireIdentity();
      const data=new FormData(form);
      const sources=[1,2,3].map(i=>({dataset:data.get('dataset'+i).trim(),weight:Number(data.get('weight'+i))}))
        .filter(s=>s.dataset||s.weight);
      await api(base,{title:data.get('title'),field:data.get('field'),minRecords:Number(data.get('minRecords')),
        minCategories:Number(data.get('minCategories')),price:Math.round(Number(data.get('price'))*1e6),sources});
      form.reset();
      await refresh();
    });
  };
  list.onclick=e=>{
    const control=e.target.closest('[data-bundle-action]');
    if(!control)return;
    const card=control.closest('[data-bundle-id]');
    const offer=offers.find(row=>row.id===card.dataset.bundleId);
    const route=base+'/'+encodeURIComponent(offer.id);
    const action=control.dataset.bundleAction;
    void run(control,async()=>{
      if(action==='coverage'||action==='result'){
        const report=action==='coverage'?await api(route+'/coverage'):await api(base+'/orders/'+encodeURIComponent(offer.order.id));
        const output=card.querySelector('[data-bundle-output]');
        output.textContent=JSON.stringify(report,null,2);
        output.hidden=false;
        return;
      }
      if(action==='pay'){
        const wallet=await paymentWallet(identity());
        const quote=await api(route+'/checkout',{accept:true,version:wallet.version});
        if(!quote.paid){
          if(!quote.simulation)throw Error('Payment simulation did not pass.');
          const signature=await wallet.send(quote.transaction);
          try{await api(base+'/orders/'+encodeURIComponent(quote.id)+'/confirm',{signature});}
          catch{await refresh();throw Error('Verify the submitted payment with signature '+signature);}
        }
      }else{
        if(action==='approve'&&!window.confirm('Approve this dataset version, coverage terms, and payout share?'))return;
        await api(route+'/'+action,action==='approve'?{consent:true}:{});
      }
      await refresh();
    });
  };
  list.onsubmit=e=>{
    if(!e.target.matches('[data-bundle-confirm]'))return;
    e.preventDefault();
    const offer=offers.find(row=>row.id===e.target.closest('[data-bundle-id]').dataset.bundleId);
    const signature=new FormData(e.target).get('signature').trim();
    void run(e.submitter,async()=>{
      await api(base+'/orders/'+encodeURIComponent(offer.order.id)+'/confirm',{signature});
      await refresh();
    });
  };
  document.addEventListener('loom-identity-change',()=>{
    generation++;
    offers=[];
    list.replaceChildren();
    form.reset();
    status.textContent='';
  });
}
