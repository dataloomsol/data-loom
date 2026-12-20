import {z} from 'zod';
import {unpaused} from './consent-ledger.mjs';

const policy=z.strictObject({dataset:z.string().uuid(),amount:z.number().int().min(0).max(1_000_000_000),
  expires:z.number().int().nonnegative()});

export async function installDataCredit(app,{db,authenticated}){
  await db.query(`CREATE TABLE IF NOT EXISTS data_credit_offers(dataset TEXT PRIMARY KEY, commitment TEXT NOT NULL,
    owner TEXT NOT NULL, amount BIGINT NOT NULL, expires BIGINT NOT NULL)`);
  await db.query(`CREATE TABLE IF NOT EXISTS data_credit_redemptions(trial TEXT PRIMARY KEY, order_id TEXT UNIQUE NOT NULL,
    buyer TEXT NOT NULL, dataset TEXT NOT NULL, amount BIGINT NOT NULL)`);

  app.post('/api/my/data-credit',authenticated,async(req,res)=>{
    const {dataset,amount,expires}=policy.parse(req.body);
    if(amount>0 && (expires<=Date.now()||expires>Date.now()+365*86400000))
      return res.status(422).json({error:'Choose an expiry within the next 365 days.'});
    const saved=await db.one(`INSERT INTO data_credit_offers(dataset,commitment,owner,amount,expires)
      SELECT d.id,d.commitment,d.owner,?,? FROM datasets d WHERE d.id=? AND d.owner=?
        AND d.state IN ('draft','published') AND ${unpaused}
      ON CONFLICT(dataset) DO UPDATE SET commitment=excluded.commitment,owner=excluded.owner,
        amount=excluded.amount,expires=excluded.expires RETURNING dataset`,[amount,expires,dataset,req.wallet]);
    return saved?res.json({dataset,amount,expires}):res.sendStatus(404);
  });

  async function eligible(tx,dataset,buyer){
    const offer=await tx.one('SELECT amount FROM data_credit_offers WHERE dataset=? AND commitment=? AND owner=? AND expires>? AND amount>0',
      [dataset.id,dataset.commitment,dataset.owner,Date.now()]);
    if(!offer)return null;
    const trial=await tx.one(`SELECT t.id,t.price FROM trial_orders t WHERE t.buyer=? AND t.dataset=? AND t.commitment=?
      AND t.owner=? AND t.state='paid' AND t.signature IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM data_credit_redemptions r WHERE r.trial=t.id)
      ORDER BY t.price DESC,t.id LIMIT 1`,[buyer,dataset.id,dataset.commitment,dataset.owner]);
    if(!trial)return null;
    const amount=Math.min(Number(trial.price),Number(offer.amount),Number(dataset.price)-10000);
    return amount>0?{trial:trial.id,amount}:null;
  }
  async function reserve(tx,dataset,buyer,order,credit){
    const current=await eligible(tx,dataset,buyer);
    if(current?.trial!==credit.trial||current.amount!==credit.amount)return false;
    return Boolean(await tx.one(`INSERT INTO data_credit_redemptions(trial,order_id,buyer,dataset,amount)
      VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING RETURNING trial`,[credit.trial,order,buyer,dataset.id,credit.amount]));
  }
  return {eligible,reserve};
}
