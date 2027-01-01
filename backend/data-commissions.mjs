import {randomBytes, randomUUID} from 'node:crypto';
import {z} from 'zod';
import {hash, validWallet} from './security.mjs';
import {installSealedEndpoint} from './sealed-uploads.mjs';
import {buildPayment, verifyPayment} from './settlement.mjs';

const base = '/api/data-commissions';
const deliveryPurpose = 'dataloom-commission-delivery-xwing-v1';
const referralCode = z.string().regex(/^[a-f0-9]{32}$/);
const referralRate = 5;
const uuid = z.string().uuid();
const label = z.string().trim().min(1).max(100);
const terms = 'Private Data Commission v1. Internal evaluation only. No resale, redistribution, or training. The contributor retains ownership. Buyer signs a mainnet USDC payment after reviewing the coverage report. 70% contributor, 30% platform.';
const request = z.strictObject({
  contributor: z.string().refine(validWallet),
  brief: z.string().trim().min(10).max(2000),
  recordIdField: label,
  categoryField: label,
  quotas: z.array(z.strictObject({category: label, minimum: z.number().int().min(1).max(10000)})).min(1).max(30),
  price: z.number().int().min(10000).max(1000000000),
  consent: z.literal(true),
  referralCode: referralCode.optional()
}).refine(value => value.recordIdField !== value.categoryField &&
  new Set(value.quotas.map(quota => normalize(quota.category))).size === value.quotas.length &&
  value.quotas.reduce((sum, quota) => sum + quota.minimum, 0) <= 10000);
const gapRequest = z.strictObject({mission: uuid, source: uuid, contributor: z.string().refine(validWallet),
  brief: z.string().trim().min(10).max(2000), price: z.number().int().min(10000).max(1000000000), consent: z.literal(true)});
const delivery = z.strictObject({id: uuid, records: z.array(z.record(z.string(), z.json())).min(1).max(10000), consent: z.literal(true)});
const normalize = value => value.normalize('NFC').trim().toLowerCase();

