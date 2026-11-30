import {randomBytes,randomUUID} from 'node:crypto';
import {z} from 'zod';
import {verifiedCompletion} from './phala-inference.mjs';
import {hash,validWallet} from './security.mjs';

const base='/api/what-if-inference';
const facts=['complianceCertificate','insuranceEvidence','businessRegistration'];
const field=z.enum(facts);
const status=z.enum(['clear','review']);
const policySchema=z.strictObject({
 supplier:z.string().refine(validWallet),
 version:z.string().trim().regex(/^[A-Za-z0-9._-]{1,64}$/),
 policy:z.string().trim().min(20).max(3000),
 facts:z.strictObject({complianceCertificate:z.boolean(),insuranceEvidence:z.boolean(),businessRegistration:z.boolean()}),
 changes:z.array(field).min(1).max(3),
 consent:z.literal(true),
});
const guidance={
 complianceCertificate:'Provide a valid compliance certificate.',
 insuranceEvidence:'Provide valid proof of insurance.',
 businessRegistration:'Provide valid business registration.',
};

export async function installWhatIfInference(app,{db,storage,authenticated,env,protectedRuntime,infer=verifiedCompletion}){
 await db.query(`CREATE TABLE IF NOT EXISTS what_if_cases (
  id TEXT PRIMARY KEY, reviewer TEXT NOT NULL, supplier TEXT NOT NULL, version TEXT NOT NULL, model TEXT NOT NULL,
  policy_digest TEXT NOT NULL, policy_object TEXT NOT NULL, result_object TEXT NOT NULL, state TEXT NOT NULL,
  UNIQUE(reviewer,supplier,version))`);
 await db.query('CREATE TABLE IF NOT EXISTS what_if_slots (scope TEXT PRIMARY KEY)');
 const ready=()=>!!(protectedRuntime&&env.CONFIDENTIAL_RUNTIME==='phala'&&env.CONFIDENTIAL_READY==='true'&&env.PHALA_STARTUP_RECEIPT&&env.PHALA_AI_API_KEY&&env.PHALA_MODEL);
 const get=id=>db.one('SELECT * FROM what_if_cases WHERE id=?',[z.string().uuid().parse(id)]);
 const notFound=res=>res.status(404).json({error:'Supplier case not found.'});
 const safeView=async(row,wallet)=>({
  id:row.id,role:row.supplier===wallet?'supplier':'reviewer',version:row.version,model:row.model,
  policyCommitment:row.policy_digest,state:row.state,
  ...(row.state==='complete'&&row.supplier===wallet?{result:await storage.get(row.result_object)}:{}),
 });
 app.get(base+'/status',(_req,res)=>res.json({enabled:ready(),scenario:'supplier-onboarding',runsPerCase:1}));
 app.post(base,authenticated,async(req,res)=>{
  if(!ready())return res.status(503).json({error:'Verified confidential inference is unavailable.'});
  const data=policySchema.parse(req.body);
  if(data.supplier===req.wallet||new Set(data.changes).size!==data.changes.length||data.changes.some(key=>data.facts[key])){
   return res.status(400).json({error:'Use a separate supplier wallet and select distinct evidence that is currently missing.'});
  }
  const id=randomUUID(),resultObject=randomUUID(),model=env.PHALA_MODEL;
  const salt=randomBytes(32).toString('hex');
  const input={policy:data.policy,facts:data.facts,changes:data.changes};
  const digest=hash(JSON.stringify([salt,id,data.version,model,input]));
  await storage.put(id,{...input,salt});
  let inserted;
  try{inserted=await db.one(`INSERT INTO what_if_cases
   (id,reviewer,supplier,version,model,policy_digest,policy_object,result_object,state)
   VALUES(?,?,?,?,?,?,?,?,'open') ON CONFLICT DO NOTHING RETURNING *`,
    [id,req.wallet,data.supplier,data.version,model,digest,id,resultObject]);
  }catch(error){await storage.remove(id).catch(()=>{});throw error;}
  if(!inserted){
   await storage.remove(id).catch(()=>{});
   return res.status(409).json({error:'A case already exists for this reviewer, supplier, and policy version.'});
  }
  res.status(201).json(await safeView(inserted,req.wallet));
 });
 app.get(base+'/:id',authenticated,async(req,res)=>{
  const row=await get(req.params.id);
  if(!row||![row.reviewer,row.supplier].includes(req.wallet))return notFound(res);
  res.json(await safeView(row,req.wallet));
 });
 app.post(base+'/:id/run',authenticated,async(req,res)=>{
  z.strictObject({consent:z.literal(true)}).parse(req.body);
  const row=await get(req.params.id);
  if(!row||row.supplier!==req.wallet)return notFound(res);
  if(row.state!=='open')return res.json(await safeView(row,req.wallet));
  if(!ready()||env.PHALA_MODEL!==row.model)return res.status(503).json({error:'The approved inference model is unavailable.'});
  const claim=await db.transaction(async tx=>{
   const current=await tx.one("UPDATE what_if_cases SET state='running' WHERE id=? AND state='open' RETURNING id",[row.id]);
   if(!current)return 'claimed';
   const scope=hash(JSON.stringify([row.reviewer,row.supplier,Math.floor(Date.now()/86400000)]));
   if(!await tx.one('INSERT INTO what_if_slots(scope) VALUES(?) ON CONFLICT DO NOTHING RETURNING scope',[scope])){
    await tx.query("UPDATE what_if_cases SET state='open' WHERE id=?",[row.id]);
    return 'limited';
   }
   return 'ready';
  });
  if(claim==='limited')return res.status(429).json({error:'One analysis per reviewer and supplier is allowed per UTC day.'});
  if(claim==='claimed')return res.json(await safeView(await get(row.id),req.wallet));
  let stored=false;
  try{
   const {policy,facts:baseline,changes,salt}=await storage.get(row.policy_object);
   if(hash(JSON.stringify([salt,row.id,row.version,row.model,{policy,facts:baseline,changes}]))!==row.policy_digest)throw Error('Policy commitment mismatch');
   const receipts=[];
   async function evaluate(evidence){
    const result=await infer({env,model:row.model,messages:[
     {role:'system',content:'Evaluate supplier onboarding using the reviewer policy and the supplied boolean facts. Apply the same policy every time. Return exactly clear or review. Never include analysis, thresholds, policy text, or facts in the response.'},
     {role:'user',content:JSON.stringify({reviewerPolicy:policy,supplierEvidence:evidence})}
    ]});
    const {provider,receiptId,verifiedAt}=result.evidence||{};
    if(provider!=='phala'||!receiptId||receipts.some(r=>r.receiptId===receiptId))throw Error('Verified receipt required');
    receipts.push({receiptId,verifiedAt});
    return status.parse(result.answer.trim());
   }
   let release={outcome:'no-approved-change',guidance:null};
   const initial=await evaluate(baseline);
   if(initial==='clear')release={outcome:'baseline-clear',guidance:null};
   else{
    let chosen;
    for(const change of changes){
     if(await evaluate({...baseline,[change]:true})==='clear'&&!chosen)chosen=change;
    }
    if(chosen)release={outcome:'approved-change',guidance:guidance[chosen]};
   }
   const resultSalt=randomBytes(32).toString('hex');
   const commitment=hash(JSON.stringify([resultSalt,row.id,row.model,row.policy_digest,release,receipts]));
   await storage.put(row.result_object,{...release,receipt:{model:row.model,policyVersion:row.version,policyCommitment:row.policy_digest,
    resultCommitment:commitment,salt:resultSalt,runs:receipts}});
   stored=true;
   const done=await db.one("UPDATE what_if_cases SET state='complete' WHERE id=? AND state='running' RETURNING *",[row.id]);
   return res.json(await safeView(done,req.wallet));
  }catch{
   const failed=await db.one("UPDATE what_if_cases SET state='failed' WHERE id=? AND state='running' RETURNING id",[row.id]);
   if(failed&&stored)await storage.remove(row.result_object).catch(()=>{});
   return res.status(422).json({error:'The verified analysis did not complete. No result was released.'});
  }
 });
}
