export function initQuantumInference({api, identity, panelId = 'quantum-inference', base = '/api/quantum-inference'}) {
  const panel = document.getElementById(panelId);
  const form = panel.querySelector('form');
  const prompt = form.querySelector('textarea');
  const pinsFile = form.querySelector('input[type=file]');
  const consent = form.querySelector('input[type=checkbox]');
  const submit = form.querySelector('button');
  const status = panel.querySelector('[role=status]');
  const answer = panel.querySelector('[data-answer]');
  const model = form.querySelector('select:not([name=sensitivity])');
  const secondOpinion = panelId === 'private-second-opinion';
  const retryButton = form.querySelector('[data-second-opinion-retry]');
  const alternateAnswer = panel.querySelector('[data-alternate-answer]');
  let retryToken;
  let originalPrompt;
  const clearRetry = () => {
    retryToken = originalPrompt = undefined;
    if (retryButton) retryButton.hidden = true;
  };
  prompt.addEventListener('input', clearRetry);
  const handoff = panelId === 'confidential-model-handoff';
  const sensitivity = form.elements.namedItem('sensitivity');
  let generation = 0;

  async function refresh() {
    const current = ++generation;
    panel.hidden = true;
    answer.textContent = status.textContent = '';
    form.reset();
    clearRetry();
    if (alternateAnswer) alternateAnswer.textContent = '';
    if (!identity()) return;
    const state = await api(base + '/status').catch(() => null);
    if (current !== generation || state?.enabled !== true) return;
    if (model) {
      if (!state.models?.length) return;
      model.replaceChildren(...state.models.map(value => new Option(value, value)));
    }
    panel.hidden = false;
  }

  document.addEventListener('loom-identity-change', refresh);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const current = generation;
    const wallet = identity();
    const retry = event.submitter === retryButton && secondOpinion;
    if (retry && (!retryToken || originalPrompt !== prompt.value)) return;
    if (!wallet || panel.hidden || !consent.checked || submit.disabled) return;
    submit.disabled = true;
    if (!retry) answer.textContent = '';
    if (alternateAnswer) alternateAnswer.textContent = '';
    const selectedRetry = retry ? retryToken : undefined;
    const submittedPrompt = prompt.value;
    clearRetry();
    status.textContent = 'Verifying the runtime and sealing your prompt…';
    try {
      const file = pinsFile.files[0];
      if (!file || file.size > 4096) throw Error('Choose the independently verified measurement file.');
      const [{parseUploadPins, submitSealed}, {inferenceProtocol, uncensoredInferenceProtocol, sensitivityRoutingProtocol, modelHandoffProtocol, secondOpinionProtocol}] = await Promise.all([
        import('./sealed-upload-client.mjs'), import('./sealed-upload-crypto.mjs')
      ]);
      const pins = parseUploadPins(await file.text());
      if (current !== generation) return;
      const result = await submitSealed(api, wallet, pins, {prompt: submittedPrompt, consent: true, ...(selectedRetry && {retry: selectedRetry}), ...(model && {model: model.value}), ...(sensitivity && {sensitivity: sensitivity.value})}, {
        base, purpose: secondOpinion ? secondOpinionProtocol : handoff ? modelHandoffProtocol : sensitivity ? sensitivityRoutingProtocol : model ? uncensoredInferenceProtocol : inferenceProtocol, plaintextLimit: 8192, encryptedResponse: true
      });
      if (current !== generation) return;
      if (secondOpinion) {
        const output = retry ? alternateAnswer : answer;
        output.textContent = result.model + ' · ' + result.evidence.receiptId + '\n' + result.answer;
        status.textContent = 'Verified Phala receipt.';
        if (result.retryToken && prompt.value === submittedPrompt) {
          retryToken = result.retryToken;
          originalPrompt = submittedPrompt;
          retryButton.hidden = false;
          consent.checked = false;
        }
        return;
      }
      answer.textContent = result.answer;
      status.textContent = result.steps ? result.steps.map(({stage, model, evidence}) =>
        stage + ' · ' + model + ' · ' + evidence.receiptId).join(' | ') : 'Verified Phala receipt ' + result.evidence.receiptId +
        (result.routing ? ' · ' + result.routing.model + ' · ' + result.routing.rule : '');
      prompt.value = '';
      consent.checked = false;
    } catch (error) {
      if (current === generation) status.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });
}
