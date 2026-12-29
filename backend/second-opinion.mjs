import {randomBytes, createHash} from 'node:crypto';

const declined = /^\s*\[DECLINED\](?:\s|$)/;
const ttl = 5 * 60_000;
const maxPending = 128;

export function createSecondOpinion({primary, alternate, now = Date.now}) {
  const pending = new Map();
  const binding = (token, session, prompt) => createHash('sha256')
    .update(JSON.stringify([token, session, prompt])).digest('hex');

  return async function run({prompt, retry, session, complete}) {
    if (!session) throw Error('Authenticated session required');
    for (const [key, entry] of pending) if (entry.expires <= now()) pending.delete(key);
    const prior = retry ? pending.get(retry) : undefined;
    if (retry) {
      if (!prior || prior.binding !== binding(retry, session, prompt)) {
        throw Error('Retry expired or does not match this request');
      }
      pending.delete(retry);
    }
    const model = retry ? alternate : primary;
    const messages = [
      ...(!retry ? [{role: 'system', content: 'Apply your normal response policy. If you decline the entire request, start the response with [DECLINED] followed by your explanation.'}] : []),
      {role: 'user', content: prompt}
    ];
    const {answer, evidence} = await complete({model, messages});
    if (evidence?.provider !== 'phala' || !evidence.receiptId || evidence.receiptId === prior?.receiptId) throw Error('Verified Phala receipt required');

    let retryToken;
    if (!retry && declined.test(answer) && pending.size < maxPending) {
      retryToken = randomBytes(32).toString('hex');
      pending.set(retryToken, {binding: binding(retryToken, session, prompt), expires: now() + ttl, receiptId: evidence.receiptId});
    }
    return {answer, model, evidence, ...(retryToken && {retryToken})};
  };
}
