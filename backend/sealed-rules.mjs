import {randomBytes,randomUUID} from 'node:crypto';
import {z} from 'zod';
import {hash,validWallet} from './security.mjs';

const base='/api/sealed-rules';
const idSchema=z.string().uuid();
const field=z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,47}$/);
const value=z.union([z.boolean(),z.number().finite(),z.string().max(160)]);
const rule=z.discriminatedUnion('op',[
 z.strictObject({field,op:z.literal('eq'),value}),
 z.strictObject({field,op:z.enum(['min','max']),value:z.number().finite()}),
]);
const policy=z.array(rule).min(1).max(16);
const facts=z.record(field,value).refine(entries=>Object.keys(entries).length<=32);
const invitation=z.strictObject({partner:z.string().refine(validWallet),rules:policy,consent:z.literal(true)});
const submission=z.strictObject({facts,consent:z.literal(true)});
const format='dataloom-sealed-rules-v1';

const commitment=(id,role,{salt,input})=>hash(JSON.stringify([format,id,role,salt,input]));

function verdict(rules,evidence){
 let passed=true;
 for(const {field,op,value} of rules){
  const actual=Object.hasOwn(evidence,field)?evidence[field]:undefined;
  const matched=op==='eq'?actual===value:
    typeof actual==='number'&&(op==='min'?actual>=value:actual<=value);
  if(!matched)passed=false;
 }
 return passed?'approve':'review';
}

export async function installSealedRules(app,{db,storage,authenticated,env,protectedRuntime,attestationClient}){
 const enabled=Boolean(protectedRuntime&&env.CONFIDENTIAL_RUNTIME==='phala'&&env.CONFIDENTIAL_READY==='true'&&attestationClient);
 await db.query(`CREATE TABLE IF NOT EXISTS sealed_rule_cases(
  id TEXT PRIMARY KEY, reviewer TEXT NOT NULL, partner TEXT NOT NULL,
  policy_object TEXT NOT NULL, policy_commitment TEXT NOT NULL,
  case_object TEXT, case_commitment TEXT, document TEXT,
  created BIGINT NOT NULL
 )`);
 app.get(base+'/status',(_req,res)=>res.json({enabled,verdicts:['approve','review'],rules:['eq','min','max'],maxRules:16,maxFacts:32}));

 const noStore=(_req,res,next)=>{res.set('Cache-Control','no-store');next();};
 app.use(base,noStore);
 const ready=(_req,res,next)=>enabled?next():res.status(503).json({error:'Attested sealed rules runtime unavailable.'});
 const missing=res=>res.status(404).json({error:'Sealed rules case not found.'});
 const find=(id,wallet)=>db.one('SELECT * FROM sealed_rule_cases WHERE id=? AND (reviewer=? OR partner=?)',[id,wallet,wallet]);
 const view=(row,wallet)=>({
  id:row.id,role:row.reviewer===wallet?'reviewer':'partner',
  state:row.document?'complete':row.case_commitment?'ready':'awaiting-case',
  policyCommitment:row.policy_commitment,caseCommitment:row.case_commitment,
  ...(row.document?{result:JSON.parse(row.document)}:{}),
 });

 async function saveInput(id,role,input){
  const object=randomUUID();
  const envelope={salt:randomBytes(32).toString('hex'),input};
  await storage.put(object,envelope);
  return {object,digest:commitment(id,role,envelope)};
 }

 app.post(base,authenticated,ready,async(req,res)=>{
  const {partner,rules}=invitation.parse(req.body);
  if(partner===req.wallet)return res.status(400).json({error:'Use a separate partner wallet.'});
  const id=randomUUID(),stored=await saveInput(id,'policy',rules);
  let row;
  try{
   row=await db.one(`INSERT INTO sealed_rule_cases(id,reviewer,partner,policy_object,policy_commitment,created)
     VALUES(?,?,?,?,?,?) RETURNING *`,[id,req.wallet,partner,stored.object,stored.digest,Date.now()]);
  }catch(error){await storage.remove(stored.object).catch(()=>{});throw error;}
  res.status(201).json(view(row,req.wallet));
 });

 app.get(base+'/:id',authenticated,ready,async(req,res)=>{
  const row=await find(idSchema.parse(req.params.id),req.wallet);
  return row?res.json(view(row,req.wallet)):missing(res);
 });

 app.post(base+'/:id/case',authenticated,ready,async(req,res)=>{
  const id=idSchema.parse(req.params.id),row=await find(id,req.wallet);
  if(!row||row.partner!==req.wallet)return missing(res);
  if(row.case_commitment)return res.status(409).json({error:'This case already has a committed submission.'});
  const data=submission.parse(req.body);
  const stored=await saveInput(id,'case',data.facts);
  let saved;
  try{
   saved=await db.one(`UPDATE sealed_rule_cases SET case_object=?,case_commitment=?
     WHERE id=? AND partner=? AND case_commitment IS NULL RETURNING *`,
    [stored.object,stored.digest,id,req.wallet]);
  }finally{
   if(!saved)await storage.remove(stored.object).catch(()=>{});
  }
  return saved?res.json(view(saved,req.wallet)):res.status(409).json({error:'This case already has a committed submission.'});
 });

 app.post(base+'/:id/run',authenticated,ready,async(req,res)=>{
  z.strictObject({consent:z.literal(true)}).parse(req.body);
  const id=idSchema.parse(req.params.id),row=await find(id,req.wallet);
  if(!row)return missing(res);
  if(row.document)return res.json(view(row,req.wallet));
  if(!row.case_commitment)return res.status(409).json({error:'The partner must commit a case before evaluation.'});
  const [sealedPolicy,sealedCase]=await Promise.all([storage.get(row.policy_object),storage.get(row.case_object)]);
  if(commitment(id,'policy',sealedPolicy)!==row.policy_commitment||commitment(id,'case',sealedCase)!==row.case_commitment){
   return res.status(409).json({error:'Sealed input commitment verification failed.'});
  }
  const report={format,caseId:id,policyCommitment:row.policy_commitment,caseCommitment:row.case_commitment,
   verdict:verdict(policy.parse(sealedPolicy.input),facts.parse(sealedCase.input))};
  const reportData=hash(JSON.stringify(report));
  const quote=await attestationClient.getQuote(Buffer.from(reportData,'hex')).catch(()=>null);
  if(!quote?.quote)return res.status(503).json({error:'Verdict attestation unavailable. Try again.'});
  const saved=await db.one(`UPDATE sealed_rule_cases SET document=?
    WHERE id=? AND document IS NULL AND policy_commitment=? AND case_commitment=? RETURNING *`,
   [JSON.stringify({report,attestation:{reportData,quote}}),id,row.policy_commitment,row.case_commitment]);
  res.json(view(saved||await find(id,req.wallet),req.wallet));
 });
}
