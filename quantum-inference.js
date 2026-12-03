export function initQuantumInference({api, identity}) {
  const panel = document.querySelector('#quantum-inference');
  const form = panel.querySelector('form');
  const prompt = form.querySelector('textarea');
  const pinsFile = form.querySelector('input[type=file]');
  const consent = form.querySelector('input[type=checkbox]');
  const submit = form.querySelector('button');
  const status = panel.querySelector('[role=status]');
  const answer = panel.querySelector('[data-answer]');
  const base = '/api/quantum-inference';
  let generation = 0;

  async function refresh() {
    const current = ++generation;
    panel.hidden = true;
    answer.textContent = status.textContent = '';
    form.reset();
    if (!identity()) return;
    const state = await api(base + '/status').catch(() => null);
    if (current === generation) panel.hidden = state?.enabled !== true;
  }

  document.addEventListener('loom-identity-change', refresh);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const current = generation;
    const wallet = identity();
    if (!wallet || panel.hidden || !consent.checked || submit.disabled) return;
    submit.disabled = true;
    answer.textContent = '';
    status.textContent = 'Verifying the runtime and sealing your prompt…';
    try {
      const file = pinsFile.files[0];
      if (!file || file.size > 4096) throw Error('Choose the independently verified measurement file.');
      const [{parseUploadPins, submitSealed}, {inferenceProtocol}] = await Promise.all([
        import('./sealed-upload-client.mjs'), import('./sealed-upload-crypto.mjs')
      ]);
      const pins = parseUploadPins(await file.text());
      if (current !== generation) return;
      const result = await submitSealed(api, wallet, pins, {prompt: prompt.value, consent: true}, {
        base, purpose: inferenceProtocol, plaintextLimit: 8192, encryptedResponse: true
      });
      if (current !== generation) return;
      answer.textContent = result.answer;
      status.textContent = 'Verified Phala receipt ' + result.evidence.receiptId;
      prompt.value = '';
      consent.checked = false;
    } catch (error) {
      if (current === generation) status.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });
}
