const base = '/api/sealed-data-options';
const usdc = amount => (amount / 1e6).toFixed(6).replace(/0+$/, '').replace(/\.$/, '');

export function initSealedDataOptions({api, identity, paymentWallet}) {
  const panel = document.querySelector('#sealed-data-options');
  const form = panel.querySelector('form');
  const feedback = panel.querySelector('[role=status]');
  const list = panel.querySelector('[data-options-list]');
  let generation = 0;

  function element(parent, tag, text = '') {
    const node = document.createElement(tag);
    node.textContent = text;
    parent.append(node);
    return node;
  }
  function action(parent, label, run) {
    const button = element(parent, 'button', label);
    button.type = 'button';
    button.className = 'secondary';
    button.onclick = async () => {
      button.disabled = true;
      try { await run(); }
      catch (error) { feedback.textContent = error.message; }
      finally { button.disabled = false; }
    };
  }
  function file(parent, label) {
    const input = element(element(parent, 'label', label), 'input');
    input.type = 'file';
    input.accept = '.json,application/json';
    return input;
  }

  async function render() {
    const current = ++generation;
    const wallet = identity();
    panel.hidden = true;
    list.replaceChildren();
    if (!wallet) return;
    const status = await api(base+'/status');
    if (current !== generation || !status.enabled) return;
    const {options} = await api(base);
    if (current !== generation) return;
    panel.hidden = false;
    form.hidden = !status.payments;
    panel.querySelector('[data-option-terms]').textContent = status.terms + ' ' + status.license;
    if (!options.length) element(list, 'p', 'No data options for this wallet.');
    for (const item of options) {
      const buyer = item.buyer === wallet;
      const card = element(list, 'article');
      card.className = 'account-record';
      element(card, 'h4', item.title);
      element(card, 'p', (buyer ? 'Buyer' : 'Contributor') + ' · ' + item.state);
      element(card, 'p', usdc(item.fee) + ' USDC option fee · ' + usdc(item.price) + ' USDC license price');
      element(card, 'p', 'Reserve by ' + new Date(item.reserveBy).toLocaleString() + ' · Exercise by ' + new Date(item.exerciseBy).toLocaleString());
      element(card, 'p', 'Required coverage · ' + item.quotas.map(q=>q.category+' ≥ '+q.minimum).join(', '));
      element(card, 'p', 'Record ID field · ' + item.recordIdField + ' · Category field · ' + item.categoryField);
      if (item.report?.passed) element(card, 'p', 'Confidential coverage checks passed.');
      const path = base+'/'+item.id;
      if (!buyer && item.state === 'reserved' && Date.now()<item.exerciseBy) {
        const records = file(card, 'Dataset JSON');
        const pins = file(card, 'Verified TDX measurements JSON');
        action(card, 'Seal and check delivery', async () => {
          const document = records.files[0], measurements = pins.files[0];
          if (!document || document.size>512*1024 || !measurements || measurements.size>4096)
            throw Error('Choose a dataset JSON up to 512 KiB and a verified measurement file.');
          const {parseUploadPins,submitSealed} = await import('./sealed-upload-client.mjs');
          if (current !== generation) return;
          const result = await submitSealed(api,wallet,parseUploadPins(await measurements.text()),
            {id:item.id,records:JSON.parse(await document.text())},
            {base:base+'/delivery',purpose:'dataloom-data-option-delivery-xwing-v1',plaintextLimit:512*1024});
          feedback.textContent = result.report.passed ? 'Coverage passed. The buyer can exercise the option.' : 'The delivery did not meet the agreed coverage.';
          if (result.report.passed) await render();
        });
      }

      if (!buyer) continue;
      const stage = {
        offered:['reserve',item.fee,item.reserveBy,false], reserving:['reserve',item.fee,item.reserveBy,true],
        qualified:['exercise',item.price,item.exerciseBy,false], exercising:['exercise',item.price,item.exerciseBy,true]
      }[item.state];
      if (stage) {
        const [kind,amount,deadline,pending] = stage;
        if (status.payments && (pending || Date.now()<deadline)) action(card,
          pending ? 'Resume '+kind+' payment' : (kind==='reserve'?'Reserve option':'Exercise option'),async()=>{
            if (!window.confirm('Review '+usdc(amount)+' USDC on Solana mainnet plus applicable network fees.')) return;
            const signer = await paymentWallet(wallet);
            const quote = await api(path+'/'+kind+'/checkout',{accept:true,version:signer.version});
            if (!quote.simulation) throw Error('Payment simulation was not confirmed.');
            const signature = await signer.send(quote.transaction);
            feedback.textContent = 'Transaction submitted. Signature: '+signature;
            await api(path+'/'+kind+'/confirm',{signature});
            await render();
          });
        if (pending) {
          const input = element(element(card,'label','Submitted payment signature'),'input');
          action(card,'Verify submitted payment',async()=>{
            await api(path+'/'+kind+'/confirm',{signature:input.value.trim()});
            feedback.textContent = 'Finalized payment verified.';
            await render();
          });
        }
      }
      if (item.state === 'licensed') element(card,'a','Download licensed dataset ↗').href = path+'/download';
    }
  }

  document.addEventListener('loom-identity-change',()=>{
    form.reset();
    feedback.textContent = '';
    void render().catch(error=>{feedback.textContent = error.message;});
  });
  action(panel.querySelector('[data-options-refresh]'),'Refresh options',render);
  form.onsubmit = async event => {
    event.preventDefault();
    const button = form.querySelector('button');
    button.disabled = true;
    try {
      const values = Object.fromEntries(new FormData(form));
      await api(base,{...values,
        fee:Math.round(Number(values.fee)*1e6),price:Math.round(Number(values.price)*1e6),
        reserveBy:new Date(values.reserveBy).getTime(),exerciseBy:new Date(values.exerciseBy).getTime(),
        quotas:JSON.parse(values.quotas),accept:true});
      form.reset();
      feedback.textContent = 'Option sent to the buyer wallet.';
      await render();
    } catch (error) {
      feedback.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  };
}
