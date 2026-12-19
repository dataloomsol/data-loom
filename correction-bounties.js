export function renderCorrectionBounties(parent,{subscription,bounties,path,api,identity,paymentWallet,run}){
  function add(host,tag,text){
    const element=document.createElement(tag);
    if(text)element.textContent=text;
    host.append(element);
    return element;
  }
  const section=add(parent,'section');
  add(section,'h4','Private Data Correction Bounties');
  function form(host,fields,label,action){
    const node=add(host,'form');
    for(const [name,caption,type] of fields){
      const input=add(add(node,'label',caption),'input');
      input.name=name;
      input.type=type||'text';
      input.required=true;
      if(type==='number'){input.min='0.01';input.max='1000';input.step='0.000001';}
    }
    const button=add(node,'button',label);
    node.onsubmit=event=>{
      event.preventDefault();
      const data=Object.fromEntries(new FormData(node));
      void run(button,async()=>{
        const render=await action(data);
        return render??(()=>add(parent,'p','Done. Reopen the subscription to refresh its bounties.'));
      });
    };
  }
  const buyer=identity()===subscription.buyer;
  const base=path+'/correction-bounties';
  if(buyer&&subscription.state==='active'){
    add(section,'p','Use fields included in the snapshot. Enter the row key and corrected value as JSON, such as "SKU-123" or 42.');
    form(section,[['original','Affected snapshot ID'],['keyField','Unique key field'],['key','Row key (JSON)'],
      ['field','Field to correct'],['expected','Expected value (JSON)'],['price','Reward (USDC)','number']],'Post bounty',
    data=>api(base,{...data,key:JSON.parse(data.key),expected:JSON.parse(data.expected),price:Math.round(Number(data.price)*1e6)}).then(()=>null));
  }
  for(const bounty of bounties){
    const card=add(section,'article');
    const route=base+'/'+encodeURIComponent(bounty.id);
    add(card,'p',`${Number(bounty.price)/1e6} USDC · ${bounty.signature?'Paid':bounty.receipt?'Correction verified':'Awaiting correction'}`);
    add(card,'pre',JSON.stringify({affectedSnapshot:bounty.original,...bounty.issue},null,2));
    if(bounty.receipt){
      const details=add(card,'details');
      add(details,'summary','View correction receipt');
      add(details,'pre',JSON.stringify(bounty.receipt,null,2));
    }
    if(!buyer&&!bounty.receipt&&subscription.state==='active'){
      form(card,[['corrected','Passing corrected snapshot ID']],'Verify correction',
        data=>api(route+'/verify',data).then(receipt=>()=>add(parent,'pre',JSON.stringify(receipt,null,2))));
    }
    if(buyer&&bounty.receipt&&!bounty.signature){
      const pay=add(card,'button','Review and pay reward');
      pay.type='button';
      pay.onclick=()=>{
        if(!confirm(`Review payment of ${Number(bounty.price)/1e6} USDC on Solana? The contributor receives 70% and Data Loom receives 30%.`))return;
        void run(pay,async()=>{
          const wallet=await paymentWallet(identity());
          const quote=await api(route+'/checkout',{accept:true,version:wallet.version});
          if(!quote.simulation)throw Error('Payment simulation did not pass.');
          const signature=await wallet.send(quote.transaction);
          try{await api(route+'/confirm',{signature});}
          catch{throw Error('Payment submitted. Verify this signature after finalization: '+signature);}
          return ()=>add(parent,'p','Bounty payment verified.');
        });
      };
      form(card,[['signature','Submitted payment signature']],'Verify payment',data=>api(route+'/confirm',data).then(()=>null));
    }
  }
}
