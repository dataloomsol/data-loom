import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {hash,validWallet} from './security.mjs';
import {unpaused} from './consent-ledger.mjs';

const base='/api/agent-data-escrow';
const uuid=z.string().uuid();
const field=z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/);
const proposal=z.strictObject({
  dataset:uuid,agent:z.string().refine(validWallet),left:field,right:field,
  minutes:z.number().int().min(1).max(60),consent:z.literal(true)
}).refine(value=>value.left!==value.right);

export function compareEscrowFields(content,{left,right}){
  const rows=z.array(z.record(z.string(),z.unknown())).min(10).max(10000).parse(JSON.parse(content));
  let leftLower=0,rightLower=0,equal=0;
  for(const row of rows){
    const a=Object.hasOwn(row,left)?row[left]:undefined;
    const b=Object.hasOwn(row,right)?row[right]:undefined;
    if(!Number.isFinite(a)||!Number.isFinite(b)) throw Error('Comparison requires finite numeric values');
    if(a<b) leftLower++;
    else if(b<a) rightLower++;
    else equal++;
  }
  return {leftLower,rightLower,equal};
}

export async function installAgentDataEscrow(app,{db,storage,env,authenticated,approvedHost,protectedRuntime,attestationClient}){
  const enabled=Boolean(env.ENABLE_AGENT_DATA_ESCROW==='true'&&approvedHost&&protectedRuntime&&attestationClient);
  app.get(base+'/status',(_req,res)=>res.json({enabled,operation:'compare-numeric-fields-v1',maxMinutes:60}));
  if(!enabled) return;

  await db.query(`CREATE TABLE IF NOT EXISTS agent_data_escrow_jobs (
    id TEXT PRIMARY KEY, buyer TEXT NOT NULL, owner TEXT NOT NULL, agent TEXT NOT NULL,
    agreement TEXT NOT NULL, digest TEXT NOT NULL, expires BIGINT NOT NULL, state TEXT NOT NULL
  )`);
  const source=(client,dataset,buyer)=>client.one(`SELECT d.owner,d.commitment FROM datasets d
    WHERE d.id=? AND ${unpaused}
    AND EXISTS (SELECT 1 FROM licenses l WHERE l.dataset=d.id AND l.buyer=?)
    AND NOT EXISTS (SELECT 1 FROM data_recalls r WHERE r.dataset=d.id)`,[dataset,buyer]);

  app.post(base,authenticated,async(req,res)=>{
    const {dataset,agent,left,right,minutes}=proposal.parse(req.body);
    const version=await source(db,dataset,req.wallet);
    if(!version) return res.sendStatus(404);
    const id=randomUUID(),expires=Date.now()+minutes*60000;
    const agreement={id,dataset,buyer:req.wallet,owner:version.owner,commitment:version.commitment,agent,
      left,right,expires,operation:'compare-numeric-fields-v1'};
    const document=JSON.stringify(agreement),digest=hash(document);
    await db.query("INSERT INTO agent_data_escrow_jobs VALUES(?,?,?,?,?,?,?,'proposed')",
      [id,req.wallet,version.owner,agent,document,digest,expires]);
    res.status(201).json({agreement,digest});
  });
  app.get(base,authenticated,async(req,res)=>{
    const {rows}=await db.query(`SELECT agreement,digest,state FROM agent_data_escrow_jobs
      WHERE buyer=? OR owner=? OR agent=? ORDER BY expires DESC LIMIT 50`,[req.wallet,req.wallet,req.wallet]);
    res.set('Cache-Control','no-store').json({jobs:rows.map(row=>({...row,agreement:JSON.parse(row.agreement)}))});
  });
  app.post(base+'/:id/approve',authenticated,async(req,res)=>{
    const {digest}=z.strictObject({digest:z.string().regex(/^[a-f0-9]{64}$/),consent:z.literal(true)}).parse(req.body);
    const row=await db.one(`UPDATE agent_data_escrow_jobs SET state='approved'
      WHERE id=? AND owner=? AND state='proposed' AND digest=? AND expires>? RETURNING id`,
      [uuid.parse(req.params.id),req.wallet,digest,Date.now()]);
    res.sendStatus(row?204:409);
  });
  app.post(base+'/:id/cancel',authenticated,async(req,res)=>{
    const row=await db.one(`UPDATE agent_data_escrow_jobs SET state='cancelled'
      WHERE id=? AND (buyer=? OR owner=?) AND state IN ('proposed','approved') RETURNING id`,
      [uuid.parse(req.params.id),req.wallet,req.wallet]);
    res.sendStatus(row?204:409);
  });
  app.post(base+'/:id/run',authenticated,async(req,res)=>{
    z.strictObject({}).parse(req.body);
    const id=uuid.parse(req.params.id);
    const job=await db.one(`SELECT agreement FROM agent_data_escrow_jobs
      WHERE id=? AND agent=? AND state='approved' AND expires>?`,[id,req.wallet,Date.now()]);
    if(!job) return res.sendStatus(409);
    const scope=JSON.parse(job.agreement);
    const available=async client=>{
      const version=await source(client,scope.dataset,scope.buyer);
      return version?.owner===scope.owner&&version.commitment===scope.commitment;
    };
    if(!await available(db)) return res.sendStatus(409);
    let comparison;
    try{
      const item=await storage.get(scope.dataset);
      if(item?.owner!==scope.owner||typeof item.content!=='string'||!item.salt||
         hash(item.salt+'\n'+item.content)!==scope.commitment) throw Error('Source mismatch');
      comparison=compareEscrowFields(item.content,scope);
    }catch{
      return res.status(422).json({error:'The approved comparison could not be computed.'});
    }
    const consumed=await db.transaction(async tx=>{
      if(!await tx.one('UPDATE datasets SET state=state WHERE id=? RETURNING id',[scope.dataset])||
         !await available(tx)) return null;
      return tx.one(`UPDATE agent_data_escrow_jobs SET state='consumed'
        WHERE id=? AND agent=? AND state='approved' AND expires>? RETURNING id`,[id,req.wallet,Date.now()]);
    });
    if(!consumed) return res.sendStatus(409);
    res.set('Cache-Control','no-store').json({id,comparison});
  });
}
