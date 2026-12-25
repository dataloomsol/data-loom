import assert from 'node:assert/strict';
import test from 'node:test';
import {selectSensitivityRoute} from '../backend/sensitivity-routing.mjs';

test('sensitivity routing defaults to the protected model and escalates routine inputs with sensitive signals', () => {
  const policy = {routine: 'approved/economy', sensitive: 'approved/restricted'};
  for (const [prompt, label, rule] of [
    ['What are your hours?', 'routine', 'declared-routine'],
    ['What are your hours?', 'uncertain', 'default-sensitive'],
    ['Summarize this case.', 'customer-records', 'declared-sensitive'],
    ['Summarize this case.', 'restricted', 'declared-sensitive'],
    ['Reply to alice@example.com', 'routine', 'sensitive-signal'],
    ['Update this ｃｕｓｔｏｍｅｒ ID.', 'routine', 'sensitive-signal']
  ]) {
    assert.deepEqual(selectSensitivityRoute(prompt, label, policy), {
      rule, model: rule === 'declared-routine' ? policy.routine : policy.sensitive
    });
  }
});
