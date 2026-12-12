import {z} from 'zod';

const settings = z.object({capMicros:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)}).strict();

export async function installInferenceBudgets(app,{db,authenticated,bearer}){
 await db.query('CREATE TABLE IF NOT EXISTS inference_budgets(wallet TEXT PRIMARY KEY, cap BIGINT)');
 const lock = (tx,wallet)=>tx.one(`INSERT INTO inference_budgets(wallet,cap) VALUES(?,NULL)
  ON CONFLICT(wallet) DO UPDATE SET wallet=excluded.wallet RETURNING cap`,[wallet]);
 const committed = async(tx,wallet)=>BigInt((await tx.one(
  'SELECT COALESCE(SUM(spent),0) AS total FROM agent_grants WHERE buyer=?',[wallet])).total);
 const view = async(tx,wallet,cap)=>{
  const used=await committed(tx,wallet);
  return {currency:'USDC',capMicros:cap==null?null:String(cap),committedMicros:String(used),
   availableMicros:cap==null?null:String(BigInt(cap)-used)};
 };

 app.get('/api/my/inference-budget',authenticated,async(req,res)=>{
  res.json(await db.transaction(async tx=>{
   const {cap}=await lock(tx,req.wallet);
   return view(tx,req.wallet,cap);
  }));
 });
 app.post('/api/my/inference-budget',authenticated,async(req,res)=>{
  const {capMicros}=settings.parse(req.body);
  const result=await db.transaction(async tx=>{
   await lock(tx,req.wallet);
   const snapshot=await view(tx,req.wallet,capMicros);
   if(BigInt(snapshot.committedMicros)>BigInt(capMicros))return null;
   await tx.query('UPDATE inference_budgets SET cap=? WHERE wallet=?',[capMicros,req.wallet]);
   return snapshot;
  });
  if(!result)return res.status(409).json({error:'Budget cannot be lower than settled spend and active reservations'});
  res.json(result);
 });
 app.get('/api/agent/v1/inference-budget',bearer,async(req,res)=>{
  res.json(await db.transaction(async tx=>{
   const wallet=req.grant.buyer;
   const {cap}=await lock(tx,wallet);
   return view(tx,wallet,cap);
  }));
 });

 // The wallet row serializes new reservations across grants, including across server processes.
 return (grant,id,amount)=>db.transaction(async tx=>{
  const {cap}=await lock(tx,grant.buyer);
  if(cap!=null && await committed(tx,grant.buyer)+BigInt(amount)>BigInt(cap))return false;
  const updated=await tx.query(`UPDATE agent_grants SET pending=?,spent=spent+?
   WHERE id=? AND buyer=? AND revoked=0 AND (token_hash IS NOT DISTINCT FROM ? OR ?=1)
   AND pending IS NULL AND spent+?<=cap RETURNING id`,
  [id,amount,grant.id,grant.buyer,grant.token_hash,Number(Boolean(grant.browser)),amount]);
  return updated.rows.length===1;
 });
}
