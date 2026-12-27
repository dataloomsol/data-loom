export function initConfidentialReconciliation({api,identity}){
  const base='/api/confidential-reconciliation';
  const panel=document.getElementById('confidential-reconciliation');
  const form=panel.querySelector('form');
  const rooms=panel.querySelector('[data-reconciliation-rooms]');
  const status=panel.querySelector('[role=status]');
  let generation=0;

  async function refresh(){
    const current=++generation;
    const wallet=identity();
    panel.hidden=true;
    rooms.replaceChildren();
    if(!wallet) return;
    const state=await api(base+'/status').catch(()=>null);
    if(current!==generation||!state?.enabled) return;
    panel.hidden=false;
    const data=await api(base).catch(()=>null);
    if(current!==generation||!data) return;
    for(const room of data.rooms){
      const card=document.createElement('article');
      const summary=document.createElement('pre');
      summary.textContent=JSON.stringify({...room.agreement,state:room.state,digest:room.digest},null,2);
      card.append(summary);
      if(room.result){
        const result=document.createElement('pre');
        result.textContent=JSON.stringify(room.result,null,2);
        card.append(result);
      }
      function action(label,path,body){
        const button=document.createElement('button');
        button.type='button';
        button.textContent=label;
        button.onclick=async()=>{
          if(identity()!==wallet||current!==generation) return;
          button.disabled=true;
          try{
            await api(base+'/'+room.id+'/'+path,body);
            if(current===generation) await refresh();
          } catch(error){
            if(current===generation) status.textContent=error.message;
          } finally{button.disabled=false;}
        };
        card.append(button);
      }
      const pending=room.agreement.expires>Date.now();
      if(room.state==='proposed'&&pending&&room.agreement.sources[1].owner===wallet)
        action('Approve agreement and disclosure','approve',{digest:room.digest,consent:true});
      if(room.state==='approved'&&pending) action('Run reconciliation','run',{});
      if(['proposed','approved'].includes(room.state)) action('Cancel agreement','cancel',{});
      rooms.append(card);
    }
  }

  document.addEventListener('loom-identity-change',()=>{
    form.reset();
    status.textContent='';
    void refresh();
  });
  form.onsubmit=async event=>{
    event.preventDefault();
    if(!identity()||panel.hidden) return;
    const current=generation;
    const button=form.querySelector('button');
    if(button.disabled) return;
    button.disabled=true;
    try{
      const values=new FormData(form);
      await api(base,{partner:values.get('partner').trim(),leftDataset:values.get('leftDataset').trim(),
        rightDataset:values.get('rightDataset').trim(),disclosure:values.get('disclosure'),consent:true});
      if(current!==generation) return;
      form.reset();
      status.textContent='Proposal sent. Waiting for partner approval.';
      await refresh();
    } catch(error){
      if(current===generation) status.textContent=error.message;
    } finally{button.disabled=false;}
  };
}
