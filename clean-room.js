export function initCleanRoom({panel,api,requireIdentity,identity}) {
  const base='/api/clean-room';
  const section=document.createElement('section');
  section.hidden=true;
  section.innerHTML=`<h3>Confidential Clean Room</h3>
    <p>Compare a list of exposed people with a list of purchase outcomes. Both dataset owners approve the exact versions and fields before the room can run.</p>
    <form data-proposal>
      <label>Partner wallet<input name="partner" required></label>
      <label>Your exposure dataset version ID<input name="leftDataset" required></label>
      <label>Your join field<input name="leftKey" required maxlength="100"></label>
      <label>Partner’s outcome dataset version ID<input name="rightDataset" required></label>
      <label>Partner’s join field<input name="rightKey" required maxlength="100"></label>
      <label>Partner’s boolean conversion field<input name="outcome" required maxlength="100"></label>
      <p>The room can release one rounded conversion rate per input version. A result with too few matches or too few of either outcome is withheld.</p>
      <label class="consent"><input type="checkbox" name="consent" required> I approve this analysis and its result policy for my dataset version.</label>
      <button>Create agreement</button>
    </form>
    <button type="button" data-list>My clean rooms</button>
    <p role="status" aria-live="polite"></p>
    <div data-results></div>`;
  panel.append(section);
  api(base+'/status').then(config=>{section.hidden=!config.enabled;}).catch(()=>{});
  const status=section.querySelector('[role=status]');
  const results=section.querySelector('[data-results]');
  let revision=0;
  function clear(){
    revision++;
    status.textContent='';
    results.replaceChildren();
  }
  async function run(button,request){
    const current=++revision;
    button.disabled=true;
    try {
      await requireIdentity();
      const wallet=identity();
      const render=await request();
      if(current===revision&&wallet===identity()){
        status.textContent='';
        render();
      }
    } catch(error) {
      if(current===revision)status.textContent=error.message;
    } finally {
      button.disabled=false;
    }
  }
  function renderRoom(room){
    const {agreement:a}=room;
    const card=document.createElement('details');
    const header=document.createElement('summary');
    header.textContent=`${room.state} · ${room.id}`;
    const details=document.createElement('pre');
    details.textContent=JSON.stringify({agreement:a,digest:room.digest},null,2);
    card.append(header,details);
    if(room.result){
      const output=document.createElement('p');
      const result=room.result.report.result;
      output.textContent=result.status==='released'?`Matched conversion rate: ${result.conversionRatePercent}%`:'No conversion rate was released.';
      const attestation=document.createElement('pre');
      attestation.textContent=JSON.stringify(room.result,null,2);
      card.append(output,attestation);
    }
    function action(label,path,body,confirmation){
      const button=document.createElement('button');
      button.type='button';
      button.textContent=label;
      button.onclick=()=>{
        if(confirmation&&!window.confirm(confirmation))return;
        return run(button,async()=>{
          await api(base+'/'+room.id+'/'+path,body);
          const latest=await api(base+'/'+room.id);
          return ()=>{
            const updated=renderRoom(latest);
            updated.open=true;
            card.replaceWith(updated);
          };
        });
      };
      card.append(button);
    }
    if(room.state==='proposed'&&identity()===a.right.owner){
      action('Approve exact agreement','approve',{digest:room.digest,consent:true},
        'Approve these exact dataset versions, join fields, and result policy?');
    }
    if(room.state==='approved')action('Run confidential analysis','run',{});
    if(['proposed','approved'].includes(room.state))action('Cancel agreement','cancel',{},'Cancel this agreement?');
    return card;
  }
  section.querySelector('[data-list]').onclick=event=>run(event.currentTarget,async()=>{
    const {rooms}=await api(base);
    return ()=>{
      results.replaceChildren(...rooms.map(renderRoom));
      status.textContent=rooms.length?'Select a room to review its agreement and result.':'No clean rooms yet.';
    };
  });
  section.querySelector('[data-proposal]').onsubmit=event=>{
    event.preventDefault();
    const form=event.currentTarget,values=new FormData(form);
    const body=Object.fromEntries(['partner','leftDataset','rightDataset','leftKey','rightKey','outcome']
      .map(name=>[name,values.get(name).trim()]));
    run(event.submitter,async()=>{
      const offer=await api(base,{...body,consent:values.has('consent')});
      const room=await api(base+'/'+offer.id);
      return ()=>{
        const card=renderRoom(room);
        card.open=true;
        results.replaceChildren(card);
        status.textContent='Agreement created. Your partner can open it under My clean rooms.';
        form.reset();
      };
    });
  };
  return {clear};
}
