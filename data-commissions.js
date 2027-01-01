export function initDataCommissions({api, identity, paymentWallet}) {
  const panel = document.querySelector('#data-commissions');
  const form = panel.querySelector('form');
  const feedback = panel.querySelector('[role=status]');
  const list = panel.querySelector('[data-commissions-list]');
  const referralPanel = panel.querySelector('[data-commission-referrals]');
  const referralInput = form.elements.referralCode;
  const money = micro => (Number(micro) / 1e6).toLocaleString(undefined, {maximumFractionDigits: 6});
  const base = '/api/data-commissions';
  let generation = 0;

  function element(parent, tag, text = '') {
    const item = document.createElement(tag);
    item.textContent = text;
    parent.append(item);
    return item;
  }
  function action(parent, title, fn) {
    const button = element(parent, 'button', title);
    button.type = 'button';
    button.className = 'secondary';
    button.onclick = async () => {
      button.disabled = true;
      try { await fn(); }
      catch (error) { feedback.textContent = error.message; }
      finally { button.disabled = false; }
    };
  }
  function file(parent, name, accept) {
    const label = element(parent, 'label', name);
    const input = element(label, 'input');
    input.type = 'file';
    input.accept = accept;
    return input;
  }
  async function renderReferrals(status, current) {
    const {code, payouts} = await api(base + '/referrals');
    if (current !== generation || (!status.referrals && !payouts.length)) return;
    element(referralPanel, 'h4', 'Commission referrals');
    if (status.referrals) {
      element(referralPanel, 'p', `Earn ${status.referralPercent}% of the commission price from Data Loom’s share when a buyer uses your code and their payment finalizes.`);
      if (code) {
        const url = new URL('/', location.origin);
        url.searchParams.set('commissionReferral', code);
        url.hash = 'account';
        const input = element(element(referralPanel, 'label', 'Share this referral link'), 'input');
        input.value = url.href;
        input.readOnly = true;
        action(referralPanel, 'Copy link', async () => {
          await navigator.clipboard.writeText(url.href);
          feedback.textContent = 'Referral link copied.';
        });
      } else {
        action(referralPanel, 'Create referral link', async () => {
          await api(base + '/referrals', {});
          await render();
        });
      }
    }
    for (const payout of payouts) {
      const link = element(referralPanel, 'a', money(payout.amount) + ' USDC · View finalized referral payment ↗');
      link.href = 'https://explorer.solana.com/tx/' + encodeURIComponent(payout.signature);
      referralPanel.append(document.createElement('br'));
    }
  }
  async function render() {
    const current = ++generation;
    const wallet = identity();
    panel.hidden = true;
    list.replaceChildren();
    referralPanel.replaceChildren();
    if (!wallet) return;
    const status = await api(base + '/status');
    if (current !== generation || !status.enabled) return;
    const {commissions} = await api(base);
    if (current !== generation) return;
    panel.hidden = false;
    referralInput.disabled = !status.referrals;
    referralInput.closest('label').hidden = !status.referrals;
    void renderReferrals(status, current).catch(error => {
      if (current === generation) referralPanel.textContent = error.message;
    });
    panel.querySelector('[data-commission-terms]').textContent = status.terms;
    if (!commissions.length) element(list, 'p', 'No commissions for this wallet.');
    for (const item of commissions) {
      const buyer = item.buyer === wallet;
      const card = element(list, 'article');
      card.className = 'account-record';
      element(card, 'h4', item.kind==='gap-order' ? 'Gap order · '+item.brief : item.brief);
      if(item.state==='gap-rejected')element(card,'p','Delivery did not meet the gap requirements.');
      element(card, 'p', (buyer ? 'Buyer' : 'Contributor') + ' · ' + item.state + ' · ' + (item.price / 1e6).toFixed(2) + ' USDC');
      element(card, 'p', 'Required coverage: ' + item.quotas.map(q => q.category + ' ≥ ' + q.minimum).join(', '));
      element(card, 'p', 'Record ID field: ' + item.recordIdField + ' · Category field: ' + item.categoryField);
      if (buyer && item.referral) element(card, 'p', 'Referral payout from Data Loom’s share: ' + money(item.referral.amount) + ' USDC.');
      if (item.report) element(card, 'p', 'Coverage checks passed.');
      const path = base + '/' + item.id;
      if (!buyer && item.state === 'requested') action(card, 'Agree to collect', async () => {
        await api(path + '/claim', {consent: true});
        await render();
      });
      if (!buyer && item.state === 'collecting') {
        const records = file(card, 'Delivery JSON', '.json,application/json');
        const pins = file(card, 'Verified TDX measurement JSON', '.json,application/json');
        action(card, 'Seal and submit delivery', async () => {
          const document = records.files[0], measurements = pins.files[0];
          if (!document || document.size > 512 * 1024 || !measurements || measurements.size > 4096) {
            throw Error('Choose a delivery JSON up to 512 KiB and a verified measurement file.');
          }
          const {parseUploadPins, submitSealed} = await import('./sealed-upload-client.mjs');
          if (current !== generation) return;
          const result = await submitSealed(api, wallet, parseUploadPins(await measurements.text()),
            {id: item.id, records: JSON.parse(await document.text()), consent: true}, {
              base: base + '/delivery', purpose: 'dataloom-commission-delivery-xwing-v1', plaintextLimit: 512 * 1024
            });
          feedback.textContent = result.report.passed ? 'Coverage passed. The buyer can review and pay.' :
            ['Coverage check failed.', ...result.report.coverage.filter(q => !q.met).map(q => q.category + ' is below minimum.'),
              result.report.invalid + ' invalid rows.', result.report.duplicates + ' duplicate IDs.'].join(' ');
          await render();
        });
      }
      if (buyer && status.payments && ['qualified', 'checkout'].includes(item.state)) {
        action(card, item.state === 'qualified' ? 'Accept coverage and review payment' : 'Resume the same payment', async () => {
          const ref = item.referral;
          const confirmed = window.confirm('Pay ' + money(item.price) + ' USDC on Solana mainnet?' +
            (ref ? '\nReferral payout from Data Loom’s share: ' + money(ref.amount) + ' USDC to ' + ref.recipient + '.' : '') +
            '\nReview all recipients and network fees in your wallet.');
          if (!confirmed) return;
          const signer = await paymentWallet(wallet);
          const quote = await api(path + '/checkout', {accept: true, version: signer.version});
          if (!quote.simulation) throw Error('Payment simulation was not confirmed.');
          const signature = await signer.send(quote.transaction);
          feedback.textContent = 'Transaction submitted. Signature: ' + signature;
          await api(path + '/confirm', {signature});
          await render();
        });
      }
      if (buyer && item.state === 'checkout') {
        const input = element(element(card, 'label', 'Submitted payment signature'), 'input');
        action(card, 'Verify submitted payment', async () => {
          await api(path + '/confirm', {signature: input.value.trim()});
          feedback.textContent = 'Finalized payment verified.';
          await render();
        });
      }
      if (buyer && item.state === 'paid') {
        const link = element(card, 'a', 'Download licensed delivery ↗');
        link.href = path + '/download';
      }
    }
  }
  document.addEventListener('loom-identity-change', () => {
    feedback.textContent = '';
    form.reset();
    const code = new URLSearchParams(location.search).get('commissionReferral');
    if (/^[a-f0-9]{32}$/.test(code ?? '')) referralInput.value = code;
    void render().catch(error => { feedback.textContent = error.message; });
  });
  form.onsubmit = async event => {
    event.preventDefault();
    const button = form.querySelector('button');
    button.disabled = true;
    try {
      const data = Object.fromEntries(new FormData(form));
      if (!data.referralCode) delete data.referralCode;
      await api(base, {...data, price: Math.round(Number(data.price) * 1e6), quotas: JSON.parse(data.quotas), consent: true});
      feedback.textContent = 'Commission sent to the contributor wallet.';
      form.reset();
      await render();
    } catch (error) { feedback.textContent = error.message; }
    finally { button.disabled = false; }
  };
}
