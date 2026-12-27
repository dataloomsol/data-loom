import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {hash,validWallet} from './security.mjs';
import {unpaused} from './consent-ledger.mjs';

const base='/api/confidential-reconciliation';
const uuid=z.string().uuid();
const maxRows=10000;
const row=z.object({id:z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/),
  amountMinor:z.number().int().safe().nonnegative(),currency:z.string().regex(/^[A-Z]{3}$/)});
const modes=['count','matched-ids'];
const proposal=z.strictObject({partner:z.string().refine(validWallet),leftDataset:uuid,rightDataset:uuid,
  disclosure:z.enum(modes),consent:z.literal(true)});
const approval=z.strictObject({digest:z.string().regex(/^[a-f0-9]{64}$/),consent:z.literal(true)});

function index(content){
  const values=z.array(row).min(1).max(maxRows).parse(JSON.parse(content));
  const records=new Map();
  for(const value of values){
    if(records.has(value.id)) throw Error('Duplicate transaction ID');
    records.set(value.id,value);
  }
  return records;
}

export function reconcile(left,right,disclosure){
  const first=index(left),second=index(right);
  const discrepancies=[];
  for(const [id,a] of first){
    const b=second.get(id);
    if(!b) continue;
    const fields=[];
    if(a.amountMinor!==b.amountMinor) fields.push('amountMinor');
    if(a.currency!==b.currency) fields.push('currency');
    if(fields.length) discrepancies.push({id,fields});
  }
  return {discrepancyCount:discrepancies.length,
    ...(disclosure==='matched-ids'?{discrepancies}: {})};
}

export async function installConfidentialReconciliation(app,{db,storage,env,authenticated,approvedHost,protectedRuntime,attestationClient}){
  const enabled=Boolean(env.ENABLE_CONFIDENTIAL_RECONCILIATION==='true' && approvedHost && protectedRuntime && attestationClient);
  app.get(base+'/status',(_req,res)=>res.json({enabled,maxRows,disclosures:modes}));
  if(!enabled) return;

  await db.query(`CREATE TABLE IF NOT EXISTS reconciliation_rooms (
    id TEXT PRIMARY KEY, proposer TEXT NOT NULL, partner TEXT NOT NULL, agreement TEXT NOT NULL,
    digest TEXT NOT NULL, expires BIGINT NOT NULL, state TEXT NOT NULL, result TEXT
  )`);
  const active=(client,id,owner)=>client.one(`SELECT d.commitment FROM datasets d
    WHERE d.id=? AND d.owner=? AND d.state='draft' AND ${unpaused}
    AND NOT EXISTS(SELECT 1 FROM data_recalls r WHERE r.dataset=d.id)`,[id,owner]);
  const member=(id,wallet)=>db.one('SELECT * FROM reconciliation_rooms WHERE id=? AND (proposer=? OR partner=?)',[id,wallet,wallet]);
  async function current(client,agreement){
    for(const {dataset,owner,commitment} of agreement.sources){
      if((await active(client,dataset,owner))?.commitment!==commitment) return false;
    }
    return true;
  }
  app.get(base,authenticated,async(req,res)=>{
    const {rows}=await db.query('SELECT * FROM reconciliation_rooms WHERE proposer=? OR partner=? ORDER BY expires DESC LIMIT 50',[req.wallet,req.wallet]);
    res.set('Cache-Control','no-store').json({rooms:rows.map(({id,agreement,digest,state,result})=>({
      id,agreement:JSON.parse(agreement),digest,state,result:result?JSON.parse(result):null
    }))});
  });
  app.post(base,authenticated,async(req,res)=>{
    const {partner,leftDataset,rightDataset,disclosure}=proposal.parse(req.body);
    if(partner===req.wallet || leftDataset===rightDataset) return res.sendStatus(422);
    const sources=[];
    for(const [dataset,owner] of [[leftDataset,req.wallet],[rightDataset,partner]]){
      const version=await active(db,dataset,owner);
      if(!version) return res.status(404).json({error:'Both parties must supply active private draft versions.'});
      sources.push({dataset,owner,commitment:version.commitment});
    }
    const id=randomUUID(),expires=Date.now()+7*86400000;
    const agreement=JSON.stringify({id,expires,policy:'matched-invoice-discrepancies-v1',sources,disclosure});
    const digest=hash(agreement);
    await db.query("INSERT INTO reconciliation_rooms(id,proposer,partner,agreement,digest,expires,state) VALUES(?,?,?,?,?,?,'proposed')",
      [id,req.wallet,partner,agreement,digest,expires]);
    res.status(201).json({id,digest});
  });
  app.post(base+'/:id/approve',authenticated,async(req,res)=>{
    const {digest}=approval.parse(req.body);
    const updated=await db.one(`UPDATE reconciliation_rooms SET state='approved'
      WHERE id=? AND partner=? AND state='proposed' AND digest=? AND expires>? RETURNING id`,
      [uuid.parse(req.params.id),req.wallet,digest,Date.now()]);
    res.sendStatus(updated?204:409);
  });
  app.post(base+'/:id/cancel',authenticated,async(req,res)=>{
    const updated=await db.one(`UPDATE reconciliation_rooms SET state='cancelled'
      WHERE id=? AND (proposer=? OR partner=?) AND state IN ('proposed','approved') RETURNING id`,
      [uuid.parse(req.params.id),req.wallet,req.wallet]);
    res.sendStatus(updated?204:409);
  });
  app.post(base+'/:id/run',authenticated,async(req,res)=>{
    const room=await member(uuid.parse(req.params.id),req.wallet);
    if(!room) return res.sendStatus(404);
    if(room.state!=='approved'||Number(room.expires)<=Date.now()) return res.sendStatus(409);
    const agreement=JSON.parse(room.agreement);
    if(!await current(db,agreement)) return res.sendStatus(409);
    let report;
    try{
      const inputs=[];
      for(const source of agreement.sources){
        const item=await storage.get(source.dataset);
        if(item?.owner!==source.owner || typeof item.content!=='string' || !item.salt ||
           hash(item.salt+'\n'+item.content)!==source.commitment) throw Error('Source mismatch');
        inputs.push(item.content);
      }
      report=reconcile(...inputs,agreement.disclosure);
    }catch{
      return res.status(422).json({error:'Both versions must contain valid transaction rows with unique IDs.'});
    }
    const complete=await db.transaction(async tx=>{
      const ordered=[...agreement.sources].sort((a,b)=>a.dataset.localeCompare(b.dataset));
      for(const source of ordered){
        if(!await tx.one('UPDATE datasets SET state=state WHERE id=? RETURNING id',[source.dataset])) return null;
      }
      if(!await current(tx,agreement)) return null;
      return tx.one(`UPDATE reconciliation_rooms SET state='complete',result=?
        WHERE id=? AND state='approved' AND expires>? RETURNING id`,
        [JSON.stringify(report),room.id,Date.now()]);
    });
    if(!complete) return res.sendStatus(409);
    res.set('Cache-Control','no-store').json(report);
  });
}
