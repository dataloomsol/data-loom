import assert from 'node:assert/strict';
import test from 'node:test';
import {runModelHandoff} from '../backend/model-handoff.mjs';

const policy = {extractor: 'approved/extractor', reviewer: 'approved/reviewer'};
const evidence = receiptId => ({provider: 'phala', receiptId});

test('reviewer receives only ambiguous candidates and each step has a receipt', async () => {
  const prompt = 'Private invoice text with customer details';
  const result = await runModelHandoff({prompt, policy, async complete({model, messages}) {
    if (model === policy.extractor) {
      assert.equal(messages[1].content, prompt);
      return {answer: '{"invoiceNumber":["INV-3"],"total":["5.00",10],"currency":[]}', evidence: evidence('extract')};
    }
    assert.equal(model, policy.reviewer);
    assert.deepEqual(JSON.parse(messages[1].content), {total: [5,10]});
    return {answer: '```json\n{"total":null}\n```', evidence: evidence('review')};
  }});
  assert.deepEqual(result.steps.map(step => step.evidence.receiptId), ['extract', 'review']);
  assert.deepEqual(JSON.parse(result.answer).total, {value: null, status: 'unresolved'});
});

test('clear candidates skip review and missing review evidence withholds the result', async () => {
  let calls = 0;
  const result = await runModelHandoff({prompt: 'invoice', policy, async complete() {
    calls++;
    return {answer: '{"invoiceNumber":[],"total":[5],"currency":["USD"]}', evidence: evidence('extract')};
  }});
  assert.equal(calls, 1);
  assert.equal(result.steps.length, 1);
  await assert.rejects(runModelHandoff({prompt: 'invoice', policy, async complete({model}) {
    return model === policy.extractor
      ? {answer: '{"invoiceNumber":[],"total":["5.00",10],"currency":[]}', evidence: evidence('extract')}
      : {answer: '{"total":0}'};
  }}), /verified Phala evidence/);
});
