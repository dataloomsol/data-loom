export function initConfidentialResults({api,identity}){
  const panel=document.querySelector('#confidential-results');
  if(!panel)return;
  const form=panel.querySelector('form');
  const list=panel.querySelector('[data-result-plans]');
  const note=panel.querySelector('[role=status]');
  const base='/api/confidential-results';
  let generation=0;

  async function action(work,reload=true){
    try{
      await work();
      if(reload)await refresh();
    }catch(error){
      note.textContent=error.message;
    }
  }

  function button(label,handler){
    const control=document.createElement('button');
    control.type='button';
    control.textContent=label;
    control.onclick=handler;
    return control;
  }

  function sourceControls(card,plan,route){
    const approval=document.createElement('form');
    const versionLabel=document.createElement('label');
    versionLabel.textContent='Private draft version ID';
    const version=document.createElement('input');
    version.value=plan.version||'';
    version.required=true;
    version.maxLength=36;
    versionLabel.append(version);
    approval.append(versionLabel);
    for(const [name,label] of [['stockoutRisk','Stockout risk'],['inventoryHealth','Out-of-stock band']]){
      const field=document.createElement('input');
      field.type='checkbox';
      field.name='fields';
      field.value=name;
      field.checked=plan.fields.includes(name);
      const wrapper=document.createElement('label');
      wrapper.className='consent';
      wrapper.append(field,label);
      approval.append(wrapper);
    }
    const save=document.createElement('button');
    save.type='submit';
    save.textContent='Approve snapshot and fields';
    approval.append(save);
    approval.onsubmit=event=>{
      event.preventDefault();
      const fields=new FormData(approval).getAll('fields');
      if(!fields.length){note.textContent='Select at least one result field.';return;}
      void action(()=>api(route+'/grant',{version:version.value.trim(),fields,consent:true},'PUT'));
    };
    card.append(approval);
    if(plan.version)card.append(button('Revoke approval',()=>action(()=>api(route+'/grant',undefined,'DELETE'))));
  }

  async function refresh(){
    const request=++generation,wallet=identity();
    panel.hidden=true;
    list.replaceChildren();
    note.textContent='';
    if(!wallet||!(await api(base+'/status')).enabled)return;
    const {plans}=await api(base);
    if(request!==generation||wallet!==identity())return;
    panel.hidden=false;
    for(const plan of plans){
      const card=document.createElement('article');
      const title=document.createElement('h4');
      title.textContent=plan.title;
      const details=document.createElement('p');
      const active=plan.active&&Number(plan.expires)>Date.now();
      details.textContent=active?`Buyer ${plan.buyer} · ${plan.cadence} · Expires ${new Date(Number(plan.expires)).toLocaleDateString()}`:'Closed';
      card.append(title,details);
      const route=base+'/'+plan.id;
      if(active&&wallet===plan.buyer){
        const output=document.createElement('pre');
        card.append(button('Load latest result and receipt',()=>action(async()=>{
          const {report,attestation}=await api(route+'/latest');
          if(request===generation)output.textContent=JSON.stringify({report,attestation},null,2);
        },false)),button('End subscription',()=>action(()=>api(route,undefined,'DELETE'))),output);
      }else if(active){
        sourceControls(card,plan,route);
      }
      list.append(card);
    }
  }

  form.onsubmit=event=>{
    event.preventDefault();
    const data=new FormData(form);
    void action(async()=>{
      await api(base,{title:data.get('title'),suppliers:data.get('suppliers').trim().split(/\s+/),
        cadence:data.get('cadence'),expires:Date.now()+Number(data.get('days'))*86400000,consent:true});
      form.reset();
    });
  };
  const sync=()=>void refresh().catch(()=>{panel.hidden=true;});
  document.addEventListener('loom-identity-change',sync);
  sync();
}
