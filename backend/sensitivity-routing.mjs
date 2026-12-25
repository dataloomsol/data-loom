import {z} from 'zod';

export const sensitivityInputs = ['uncertain', 'routine', 'customer-records', 'restricted'];
export const sensitivityInput = z.enum(sensitivityInputs);

export function selectSensitivityRoute(prompt, sensitivity, policy) {
  // These signals can increase protection. They never establish that a prompt is safe.
  const sensitiveSignal = /[\w.+-]+@[\w.-]+\.[a-z]{2,}|\b\d{3}-\d{2}-\d{4}\b|\b(?:\d[ -]?){13,19}\b|\b(?:customer\s+(?:id|record|address)|medical record|social security|api[ _-]?key|password)\b/i;
  const rule = sensitivity === 'restricted' || sensitivity === 'customer-records'
    ? 'declared-sensitive'
    : sensitiveSignal.test(prompt.normalize('NFKC')) ? 'sensitive-signal'
    : sensitivity === 'routine' ? 'declared-routine' : 'default-sensitive';
  return {rule, model: rule === 'declared-routine' ? policy.routine : policy.sensitive};
}
