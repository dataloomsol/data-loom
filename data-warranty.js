export function initDataWarranty({api, identity}){
  const panel=document.querySelector('#data-warranty');
  const form=panel.querySelector('form');
  const list=panel.querySelector('[data-warranty-orders]');
  const feedback=panel.querySelector('[role=status]');
  const base='/api/data-warranty';
  let generation=0;

  async function refresh(){
    const current=++generation;
    panel.hidden=true;
    list.replaceChildren();
    if(!identity())return;
    const status=await api(base+'/status').catch(()=>null);
    if(current!==generation||!status?.enabled)return;
    panel.hidden=false;
    const data=await api(base).catch(()=>null);
    if(current!==generation||!data)return;
    for(const order of data.orders){
      const item=document.createElement('p');
      item.textContent='Order '+order.id+' · '+order.policy.minimumBps/100+'% '+order.policy.field+' coverage';
      if(order.passed!==null){
        item.append(order.passed?' · Passed':' · Shortfall · '+Number(order.amount)/1e6+' USDC credit'+(order.redeemed_order?' applied':' available'));
      }else{
        const button=document.createElement('button');
        button.type='button';button.textContent='Check warranty';
        button.onclick=async()=>{
          if(current!==generation)return;
          button.disabled=true;
          try{await api(base+'/'+order.id+'/claim',{});if(current===generation)await refresh();}
          catch(error){if(current===generation)feedback.textContent=error.message;}
          finally{button.disabled=false;}
        };
        item.append(' ',button);
      }
      if(order.redeemed_order && Number(order.amount)>0){
        const button=document.createElement('button');
        button.type='button';button.textContent='Recover abandoned checkout credit';
        button.onclick=async()=>{
          if(current!==generation)return;
          button.disabled=true;
          try{await api(base+'/'+order.id+'/recover-credit',{});if(current===generation)await refresh();}
          catch(error){if(current===generation)feedback.textContent=error.message;}
          finally{button.disabled=false;}
        };
        item.append(' ',button);
      }
      list.append(item);
    }
  }
  document.addEventListener('loom-identity-change',()=>{form.reset();feedback.textContent='';void refresh();});
  form.onsubmit=async event=>{
    event.preventDefault();
    if(!identity()||panel.hidden)return;
    const current=generation;
    const values=new FormData(form);
    event.submitter.disabled=true;
    try{
      await api(base+'/offers',{dataset:values.get('dataset').trim(),field:values.get('field').trim(),
        allowed:values.get('allowed').split('\n').map(label=>label.trim()).filter(Boolean),
        minimumBps:Math.round(Number(values.get('threshold'))*100),credit:Math.round(Number(values.get('credit'))*1e6),
        claimDays:Number(values.get('days')),consent:true});
      if(current===generation)feedback.textContent='Warranty saved for future standard checkouts.';
    }catch(error){if(current===generation)feedback.textContent=error.message;}
    finally{event.submitter.disabled=false;}
  };
}