export function assessCommission(records, {recordIdField, categoryField, quotas}) {
  const seen = new Set();
  const counts = new Map();
  let invalid = 0;
  let duplicates = 0;
  for (const row of records) {
    const id = Object.hasOwn(row, recordIdField) && row[recordIdField];
    const category = Object.hasOwn(row, categoryField) && row[categoryField];
    if (typeof id !== 'string' || !normalize(id) || typeof category !== 'string' || !normalize(category)) {
      invalid++;
      continue;
    }
    if (seen.has(normalize(id))) {
      duplicates++;
      continue;
    }
    seen.add(normalize(id));
    const key = normalize(category);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const coverage = quotas.map(({category, minimum}) => ({category, minimum, met: (counts.get(normalize(category)) || 0) >= minimum}));
  return {passed: !invalid && !duplicates && coverage.every(row => row.met), coverage, invalid, duplicates};
}

export async function installDataCommissions(app, {
  db, storage, env, approvedHost, payments, authenticated, attestationClient,
  build = buildPayment, verify = verifyPayment, collateralForQuote, missions
}) {
  const enabled = env.ENABLE_DATA_COMMISSIONS === 'true' && approvedHost && Boolean(attestationClient) && env.CONFIDENTIAL_RUNTIME === 'phala';
  const referrals = enabled && env.ENABLE_COMMISSION_REFERRALS === 'true' && payments;
  app.get(base + '/status', (_req, res) => res.json({enabled, payments: enabled && payments, referrals, referralPercent: referrals ? referralRate : null, terms}));
  if (!enabled) return;
  await db.query(`CREATE TABLE IF NOT EXISTS data_commissions (
    id TEXT PRIMARY KEY, buyer TEXT NOT NULL, contributor TEXT NOT NULL, spec TEXT NOT NULL,
    state TEXT NOT NULL, delivery TEXT, commitment TEXT, report TEXT, quote TEXT, signature TEXT UNIQUE,
    created BIGINT NOT NULL
  )`);
  await db.query(`CREATE TABLE IF NOT EXISTS commission_referral_codes (
    wallet TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE
  )`);
  await db.query(`CREATE TABLE IF NOT EXISTS commission_referrals (
    commission TEXT PRIMARY KEY REFERENCES data_commissions(id),
    recipient TEXT NOT NULL, amount BIGINT NOT NULL
  )`);
  await db.query('CREATE INDEX IF NOT EXISTS commission_referrals_recipient ON commission_referrals(recipient)');

  app.get(base + '/referrals', authenticated, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const code = await db.one('SELECT code FROM commission_referral_codes WHERE wallet=?', [req.wallet]);
    const {rows} = await db.query(`SELECT r.commission,r.amount,c.signature FROM commission_referrals r
      JOIN data_commissions c ON c.id=r.commission
      WHERE r.recipient=? AND c.state='paid' ORDER BY c.created DESC LIMIT 100`, [req.wallet]);
    res.json({code: code?.code ?? null, payouts: rows.map(row => ({...row, amount: String(row.amount)}))});
  });
  app.post(base + '/referrals', authenticated, async (req, res) => {
    if (!referrals) return res.status(503).json({error: 'New commission referrals are unavailable.'});
    const code = randomBytes(16).toString('hex');
    const inserted = await db.one(`INSERT INTO commission_referral_codes(wallet,code) VALUES(?,?)
      ON CONFLICT(wallet) DO NOTHING RETURNING code`, [req.wallet, code]);
    const row = inserted ?? await db.one('SELECT code FROM commission_referral_codes WHERE wallet=?', [req.wallet]);
    res.set('Cache-Control', 'no-store').json(row);
  });
  const get = req => db.one('SELECT * FROM data_commissions WHERE id=? AND (buyer=? OR contributor=?)',
    [uuid.parse(req.params.id), req.wallet, req.wallet]);
  const describe = row => {
    const {gap,...spec}=JSON.parse(row.spec);
    return {
      id: row.id, buyer: row.buyer, contributor: row.contributor, state: row.state,
      ...spec, ...(gap&&{kind:'gap-order'}), report: row.report && JSON.parse(row.report),
      payment: row.quote && {summary: JSON.parse(row.quote).summary, lastValidBlockHeight: JSON.parse(row.quote).lastValidBlockHeight},
      signature: row.signature, commitment: row.commitment, terms
    };
  };
  const sendQuote = (value, version, res) => {
    const quote = JSON.parse(value);
    if (quote.version !== version) return res.status(409).json({error: 'Use a wallet that supports the original checkout transaction version.'});
    return res.json(quote);
  };
  const conflict = res => res.status(409).json({error: 'This commission no longer allows that action.'});

  app.get(base, authenticated, async (req, res) => {
    const {rows} = await db.query(`SELECT c.*,r.recipient AS referral_recipient,r.amount AS referral_amount
      FROM data_commissions c LEFT JOIN commission_referrals r ON r.commission=c.id
      WHERE c.buyer=? OR c.contributor=? ORDER BY c.created DESC LIMIT 100`, [req.wallet, req.wallet]);
    res.json({commissions: rows.map(row => ({
      ...describe(row), ...(row.buyer === req.wallet && row.referral_recipient && {
        referral: {recipient: row.referral_recipient, amount: String(row.referral_amount)}
      })
    }))});
  });
  app.post(base, authenticated, async (req, res) => {
    const {contributor, consent, referralCode: code, ...spec} = request.parse(req.body);
    if (contributor === req.wallet) return res.status(400).json({error: 'Choose a different contributor wallet.'});
    if (code && !referrals) return res.status(503).json({error: 'New commission referrals are unavailable.'});
    const recipient = code ? (await db.one('SELECT wallet FROM commission_referral_codes WHERE code=?', [code]))?.wallet : null;
    if (code && (!recipient || [req.wallet, contributor, env.PLATFORM_WALLET].includes(recipient))) {
      return res.status(422).json({error: 'Referral code must belong to an independent, registered wallet.'});
    }
    const id = randomUUID();
    const row = await db.transaction(async tx => {
      const row = await tx.one(`INSERT INTO data_commissions(id,buyer,contributor,spec,state,created)
        VALUES(?,?,?,?,'requested',?) RETURNING *`, [id, req.wallet, contributor, JSON.stringify(spec), Date.now()]);
      if (recipient) {
        await tx.query('INSERT INTO commission_referrals(commission,recipient,amount) VALUES(?,?,?)',
          [id, recipient, Math.floor(spec.price * referralRate / 100)]);
      }
      return row;
    });
    res.status(201).json(describe(row));
  });
  app.post(base + '/gap-orders', authenticated, async (req, res) => {
    const {mission,source,contributor,brief,price}=gapRequest.parse(req.body);
    if(contributor===req.wallet)return res.status(400).json({error:'Choose a different contributor wallet.'});
    const row=await db.transaction(async tx=>{
      const gap=await missions?.prepareGap(tx,{mission,buyer:req.wallet,source,price});
      if(!gap)return null;
      const spec={brief,price,gap,recordIdField:gap.goal.idField,categoryField:gap.goal.categoryField,
        quotas:[{category:gap.goal.category,minimum:gap.entry.missing}]};
      return tx.one(`INSERT INTO data_commissions(id,buyer,contributor,spec,state,created)
        VALUES(?,?,?,?,'requested',?) ON CONFLICT(id) DO NOTHING RETURNING *`,
        [mission,req.wallet,contributor,JSON.stringify(spec),Date.now()]);
    });
    return row ? res.status(201).json(describe(row)) :
      res.status(409).json({error:'This mission cannot fund that gap order, or already has one.'});
  });
  app.post(base + '/:id/claim', authenticated, async (req, res) => {
    z.strictObject({consent: z.literal(true)}).parse(req.body);
    const row = await db.one("UPDATE data_commissions SET state='collecting' WHERE id=? AND contributor=? AND state='requested' RETURNING *",
      [uuid.parse(req.params.id), req.wallet]);
    return row ? res.json(describe(row)) : conflict(res);
  });
  installSealedEndpoint(app, {base: base + '/delivery', purpose: deliveryPurpose, enabled, authenticated, attestationClient, collateralForQuote, plaintextLimit: 512 * 1024,
    async accept(req, res, body) {
      const {id, records} = delivery.parse(body);
      const row = await db.one('SELECT * FROM data_commissions WHERE id=? AND contributor=?', [id, req.wallet]);
      if (!row || row.contributor !== req.wallet || row.state !== 'collecting') return conflict(res);
      const spec=JSON.parse(row.spec);
      const report=assessCommission(records,spec);
      if(spec.gap){
        const excluded=await missions.gapExclusions(spec.gap,row.buyer).catch(()=>null);
        if(!excluded)return res.status(409).json({error:'One of the approved dataset versions is unavailable.'});
        const passed=report.passed && records.length===spec.gap.entry.missing &&
          records.every(item=>!excluded.has(normalize(item[spec.recordIdField])));
        if(!passed){
          const rejected=await db.one("UPDATE data_commissions SET state='gap-rejected' WHERE id=? AND state='collecting' RETURNING id",[row.id]);
          return rejected ? res.status(422).json({error:'Delivery did not meet the gap order requirements.'}) : conflict(res);
        }
      }else if(!report.passed)return res.json({report});
      const object = randomUUID();
      const salt = randomBytes(32).toString('hex');
      const commitment = hash(JSON.stringify([row.id, salt, records]));
      let saved;
      try {
        await storage.put(object, {records, salt});
        saved = await db.one("UPDATE data_commissions SET state='qualified',delivery=?,commitment=?,report=? WHERE id=? AND state='collecting' RETURNING *",
          [object, commitment, JSON.stringify(report), row.id]);
      } finally {
        if(!saved)await Promise.resolve().then(()=>storage.remove(object)).catch(()=>{});
      }
      return saved ? res.json(describe(saved)) : conflict(res);
    }
  });
  app.post(base + '/:id/checkout', authenticated, async (req, res) => {
    const {version} = z.strictObject({accept: z.literal(true), version: z.union([z.literal(0), z.literal(1)])}).parse(req.body);
    const row = await get(req);
    if (!row || row.buyer !== req.wallet || !['qualified', 'checkout'].includes(row.state)) return conflict(res);
    if (!payments) return res.status(503).json({error: 'Commission payments are unavailable.'});
    if (row.quote) return sendQuote(row.quote, version, res);
    const {gap,price}=JSON.parse(row.spec);
    if(gap&&!await missions.gapExclusions(gap,row.buyer).catch(()=>null))return conflict(res);
    const referral = await db.one('SELECT recipient,amount FROM commission_referrals WHERE commission=?', [row.id]);
    const quote = {...await build({buyer: row.buyer, seller: row.contributor, platform: env.PLATFORM_WALLET,
      price, ...(referral && {referral}), id: row.id, commitment: row.commitment, license: terms, version, rpcUrl: env.SOLANA_RPC_URL}), version};
    const issued = await db.one("UPDATE data_commissions SET state='checkout',quote=? WHERE id=? AND state='qualified' RETURNING quote",
      [JSON.stringify(quote), row.id]);
    const current = issued || await get(req);
    return current?.quote ? sendQuote(current.quote, version, res) : conflict(res);
  });
  app.post(base + '/:id/confirm', authenticated, async (req, res) => {
    const {signature} = z.strictObject({signature: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{80,90}$/)}).parse(req.body);
    const row = await get(req);
    if (!row || row.buyer !== req.wallet || !row.quote || (row.signature && row.signature !== signature)) return conflict(res);
    if (row.signature) return res.json(describe(row));
    try {
      await verify(signature, JSON.parse(row.quote).message, env.SOLANA_RPC_URL);
    } catch {
      return res.status(409).json({error: 'Payment verification is pending or the signature does not match this commission.'});
    }
    const paid = await db.one("UPDATE data_commissions SET state='paid',signature=? WHERE id=? AND state='checkout' RETURNING *", [signature, row.id]);
    const current = paid || await get(req);
    return current?.signature === signature ? res.json(describe(current)) : conflict(res);
  });
  app.get(base + '/:id/download', authenticated, async (req, res) => {
    const row = await get(req);
    if (!row || row.buyer !== req.wallet || row.state !== 'paid') return res.sendStatus(404);
    const result = await storage.get(row.delivery);
    if (hash(JSON.stringify([row.id, result.salt, result.records])) !== row.commitment) throw Error('Commission commitment mismatch');
    res.set({'Cache-Control': 'no-store', 'Content-Disposition': `attachment; filename="commission-${row.id}.json"`})
      .json({records: result.records, salt: result.salt, commitment: row.commitment, terms});
  });
}
