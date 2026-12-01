export function initPrivateDataRouter({api,identity,requireIdentity,money,openCheckout}){
 const base='/api/private-data-router';
 const section=document.createElement('section');
 section.className='paid-query-panel';
 section.hidden=true;
 section.innerHTML=`<h3>Private Data Router</h3>
 <p>Ask one question across 2–3 licensed datasets. Data Loom privately checks a redacted sample of each source and quotes the sources with relevant evidence.</p>
 <button type="button" data-load class="secondary">Load eligible sources</button>
 <form>
  <fieldset><legend>Dataset versions</legend><div data-sources></div></fieldset>
  <label>Question<textarea name="question" minlength="4" maxlength="1000" required></textarea></label>
  <label class="consent"><input type="checkbox" name="consent" required> I approve confidential relevance checks for the selected sources.</label>
  <button class="primary" disabled>Check sources and get quote</button>
 </form>
 <p role="status" aria-live="polite"></p><div data-quote></div>`;
 document.querySelector('#paid-query-form').closest('section').before(section);
 const sources=section.querySelector('[data-sources]'),form=section.querySelector('form');
 const submit=form.querySelector('button'),quoteView=section.querySelector('[data-quote]'),status=section.querySelector('[role=status]');
 let revision=0,busy=false,eligibleCount=0;
 api(base+'/status').then(result=>{section.hidden=!result.enabled}).catch(()=>{});
 const text=(tag,content)=>Object.assign(document.createElement(tag),{textContent:content});
 async function run(request,render){
  if(busy)return;
  const current=++revision;
  busy=true;load.disabled=true;submit.disabled=true;
  try{
   await requireIdentity();
   const buyer=identity();
   const data=await request();
   if(current===revision&&buyer===identity())render(data);
  }catch(error){if(current===revision)status.textContent=error.message;}
  finally{if(current===revision){busy=false;load.disabled=false;submit.disabled=eligibleCount<2;}}
 }
 const load=section.querySelector('[data-load]');
 load.onclick=()=>run(()=>api(base+'/sources'),({sources:available})=>{
  quoteView.replaceChildren();
  sources.replaceChildren();
  for(const source of available){
   const label=document.createElement('label'),box=document.createElement('input');
   box.type='checkbox';box.name='source';box.value=source.id;
   label.append(box,document.createTextNode(` ${source.title} · ${source.id.slice(0,8)} · ${money(source.price)} USDC`));
   sources.append(label,document.createElement('br'));
  }
  eligibleCount=available.length;
  status.textContent=available.length<2?'At least two licensed, contributor-approved sources are needed.':'Select two or three dataset versions.';
 });
 form.onsubmit=event=>{
  event.preventDefault();
  const data=new FormData(form),selected=data.getAll('source'),question=data.get('question').trim();
  quoteView.replaceChildren();
  if(selected.length<2||selected.length>3){status.textContent='Select two or three dataset versions.';return;}
  status.textContent='Checking source relevance inside confidential compute…';
  run(()=>api(base+'/quote',{question,sources:selected,consent:data.has('consent')}),quote=>{
   status.textContent=quote.sources.length?`Quoted total: ${money(quote.total)} USDC. Each answer has a separate checkout. Network fees are separate.`:
    'No source qualified for a quote. Nothing was charged.';
   for(const source of quote.sources){
    const row=text('p',`${source.title} · ${money(source.price)} USDC · Phala receipt: ${source.evidence.receiptId} `);
    const button=text('button','Review this source');button.type='button';button.className='secondary';
    button.onclick=()=>{
     if(Date.now()>=quote.expires){status.textContent='The quote expired. Check the sources again.';return;}
     openCheckout({source,question,quoteId:quote.id,expires:quote.expires});
    };
    row.append(button);quoteView.append(row);
   }
   for(const source of quote.skipped){
    const reason=source.status==='inconclusive'?'inconclusive':'no evidence found';
    quoteView.append(text('p',`${source.title} · ${reason} in the checked sample · Phala receipt: ${source.evidence.receiptId}`));
   }
  });
 };
 document.addEventListener('loom-identity-change',()=>{
  revision++;busy=false;eligibleCount=0;load.disabled=false;submit.disabled=true;
  sources.replaceChildren();quoteView.replaceChildren();status.textContent='';form.reset();
 });
}
