const base = '/api/private-circuit-tracing';

export function initPrivateCircuitTracing({api, requireIdentity, identity}) {
  const panel = document.querySelector('#private-circuit-tracing');
  const form = panel.querySelector('form');
  const prompt = form.querySelector('textarea');
  const output = panel.querySelector('ol');
  const download = panel.querySelector('[data-trace-download]');
  const status = panel.querySelector('[role=status]');
  const submit = form.querySelector('button');
  let epoch = 0;
  let running = false;
  let summary;

  function clearSummary() {
    summary = undefined;
    output.replaceChildren();
    download.hidden = true;
  }

  async function refresh() {
    const current = ++epoch;
    if (!identity()) {
      panel.hidden = true;
      clearSummary();
      status.textContent = '';
      form.reset();
      return;
    }
    try {
      const answer = await api(base + '/status');
      if (current === epoch) panel.hidden = answer.enabled !== true;
    } catch {
      if (current === epoch) panel.hidden = true;
    }
  }

  document.addEventListener('loom-identity-change', refresh);
  download.addEventListener('click', () => {
    if (!summary) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(summary, null, 2)], {type: 'application/json'}));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'data-loom-circuit-summary.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (running) return;
    running = true;
    submit.disabled = true;
    clearSummary();
    let wallet;
    try {
      await requireIdentity();
      wallet = identity();
      const file = form.querySelector('input[type=file]').files[0];
      if (!file || file.size > 4096) throw Error('Choose independently verified measurement JSON.');
      if (!form.querySelector('input[type=checkbox]').checked) throw Error('Authorize the summary before running.');
      status.textContent = 'Verifying protected runtime and sealing prompt…';
      const current = epoch;
      const {parseUploadPins, submitSealed, verifyBoundQuote, circuitProtocol, circuitResultProtocol} =
        await import('./sealed-upload-client.mjs');
      const pins = parseUploadPins(await file.text());
      const result = await submitSealed(api, wallet, pins, {prompt: prompt.value, consent: true}, {
        base, purpose: circuitProtocol, plaintextLimit: 4096,
        async verifyResult({report, attestation}, collateral, descriptor) {
          try {
            if (report.id !== descriptor.id || report.format !== circuitResultProtocol) throw Error('Incorrect trace identifier');
            const data = new TextEncoder().encode(JSON.stringify(report));
            await verifyBoundQuote(attestation.quote, collateral, pins, data, circuitResultProtocol);
          } catch {
            throw Error('The trace summary could not be verified.');
          }
        }
      });
      if (identity() !== wallet || current !== epoch) return;
      summary = result;
      for (const {layer, feature, relativeInfluence} of result.report.features) {
        const row = document.createElement('li');
        row.textContent = `Layer ${layer}, feature ${feature} · ${relativeInfluence} relative influence`;
        output.append(row);
      }
      download.hidden = false;
      prompt.value = '';
      status.textContent = result.report.features.length
        ? 'Attested feature summary ready.'
        : 'The attested run found no ranked features to release.';
    } catch (error) {
      if (!wallet || identity() === wallet) status.textContent = error.message;
    } finally {
      running = false;
      submit.disabled = false;
    }
  });
}
