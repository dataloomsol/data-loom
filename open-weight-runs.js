const base='/api/open-weight-runs';

export function initOpenWeightRuns({api,identity}){
  const panel=document.querySelector('#open-weight-runs');
  const form=panel.querySelector('form');
  const feedback=panel.querySelector('[role=status]');
  const list=panel.querySelector('[data-open-weight-jobs]');
  const output=panel.querySelector('pre');
  let generation=0;

  function add(parent,tag,text=''){
    const node=document.createElement(tag);
    node.textContent=text;
    parent.append(node);
    return node;
  }
  async function act(button,run){
    const current=generation;
    button.disabled=true;
    try{await run(current);}
    catch(error){if(current===generation) feedback.textContent=error.message;}
    finally{button.disabled=false;}
  }
  function button(parent,label,run){
    const node=add(parent,'button',label);
    node.type='button';
    node.className='secondary';
    node.onclick=()=>act(node,run);
  }
  async function render(){
    const current=++generation;
    panel.hidden=!identity();
    list.replaceChildren();
    if(panel.hidden) return;
    const [status,account]=await Promise.all([api(base+'/status'),api(base)]);
    if(current!==generation) return;
    form.hidden=!status.enabled;
    panel.querySelector('[data-open-weight-status]').textContent=status.enabled
      ? 'Approved models are available for verified runs.'
      : 'New runs require verified confidential inference and approved models.';
    for(const [select,choices] of [[form.elements.model,status.models],[form.elements.policy,Object.keys(status.policies)]]){
      const selected=select.value;
      select.replaceChildren();
      for(const choice of choices) add(select,'option',status.policies[choice]||choice).value=choice;
      if(choices.includes(selected)) select.value=selected;
    }

    for(const approval of account.approvals){
      const row=add(list,'article');
      row.className='account-record';
      add(row,'h4','Contributor approval');
      add(row,'p',approval.dataset+' · '+approval.commitment);
      add(row,'p','Buyer '+approval.buyer+' · '+approval.model+' · '+approval.policy);
      button(row,approval.approval?'Revoke approval':'Approve version for this job',async()=>{
        await api(base+'/'+approval.job+'/approve/'+approval.dataset,{approve:!approval.approval});
        await render();
      });
    }
    for(const job of account.jobs){
      const row=add(list,'article');
      row.className='account-record';
      add(row,'h4',job.model+' · '+job.policy);
      for(const source of job.sources)
        add(row,'p',source.dataset+' · '+(source.approval?'Approved':'Awaiting contributor approval'));
      if(status.models.includes(job.model) && job.sources.every(source=>source.approval)){
        const question=add(add(row,'label','Question'),'textarea');
        question.maxLength=1000;
        button(row,'Run confidential inference',async currentRun=>{
          if(!window.confirm('Run this question against the approved dataset versions in confidential compute?')) return;
          feedback.textContent='Running and verifying inference…';
          const result=await api(base+'/'+job.id+'/run',{question:question.value.trim(),consent:true});
          if(currentRun!==generation) return;
          output.textContent=JSON.stringify(result,null,2);
          feedback.textContent='Run complete. Verified receipt saved.';
          await render();
        });
      }
      for(const receipt of job.receipts) button(row,'Open receipt '+receipt.id.slice(0,8),async currentRun=>{
        const result=await api(base+'/receipts/'+receipt.id);
        if(currentRun===generation) output.textContent=JSON.stringify(result,null,2);
      });
    }
  }
  button(panel.querySelector('[data-open-weight-refresh]'),'Refresh jobs and approvals',render);
  form.onsubmit=event=>{
    event.preventDefault();
    void act(event.submitter,async current=>{
      const values=Object.fromEntries(new FormData(form));
      await api(base,{model:values.model,policy:values.policy,datasets:values.datasets.split(/[,\s]+/).filter(Boolean),consent:true});
      if(current!==generation) return;
      form.reset();
      feedback.textContent='Approval requested from the dataset contributors.';
      await render();
    });
  };
  document.addEventListener('loom-identity-change',()=>{
    output.textContent='';
    feedback.textContent='';
    form.reset();
    void render().catch(error=>{feedback.textContent=error.message;});
  });
}
