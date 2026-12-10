import {inferenceReplayProtocol} from './sealed-upload-crypto.mjs';

export function initInferenceReplay({panel, api, requireIdentity, identity}) {
  const base = '/api/inference-replay';
  const section = document.createElement('section');
  section.hidden = true;
  section.innerHTML = `<h3>Private Inference Replay</h3>
    <p>Run the same sealed request against two approved models. The comparison shows which approved fields changed and which checks passed or failed.</p>
    <p data-models></p>
    <details><summary>Seal a request for replay</summary>
      <form data-capture>
        <label>Original request<textarea name="prompt" maxlength="8000" required></textarea></label>
        <label>Approved output checks (JSON)<textarea name="checks" maxlength="4000" required placeholder='[{"key":"approved","type":"boolean","equals":true}]'></textarea></label>
        <p>Use text, number, or boolean fields. Boolean fields can specify an expected value. Use field names that are safe to display.</p>
        <label>Independently verified host measurements (JSON)<input name="pins" type="file" accept=".json,application/json" required></label>
        <label class="consent"><input name="consent" type="checkbox" required> I approve storing this sealed request for replay and releasing only the check summary to my wallet.</label>
        <button>Seal and save request</button>
      </form>
    </details>
    <form data-open><label>Replay ID<input name="id" required></label><button>Open replay</button></form>
    <p role="status" aria-live="polite"></p><div data-result></div>`;
  panel.append(section);
  const status = section.querySelector('[role=status]');
  const result = section.querySelector('[data-result]');
  const capture = section.querySelector('[data-capture]');
  const open = section.querySelector('[data-open]');
  const url = id => base + '/' + encodeURIComponent(id);
  let revision = 0;
  let busy = false;
  api(base + '/status').then(config => {
    if (!config.enabled) return;
    section.querySelector('[data-models]').textContent =
      `Baseline: ${config.models.baseline} · Candidate: ${config.models.candidate}`;
    section.hidden = false;
  }).catch(() => {});

  async function work(button, progress, action, success) {
    if (busy) return;
    busy = true;
    button.disabled = true;
    status.textContent = progress;
    const beforeAuth = revision;
    let isCurrent = () => revision === beforeAuth;
    try {
      await requireIdentity();
      const run = ++revision;
      const wallet = identity();
      isCurrent = () => run === revision && identity() === wallet;
      const data = await action(wallet, isCurrent);
      if (isCurrent()) {
        status.textContent = '';
        success?.();
        render(data);
      }
    } catch (error) {
      if (isCurrent()) status.textContent = error.message;
    } finally {
      busy = false;
      button.disabled = false;
    }
  }

  function render(data) {
    result.replaceChildren();
    if (!data) {
      open.reset();
      return;
    }
    open.elements.id.value = data.id;
    const label = document.createElement('p');
    label.textContent = `Replay ${data.id} · ${data.state} · ${data.baseline} → ${data.candidate}`;
    result.append(label);
    if (data.state === 'saved') {
      const run = document.createElement('button');
      run.type = 'button';
      run.textContent = 'Approve and run both models';
      run.onclick = () => work(run, 'Running verified inference on both models…',
        () => api(url(data.id) + '/run', {consent: true}));
      result.append(run);
    }
    if (data.state !== 'running') {
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = 'Remove replay';
      remove.onclick = () => work(remove, 'Removing replay…', async () => {
        await api(url(data.id), undefined, 'DELETE');
        return null;
      });
      result.append(remove);
    }
    if (data.summary) {
      const checks = {'passed-both':'passed both', 'started-failing':'started failing',
        'started-passing':'started passing', 'failed-both':'failed both'};
      const list = document.createElement('ul');
      for (const field of data.summary.fields) {
        const item = document.createElement('li');
        item.textContent = `${field.field} · ${field.changed ? 'value changed' : 'no value change detected'} · check ${checks[field.check]}`;
        list.append(item);
      }
      const details = document.createElement('details');
      const heading = document.createElement('summary');
      const evidence = document.createElement('pre');
      heading.textContent = 'Verified inference receipts';
      evidence.textContent = JSON.stringify({inputCommitment: data.inputCommitment, runs: data.summary.receipts}, null, 2);
      details.append(heading, evidence);
      result.append(list, details);
    }
  }

  capture.onsubmit = event => {
    event.preventDefault();
    const form = new FormData(capture);
    work(event.submitter, 'Verifying the protected host and sealing the request…', async (wallet, isCurrent) => {
      let checks;
      try { checks = JSON.parse(form.get('checks')); }
      catch { throw Error('Enter a valid JSON array of approved output checks.'); }
      const {parseUploadPins, submitSealed} = await import('./sealed-upload-client.mjs');
      const pins = parseUploadPins(await form.get('pins').text());
      if (!isCurrent()) throw Error('Wallet changed. Start a new replay with the intended wallet.');
      return submitSealed(api, wallet, pins, {prompt:form.get('prompt'), checks, consent:form.has('consent')},
        {base, purpose:inferenceReplayProtocol, plaintextLimit:48_000});
    }, () => capture.reset());
  };
  open.onsubmit = event => {
    event.preventDefault();
    const id = open.elements.id.value.trim();
    work(event.submitter, 'Loading replay…', () => api(url(id)));
  };
  return {clear() {
    revision++;
    status.textContent = '';
    result.replaceChildren();
    capture.reset();
    open.reset();
  }};
}
