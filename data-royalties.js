export function initDataRoyalties({api, identity}) {
  const panel = document.querySelector('#data-royalties');
  const form = panel.querySelector('form');
  const list = panel.querySelector('[data-agreements]');
  const feedback = panel.querySelector('[role=status]');
  let generation = 0;
  function add(parent, tag, text) {
    const child = document.createElement(tag);
    child.textContent = text;
    parent.append(child);
    return child;
  }
  async function refresh() {
    const current = ++generation;
    const wallet = identity();
    panel.hidden = true;
    list.replaceChildren();
    if (!wallet) return;
    const [{agreements}, earnings, owned] = await Promise.all([
      api('/api/data-royalties'), api('/api/my/royalty-earnings'), api('/api/my/datasets')
    ]);
    if (current !== generation) return;
    panel.hidden = false;
    const select = form.elements.derivative;
    select.replaceChildren(new Option('Choose a commercial draft', ''));
    for (const version of owned) {
      if (version.state === 'draft' && version.license === 'commercial-v1' &&
          !agreements.some(item => item.derivative === version.id)) select.add(new Option(version.title, version.id));
    }
    const eligibleSources = owned.filter(version => version.license === 'commercial-v1' &&
      !agreements.some(item => item.derivative === version.id));
    if (eligibleSources.length) {
      const own = add(list, 'details', '');
      add(own, 'summary', 'Your commercial source version IDs');
      for (const version of eligibleSources) add(own, 'p', version.title + ' · ' + version.id);
    }
    if (!agreements.length) add(list, 'p', 'No source royalty agreements for this wallet.');
    for (const item of agreements) {
      const card = add(list, 'article', '');
      card.className = 'account-record';
      add(card, 'h4', item.derivativeTitle || item.derivative);
      add(card, 'p', (item.basisPoints / 100) + '% of each standard USDC sale · ' + (item.approved ? 'Approved' : 'Awaiting approval'));
      add(card, 'p', 'Source version ' + item.source);
      add(card, 'p', 'Derivative commitment ' + item.derivativeCommitment);
      add(card, 'p', 'Source commitment ' + item.sourceCommitment);
      if (!item.approved && item.sourceOwner === wallet) {
        const button = add(card, 'button', 'Approve source use and royalty');
        button.type = 'button';
        button.className = 'secondary';
        button.onclick = async () => {
          if (!window.confirm('Authorize standard marketplace sales of this exact derivative version under this royalty?')) return;
          button.disabled = true;
          try {
            await api('/api/data-royalties/' + item.derivative + '/' + item.source + '/approve', {consent: true});
            feedback.textContent = 'Royalty agreement approved.';
            await refresh();
          } catch (error) { feedback.textContent = error.message; }
          finally { button.disabled = false; }
        };
      }
    }
    add(list, 'h4', 'Finalized royalties');
    if (!earnings.length) add(list, 'p', 'No finalized royalty payments.');
    for (const item of earnings) {
      const entry = add(list, 'p', (Number(item.amount) / 1e6).toFixed(6) + ' USDC · ');
      const link = add(entry, 'a', 'View payment ↗');
      link.href = 'https://explorer.solana.com/tx/' + encodeURIComponent(item.signature);
    }
  }
  document.addEventListener('loom-identity-change', () => {
    form.reset();
    feedback.textContent = '';
    void refresh().catch(() => {});
  });
  panel.querySelector('[data-refresh]').onclick = () => refresh().catch(error => { feedback.textContent = error.message; });
  form.onsubmit = async event => {
    event.preventDefault();
    const button = form.querySelector('[type=submit]');
    button.disabled = true;
    try {
      const path = '/api/data-royalties/' + encodeURIComponent(form.elements.derivative.value);
      await api(path, {sources: JSON.parse(form.elements.sources.value), consent: true});
      feedback.textContent = 'Declaration saved. Source owners can now review it in Account.';
      form.reset();
      await refresh();
    } catch (error) { feedback.textContent = error.message; }
    finally { button.disabled = false; }
  };
}
