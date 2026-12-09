export function initAgentPassports({api,identity}) {
  const panel=document.querySelector('#agent-passports');
  const issue=panel.querySelector('[data-passport-issue]');
  const verify=panel.querySelector('[data-passport-verify]');
  const list=panel.querySelector('[data-passport-list]');
  const code=panel.querySelector('textarea');
  const result=panel.querySelector('[data-passport-result]');
  const feedback=panel.querySelector('[role=status]');
  const base='/api/agent-passports';
  let generation=0;

  function add(parent,tag,text) {
    const node=document.createElement(tag);
    node.textContent=text;
    parent.append(node);
    return node;
  }
  async function refresh(viewer,grants) {
    const current=generation;
    const status=await api(base+'/status');
    if(current!==generation||identity()!==viewer)return;
    panel.hidden=!status.enabled;
    if(!status.enabled)return;
    const {passports}=await api(base);
    if(current!==generation||identity()!==viewer)return;
    issue.hidden=!grants.length;
    const select=issue.elements.grant;
    const selected=select.value;
    select.replaceChildren(...grants.map(grant=>new Option(grant.label+' · '+grant.tool.name,grant.id)));
    if(grants.some(grant=>grant.id===selected)) select.value=selected;
    list.replaceChildren();
    for(const passport of passports){
      const row=add(list,'p',passport.audience+' · '+(passport.revoked?'Revoked':
        'Expires '+new Date(passport.expires).toLocaleString()));
      if(passport.revoked||passport.expires<=Date.now())continue;
      const button=add(row,'button','Revoke passport');
      button.type='button';
      button.className='secondary';
      button.onclick=()=>run(button,async()=>{
        await api(base+'/'+passport.id+'/revoke',{});
        if(current===generation)await refresh(viewer,grants);
      });
    }
  }
  async function run(button,action) {
    const current=generation,viewer=identity();
    button.disabled=true;
    feedback.textContent='';
    try {await action(current,viewer);}
    catch(error){if(current===generation&&viewer===identity())feedback.textContent=error.message;}
    finally {button.disabled=false;}
  }
  let buyerGrants=[];
  issue.onsubmit=event=>{
    event.preventDefault();
    void run(issue.querySelector('button'),async(current,viewer)=>{
      const {grant,audience,hours}=Object.fromEntries(new FormData(issue));
      const passport=await api(base,{grant,audience:audience.trim(),hours:Number(hours),consent:true});
      if(current!==generation||viewer!==identity())return;
      code.value=passport.code;
      code.hidden=false;
      code.select();
      feedback.textContent='Copy the passport code for your agent to share with the partner.';
      await refresh(viewer,buyerGrants);
    });
  };
  verify.onsubmit=event=>{
    event.preventDefault();
    result.replaceChildren();
    void run(verify.querySelector('button'),async(current,viewer)=>{
      const verified=await api(base+'/verify',{code:verify.elements.code.value.trim()});
      if(current!==generation||viewer!==identity())return;
      verify.reset();
      feedback.textContent='Passport verified for your wallet.';
      for(const [label,value] of [['Issuer',verified.issuer],['Tool',verified.tool],['Purpose',verified.purpose],
        ['Dataset version commitment',verified.datasetCommitment],['Expires',new Date(verified.expiresAt).toLocaleString()]]){
        add(result,'dt',label);
        add(result,'dd',value);
      }
    });
  };
  return {
    async refresh(viewer,state){
      buyerGrants=state.grants.filter(grant=>grant.buyer===viewer&&!grant.revoked);
      await refresh(viewer,buyerGrants);
    },
    clear(){
      generation++;
      buyerGrants=[];
      panel.hidden=true;
      code.hidden=true;
      code.value=feedback.textContent='';
      issue.reset();
      verify.reset();
      list.replaceChildren();
      result.replaceChildren();
    }
  };
}
