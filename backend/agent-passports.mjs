import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {hash,token,validWallet} from './security.mjs';

const base='/api/agent-passports';
const uuid=z.string().uuid();
const issue=z.strictObject({
  grant:uuid,
  audience:z.string().refine(validWallet),
  hours:z.number().int().min(1).max(24),
  consent:z.literal(true)
});
const presentation=z.strictObject({code:z.string().regex(/^loom_passport_[a-f0-9]{64}$/)});

export async function installAgentPassports(app,{db,authenticated,grantSelect,sourceAvailable,enabled}) {
  await db.query(`CREATE TABLE IF NOT EXISTS agent_data_passports (
    id TEXT PRIMARY KEY, grant_id TEXT NOT NULL, buyer TEXT NOT NULL, audience TEXT NOT NULL,
    code_hash TEXT UNIQUE NOT NULL, issued BIGINT NOT NULL, expires BIGINT NOT NULL,
    grant_binding TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0)`);
  const grantById=id=>db.one(grantSelect+' WHERE g.id=? AND g.revoked=0',[id]);
  const binding=grant=>hash(JSON.stringify([grant.tool_id,grant.dataset,grant.commitment,grant.purpose,
    grant.fields,grant.decisions,grant.token_hash]));
  const summary=row=>({id:row.id,grant:row.grant_id,audience:row.audience,issued:Number(row.issued),
    expires:Number(row.expires),revoked:Boolean(row.revoked)});
  const unavailable=res=>res.status(404).json({error:'No active passport for this wallet.'});
  app.get(base+'/status',(_req,res)=>res.json({enabled,maxHours:24,verification:'live-wallet-bound'}));
  app.get(base,authenticated,async(req,res)=>{
    const {rows}=await db.query('SELECT * FROM agent_data_passports WHERE buyer=? ORDER BY issued DESC LIMIT 50',[req.wallet]);
    res.json({passports:rows.map(summary)});
  });
  app.post(base,authenticated,async(req,res)=>{
    if(!enabled)return res.status(503).json({error:'Agent tools are unavailable.'});
    const {grant:grantId,audience,hours}=issue.parse(req.body);
    if(audience===req.wallet)return res.status(400).json({error:'Choose the partner’s wallet.'});
    const grant=await grantById(grantId);
    if(!grant?.token_hash||grant.buyer!==req.wallet||!await sourceAvailable(grant))return unavailable(res);
    const code='loom_passport_'+token();
    const now=Date.now();
    const row=await db.one(`INSERT INTO agent_data_passports(id,grant_id,buyer,audience,code_hash,issued,expires,grant_binding)
      VALUES(?,?,?,?,?,?,?,?) RETURNING *`,[randomUUID(),grantId,req.wallet,audience,hash(code),now,now+hours*3600000,binding(grant)]);
    res.status(201).json({...summary(row),code});
  });
  app.post(base+'/verify',authenticated,async(req,res)=>{
    if(!enabled)return unavailable(res);
    const {code}=presentation.parse(req.body);
    const row=await db.one(`SELECT * FROM agent_data_passports WHERE code_hash=? AND audience=?
      AND revoked=0 AND expires>?`,[hash(code),req.wallet,Date.now()]);
    if(!row)return unavailable(res);
    const grant=await grantById(row.grant_id);
    if(!grant?.token_hash||binding(grant)!==row.grant_binding||!await sourceAvailable(grant))return unavailable(res);
    res.json({valid:true,passport:row.id,issuer:row.buyer,audience:row.audience,
      tool:grant.name,purpose:grant.purpose,datasetCommitment:grant.commitment,
      issuedAt:new Date(Number(row.issued)).toISOString(),expiresAt:new Date(Number(row.expires)).toISOString()});
  });
  app.post(base+'/:id/revoke',authenticated,async(req,res)=>{
    const row=await db.one('UPDATE agent_data_passports SET revoked=1 WHERE id=? AND buyer=? RETURNING id',
      [uuid.parse(req.params.id),req.wallet]);
    return row?res.json({revoked:true}):unavailable(res);
  });
}
