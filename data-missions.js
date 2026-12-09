const base='/api/data-missions';
export function initDataMissions({api,identity,reviewPurchase}) {
  const panel=document.querySelector('#data-missions');
  const create=panel.querySelector('[data-create]');
  const optIn=panel.querySelector('[data-opt-in]');
  const results=panel.querySelector('[data-results]');
  const feedback=panel.querySelector('[role=status]');
  const key=panel.querySelector('[data-key]');
  const board=panel.querySelector('[data-demand-board]');
  let generation=0;
  function add(parent,tag,text='') {
    const item=document.createElement(tag);
    item.textContent=text;
    parent.append(item);
    return item;
  }
  function select(field,datasets) {
    const previous=field.value;
    field.replaceChildren(new Option('Choose a version',''),...datasets.map(row=>new Option(row.title,row.id)));
    if([...field.options].some(option=>option.value===previous))field.value=previous;
  }
  async function refresh(){
    const current=generation;
    if(!identity())return;
    const status=await api(base+'/status');
    if(current!==generation||!status.enabled)return;
    const [{missions,policies},datasets,demand]=await Promise.all([api(base),api('/api/my/datasets'),
      api('/api/data-demand').catch(()=>null)]);
    const signal=demand?.enabled?await api('/api/data-demand/signal').catch(()=>null):null;
    if(current!==generation)return;
    panel.hidden=false;
    optIn.elements.allowGapOrders.closest('label').hidden=!status.gapOrders;
    select(create.elements.baseline,datasets.filter(row=>row.state==='draft'));
    select(optIn.elements.dataset,datasets.filter(row=>row.state==='published'));
    results.replaceChildren();
    board.hidden=!demand?.enabled;
    if(demand?.enabled){
      const format=new Intl.DateTimeFormat(undefined,{dateStyle:'medium',timeZone:'UTC'});
      board.querySelector('[data-demand-period]').textContent='Week of '+format.format(demand.period)+' UTC. Categories appear after at least '+demand.minimumWallets+' wallets opt in.';
      const items=board.querySelector('[data-demand-results]');
      items.replaceChildren();
      if(demand.demand.length)for(const category of demand.demand)add(items,'li',category.label);
      else add(items,'li','No categories met the publication threshold last week.');
      const label=demand.categories.find(item=>item.id===signal?.category)?.label;
      board.querySelector('[data-demand-mine]').textContent=label?'Your pending signal: '+label:'';
      const withdraw=board.querySelector('[data-demand-withdraw]');
      withdraw.hidden=!label;
      withdraw.onclick=async()=>{
        withdraw.disabled=true;
        try{await api('/api/data-demand/signal',undefined,'DELETE');if(current===generation)await refresh();}
        catch(error){if(current===generation)feedback.textContent=error.message;}
        finally{withdraw.disabled=false;}
      };
    }

    const action=(parent,title,run)=>{
      const button=add(parent,'button',title);
      button.type='button';
      button.className='secondary';
      button.onclick=async()=>{
        button.disabled=true;
        try{await run();if(current===generation)await refresh();}
        catch(error){if(current===generation)feedback.textContent=error.message;}
        finally{button.disabled=false;}
      };
    };
    if(policies.length)add(results,'h4','Opted-in listings');
    for(const policy of policies){
      const row=add(results,'p',datasets.find(item=>item.id===policy.dataset)?.title||policy.dataset);
      action(row,'Disable mission checks',()=>api(base+'/policies/'+policy.dataset,undefined,'DELETE'));
    }
    if(!missions.length)add(results,'p','No missions for this wallet.');
    for(const mission of missions){
      const card=add(results,'article');
      card.className='account-record';
      const path=base+'/'+mission.id;
      const active=!mission.revoked&&mission.expires>Date.now();
      add(card,'h4',mission.spec.category+' · at least '+mission.spec.minimum+' new IDs');
      add(card,'p','Budget '+(mission.spec.budget/1e6).toFixed(2)+' USDC · '+(mission.revoked?'Revoked':active?'Active':'Expired'));
      if(mission.report){
        if(status.gapOrders&&active){
          for(const item of mission.report.gaps??[]){
            const remaining=mission.spec.budget-Number(item.price);
            const row=add(card,'details');
            add(row,'summary',item.title+' · commission '+item.missing+' missing records');
            add(row,'p','Listing price '+(Number(item.price)/1e6).toFixed(2)+' USDC. Up to '+
              (remaining/1e6).toFixed(2)+' USDC remains for collection. License the listing separately.');
            const form=add(row,'form');
            function input(label,name,type){
              const entry=add(add(form,'label',label),'input');
              entry.name=name; entry.type=type; entry.required=true;
              return entry;
            }
            input('Contributor wallet','contributor','text').maxLength=44;
            const brief=input('Collection instructions','brief','text');
            brief.minLength=10; brief.maxLength=2000;
            const price=input('Commission price in USDC','price','number');
            price.min='0.01';price.max=(remaining/1e6).toFixed(6);price.step='0.000001';
            add(add(form,'label','I authorize private comparison against both versions.'),'input').type='checkbox';
            form.querySelector('[type=checkbox]').required=true;
            const button=add(form,'button','Send gap order');
            button.type='submit';button.className='primary';
            submit(form,async(data,generationAtSubmit)=>{
              await api('/api/data-commissions/gap-orders',{...data,mission:mission.id,source:item.id,
                price:Math.round(Number(data.price)*1e6),consent:true});
              if(generationAtSubmit===generation){
                feedback.textContent='Gap order sent. Track it under Private Data Commissions.';
              }
            });
          }
        }
        if(active&&signal&&!signal.category&&!mission.order&&!mission.report.shortlist.length){
          const form=add(card,'form');
          const label=add(form,'label','Demand category');
          const category=add(label,'select');
          category.name='category';category.required=true;
          category.append(new Option('Choose a broad category',''),...demand.categories.map(item=>new Option(item.label,item.id)));
          const consent=add(add(form,'label','Include this category in anonymous weekly demand signals.'),'input');
          consent.type='checkbox';consent.required=true;
          const button=add(form,'button','Share demand signal');
          button.className='secondary';
          submit(form,async(data,generationAtSubmit)=>{
            await api('/api/data-demand/signal',{mission:mission.id,category:data.category,consent:true});
            if(generationAtSubmit===generation)feedback.textContent='Demand signal queued for the weekly board.';
          });
        }
        if(!mission.report.shortlist.length&&!mission.report.gaps?.length)add(card,'p','No verified recommendations.');
        add(card,'a','View attested report ↗').href=path+'/receipt';
        for(const item of mission.report.shortlist){
          const row=add(card,'p',item.title+' · '+(Number(item.price)/1e6).toFixed(2)+' USDC');
          if(active&&status.payments&&!mission.order){
            action(row,'Review purchase',()=>reviewPurchase(item,mission.id));
          }
        }
      }else if(active)action(card,'Run private comparison',()=>api(path+'/run',{}));
      if(mission.order)add(card,'p','Checkout prepared. Use the existing payment dialog or purchase recovery.');
      if(active)action(card,'Revoke mission key',()=>api(path+'/revoke',{}));
    }
  }
  document.addEventListener('loom-identity-change',()=>{
    const current=++generation;
    panel.hidden=true;
    feedback.textContent=key.textContent='';
    board.hidden=true;
    board.querySelector('[data-demand-mine]').textContent='';
    create.reset();optIn.reset();results.replaceChildren();
    void refresh().catch(error=>{if(current===generation)feedback.textContent=error.message;});
  });
  panel.querySelector('[data-refresh]').onclick=()=>refresh().catch(error=>{feedback.textContent=error.message;});
  function submit(form,run){
    form.onsubmit=async event=>{
      event.preventDefault();
      const current=generation, button=form.querySelector('button');
      button.disabled=true;
      try{await run(Object.fromEntries(new FormData(form)),current);if(current===generation)await refresh();}
      catch(error){if(current===generation)feedback.textContent=error.message;}
      finally{button.disabled=false;}
    };
  }
  submit(create,async(data,current)=>{
    const mission=await api(base,{...data,minimum:Number(data.minimum),budget:Math.round(Number(data.budget)*1e6),consent:true});
    if(current!==generation)return;
    create.reset();
    feedback.textContent='Mission created. Run it here or copy the key for your agent.';
    key.textContent='Copy this key now. It is shown once.\nPOST '+mission.endpoint+'\nAuthorization: Bearer '+mission.key;
  });
  submit(optIn,async({dataset,idField,categoryField,allowGapOrders},current)=>{
    await api(base+'/policies/'+dataset,{idField,categoryField,allowGapOrders:allowGapOrders==='on',consent:true});
    if(current===generation)feedback.textContent='Listing opted in to private mission checks.';
  });
}
