import {dataRepairProtocol} from './sealed-upload-crypto.mjs';

export function initDataRepair({panel, api, requireIdentity, identity}) {
  const base = '/api/data-repair';
  const section = document.createElement('section');
  section.hidden = true;
  section.innerHTML = `<h3>Private Data Repair</h3>
    <p>Compare expected and observed invoice fields. Review the aggregate brief before sharing it with the licensed dataset’s contributor.</p>
    <details><summary>Create repair brief</summary>
      <form data-create>
        <label>Licensed dataset version ID<input name="dataset" required></label>
        <label>Evaluation cases (JSON)<input type="file" name="cases" accept=".json,application/json" required></label>
        <label>Independently verified host measurements (JSON)<input type="file" name="pins" accept=".json,application/json" required></label>
        <a href="/tools/private-data-repair.md" target="_blank" rel="noopener">Evaluation format</a>
        <label class="consent"><input type="checkbox" name="consent" required> Analyze these cases inside confidential compute.</label>
        <button>Seal and analyze</button>
      </form>
    </details>
    <form data-open><label>Brief ID<input name="id" required></label><button>Open brief</button></form>
    <button type="button" data-inbox>View received briefs</button>
    <p role="status" aria-live="polite"></p><div data-results></div>`;
  panel.append(section);
  const create = section.querySelector('[data-create]');
  const open = section.querySelector('[data-open]');
  const inbox = section.querySelector('[data-inbox]');
  const status = section.querySelector('[role=status]');
  const result = section.querySelector('[data-results]');
  const path = id => base + '/' + encodeURIComponent(id);
  let sequence = 0;
  let busy = false;
  api(base + '/status').then(info => { section.hidden = !info.enabled; }).catch(() => {});

  async function run(button, label, request, done) {
    if (busy) return;
    busy = true;
    button.disabled = true;
    status.textContent = label;
    let current = () => false;
    try {
      const beforeSignIn = sequence;
      current = () => beforeSignIn === sequence;
      await requireIdentity();
      const operation = ++sequence;
      const wallet = identity();
      current = () => operation === sequence && wallet === identity();
      const value = await request(wallet, current);
      if (current()) {
        status.textContent = '';
        done(value);
      }
    } catch (error) {
      if (current()) status.textContent = error.message;
    } finally {
      busy = false;
      button.disabled = false;
    }
  }

  function render(briefs) {
    result.replaceChildren();
    if (!briefs.length) result.textContent = 'No repair briefs.';
    for (const brief of briefs) {
      const article = document.createElement('article');
      const title = document.createElement('h4');
      title.textContent = `Brief ${brief.id} · ${brief.state}`;
      const version = document.createElement('p');
      version.textContent = `Dataset version ${brief.dataset}`;
      const list = document.createElement('ul');
      for (const pattern of brief.patterns) {
        const item = document.createElement('li');
        item.textContent = `${pattern.request} · ${pattern.frequency} matching cases`;
        list.append(item);
      }
      article.append(title, version, list);
      if (brief.state === 'draft') {
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        const consent = document.createElement('label');
        consent.className = 'consent';
        consent.append(checkbox, ' I approve sending this brief to the contributor.');
        const send = document.createElement('button');
        send.type = 'button';
        send.textContent = 'Release brief';
        send.disabled = true;
        checkbox.onchange = () => { send.disabled = !checkbox.checked; };
        send.onclick = () => {
          if (!checkbox.checked) return;
          run(send, 'Releasing brief…', () => api(path(brief.id) + '/release', {consent:true}), data => render([data]));
        };
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.textContent = 'Discard draft';
        remove.onclick = () => run(remove, 'Discarding draft…', () => api(path(brief.id), undefined, 'DELETE'), () => render([]));
        article.append(consent, send, remove);
      }
      result.append(article);
    }
  }

  create.onsubmit = event => {
    event.preventDefault();
    const data = new FormData(create);
    run(event.submitter, 'Verifying the host and sealing the cases…', async (wallet, current) => {
      const file = data.get('cases');
      const pinFile = data.get('pins');
      if (file.size > 90_000 || pinFile.size > 8_000) throw Error('Use a cases file under 90 KB and a small host measurement file.');
      let cases;
      try { cases = JSON.parse(await file.text()); }
      catch { throw Error('Use a valid JSON evaluation file.'); }
      const {parseUploadPins, submitSealed} = await import('./sealed-upload-client.mjs');
      const pins = parseUploadPins(await pinFile.text());
      if (!current()) throw Error('Wallet changed while preparing the upload.');
      return submitSealed(api, wallet, pins, {dataset:data.get('dataset').trim(),cases,consent:data.has('consent')},
        {base,purpose:dataRepairProtocol,plaintextLimit:100_000});
    }, brief => {
      create.reset();
      open.elements.id.value = brief.id;
      render([brief]);
    });
  };
  open.onsubmit = event => {
    event.preventDefault();
    const id = open.elements.id.value.trim();
    run(event.submitter, 'Loading brief…', () => api(path(id)), data => render([data]));
  };
  inbox.onclick = () => run(inbox, 'Loading inbox…', () => api(base + '/inbox'), render);
  return {clear(){
    sequence++;
    status.textContent = '';
    result.replaceChildren();
    create.reset();
    open.reset();
  }};
}
