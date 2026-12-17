const base='/api/license-exchange';

export function initLicenseExchange({api,requireIdentity,escape,identity,paymentWallet}){
  const panel=document.querySelector('#license-exchange');
  const form=panel.querySelector('[data-exchange-propose]');
  const list=panel.querySelector('[data-exchange-list]');
  const status=panel.querySelector('[data-exchange-status]');
  let generation=0;
  const button=(action,label)=>`<button type="button" class="secondary" data-exchange-action="${action}">${label}</button>`;

  async function refresh(){
    await requireIdentity();
    const wallet=identity(),current=generation;
    const [rows,licenses,settings]=await Promise.all([api(base),api('/api/my/licenses'),api(base+'/status')]);
    if(current!==generation)return;
    const selection=form.elements.license.value;
    form.elements.license.replaceChildren(new Option('Choose a license',''),
      ...licenses.map(license=>new Option(license.dataset,license.id)));
    form.elements.license.value=selection;
    list.innerHTML=rows.map(row=>`<article class="account-record" data-exchange-id="${escape(row.id)}">
      <h4>${escape(row.title)} · ${escape(row.state)}</h4>
      <p>${escape(Number(row.price)/1e6)} USDC · Contributor receives ${escape(row.share)}% of seller proceeds</p>
      <p>Buyer ${escape(row.buyer)} · Version ${escape(row.commitment)}</p>
      <details><summary>Original license terms</summary><p>${escape(row.terms)}</p></details>
      ${row.state==='proposed'&&row.contributor===wallet&&settings.enabled?button('approve','Approve transfer terms'):''}
      ${['proposed','approved'].includes(row.state)?button('cancel','Cancel offer'):''}
      ${['approved','prepared'].includes(row.state)&&row.buyer===wallet&&settings.enabled?button('pay','Review and pay'):''}
      ${row.state==='prepared'&&row.buyer===wallet?`<form data-exchange-confirm><label>Submitted signature<input name="signature" required></label><button>Verify payment</button></form>`:''}
      ${row.state==='settled'&&row.buyer===wallet?`<a href="/api/datasets/${encodeURIComponent(row.dataset)}/download">Download dataset</a>`:''}
      </article>`).join('');
    if(!rows.length)status.textContent='No transfers yet.';
  }

  async function run(control,action){
    const current=generation;
    if(control)control.disabled=true;
    status.textContent='';
    try{await action();}
    catch(error){if(current===generation)status.textContent=error.message;}
    finally{if(control)control.disabled=false;}
  }
  panel.querySelector('[data-exchange-load]').onclick=e=>void run(e.currentTarget,refresh);
  form.onsubmit=e=>{
    e.preventDefault();
    void run(e.submitter,async()=>{
      await requireIdentity();
      const data=new FormData(form);
      await api(base,{license:data.get('license'),buyer:data.get('buyer').trim(),
        price:Math.round(Number(data.get('price'))*1e6),contributorShare:Number(data.get('share'))});
      form.reset();
      await refresh();
    });
  };
  list.onclick=e=>{
    const control=e.target.closest('[data-exchange-action]');
    if(!control)return;
    const id=control.closest('[data-exchange-id]').dataset.exchangeId;
    const route=base+'/'+encodeURIComponent(id),action=control.dataset.exchangeAction;
    void run(control,async()=>{
      if(action==='pay'){
        const wallet=await paymentWallet(identity());
        const quote=await api(route+'/checkout',{accept:true,version:wallet.version});
        if(!quote.simulation)throw Error('Payment simulation did not pass.');
        if(!window.confirm('Sign this simulated USDC transfer? Your wallet will show the transaction.'))return;
        const signature=await wallet.send(quote.transaction);
        try{await api(route+'/confirm',{signature});}
        catch{await refresh();throw Error('Verify the submitted payment with signature '+signature);}
      }else{
        if(action==='approve'&&!window.confirm('Approve this transfer and the displayed payout terms?'))return;
        await api(route+'/'+action,action==='approve'?{consent:true}:{});
      }
      await refresh();
    });
  };
  list.onsubmit=e=>{
    if(!e.target.matches('[data-exchange-confirm]'))return;
    e.preventDefault();
    const id=e.target.closest('[data-exchange-id]').dataset.exchangeId;
    const signature=new FormData(e.target).get('signature').trim();
    void run(e.submitter,async()=>{await api(base+'/'+encodeURIComponent(id)+'/confirm',{signature});await refresh();});
  };
  document.addEventListener('loom-identity-change',()=>{
    generation++;
    form.reset();
    form.elements.license.replaceChildren(new Option('Load your exchanges first',''));
    list.replaceChildren();
    status.textContent='';
  });
}
