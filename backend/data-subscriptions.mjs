import {installCorrectionBounties} from './correction-bounties.mjs';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {hash,validWallet} from './security.mjs';
import {unpaused} from './consent-ledger.mjs';

const base = '/api/data-subscriptions';
const uuid = z.string().uuid();
const field = z.string().trim().min(1).max(100);
const day = 86400000;
const hour = 3600000;
const maxRows = 10000;
const timestamp = z.iso.datetime({offset:true});
const isRow = row => row && typeof row==='object' && !Array.isArray(row);
const criteriaSchema = z.object({
  minRows:z.number().int().min(1).max(maxRows),
  timestampField:field,
  maxAgeHours:z.number().int().min(1).max(8760),
  refresh:z.strictObject({
    intervalHours:z.number().int().min(1).max(720),
    retentionDays:z.number().int().min(1).max(365),
  }).optional(),
  fields:z.array(z.object({name:field,type:z.enum(['string','number','boolean','object','array'])}).strict()).min(1).max(20)
}).strict().refine(c=>new Set(c.fields.map(f=>f.name)).size===c.fields.length,'Schema fields must be unique.').refine(c=>!c.refresh||c.fields.every(f=>['string','number','boolean'].includes(f.type)),
  'Refresh grants support scalar fields only.');

export function checkSubscriptionRelease(content,criteria,now) {
  let rows;
  try { rows=JSON.parse(content); } catch { rows=null; }
  const valid=Array.isArray(rows)&&rows.length>0&&rows.length<=maxRows&&rows.every(isRow);
  const coverage=valid&&rows.length>=criteria.minRows;
  const freshness=valid&&rows.every(row=>{
    const value=row[criteria.timestampField];
    if (typeof value!=='string'||!timestamp.safeParse(value).success) return false;
    const time=Date.parse(value);
    return time<=now&&now-time<=criteria.maxAgeHours*3600000;
  });
  const schema=valid&&rows.every(row=>criteria.fields.every(({name,type})=>{
    if (!Object.hasOwn(row,name)) return false;
    const value=row[name];
    if (type==='array') return Array.isArray(value);
    if (type==='object') return Boolean(isRow(value));
    return typeof value===type && (type!=='number'||Number.isFinite(value));
  }));
  return {jsonRows:Boolean(valid),coverage:Boolean(coverage),freshness:Boolean(freshness),schema:Boolean(schema)};
}

export function projectRefreshSnapshot(content,fields) {
  return JSON.stringify(JSON.parse(content).map(row=>
    Object.fromEntries(fields.map(({name})=>[name,row[name]]))));
}

function withinRetention(report,now) {
  return !report.snapshot || now < report.snapshot.availableUntil;
}

export async function installDataSubscriptions(app,{db,storage,authenticated,env,approvedHost=env.CONFIDENTIAL_READY==='true',protectedRuntime,attestationClient,payments}) {
  const enabled=Boolean(protectedRuntime&&approvedHost&&attestationClient);
  app.get(base+'/status',(_req,res)=>res.json({enabled,maxRows}));
  await db.query(`CREATE TABLE IF NOT EXISTS private_subscriptions (
    id TEXT PRIMARY KEY,root TEXT NOT NULL,owner TEXT NOT NULL,buyer TEXT NOT NULL,
    commitment TEXT NOT NULL,criteria TEXT NOT NULL,terms TEXT NOT NULL,expires BIGINT NOT NULL,
    state TEXT NOT NULL
  )`);
  await db.query(`CREATE TABLE IF NOT EXISTS private_subscription_releases (
    subscription TEXT NOT NULL,version TEXT NOT NULL,commitment TEXT NOT NULL,passed INTEGER NOT NULL,
    document TEXT NOT NULL,created BIGINT NOT NULL,PRIMARY KEY(subscription,version)
  )`);

  if(!enabled) return;

  const find=(client,id)=>client.one('SELECT * FROM private_subscriptions WHERE id=?',[id]);
  const formOffer=z.object({root:uuid,buyer:z.string().refine(validWallet),expires:z.number().int(),
    criteria:criteriaSchema,consent:z.literal(true)}).strict();
  const show=row=>({id:row.id,root:row.root,buyer:row.buyer,owner:row.owner,commitment:row.commitment,
    criteria:JSON.parse(row.criteria),terms:row.terms,expires:Number(row.expires),state:row.state});
  const licensedRoot=(client,s)=>client.one(`SELECT d.id,d.license FROM datasets d JOIN licenses l ON l.dataset=d.id
    WHERE d.id=? AND d.owner=? AND d.commitment=? AND d.state NOT IN ('exclusive','subscription','auction')
      AND l.buyer=? AND l.terms=? AND ${unpaused} LIMIT 1`,[s.root,s.owner,s.commitment,s.buyer,s.terms]);
  const noStore=(_req,res,next)=>{res.set('Cache-Control','no-store');next();};
  const snapshot=async(s,version)=>{
    const release=await db.one(`SELECT r.document,r.commitment,r.created FROM private_subscription_releases r
      JOIN datasets d ON d.id=r.version AND d.commitment=r.commitment
      WHERE r.subscription=? AND r.version=? AND r.passed=1 AND d.state='subscription' AND ${unpaused}`,[s.id,version]);
    if(!release)return null;
    const {report}=JSON.parse(release.document);
    if(!report.snapshot||!withinRetention(report,Date.now()))return null;
    const object=await storage.get(version);
    if(!object?.salt||hash(object.salt+'\n'+object.content)!==release.commitment)return null;
    const content=projectRefreshSnapshot(object.content,JSON.parse(s.criteria).fields);
    if(hash(content)!==report.snapshot.digest)return null;
    return {rows:JSON.parse(content),digest:report.snapshot.digest,checkedAt:Number(release.created)};
  };
  await installCorrectionBounties(app,{db,authenticated,noStore,find,licensedRoot,snapshot,attestationClient,env,payments});
  app.post(base,authenticated,noStore,async(req,res)=>{
    const {root,buyer,expires,criteria}=formOffer.parse(req.body);
    const now=Date.now();
    if (buyer===req.wallet||expires<=now||expires>now+365*day) {
      return res.status(422).json({error:'Choose another buyer and an expiry within the next 365 days.'});
    }
    const source=await db.one(`SELECT d.commitment,l.terms FROM datasets d JOIN licenses l ON l.dataset=d.id
      WHERE d.id=? AND d.owner=? AND d.state NOT IN ('exclusive','subscription','auction')
        AND l.buyer=? AND ${unpaused} ORDER BY l.created LIMIT 1`,[root,req.wallet,buyer]);
    if (!source) return res.status(403).json({error:'An active root dataset with an existing license for this buyer is required.'});
    const id=randomUUID();
    await db.query('INSERT INTO private_subscriptions VALUES(?,?,?,?,?,?,?,?,?)',
      [id,root,req.wallet,buyer,source.commitment,JSON.stringify(criteria),source.terms,expires,'offered']);
    res.status(201).json({id});
  });
  app.get(base,authenticated,noStore,async(req,res)=>{
    const {rows}=await db.query('SELECT * FROM private_subscriptions WHERE buyer=? OR owner=? ORDER BY expires DESC LIMIT 100',
      [req.wallet,req.wallet]);
    res.json({subscriptions:rows.map(show)});
  });
  app.post(base+'/:id/accept',authenticated,noStore,async(req,res)=>{
    const id=uuid.parse(req.params.id);
    z.object({consent:z.literal(true)}).strict().parse(req.body);
    const accepted=await db.transaction(async tx=>{
      const s=await tx.one("UPDATE private_subscriptions SET state=state WHERE id=? AND buyer=? AND state='offered' RETURNING *",[id,req.wallet]);
      if(!s||Number(s.expires)<=Date.now()||!await licensedRoot(tx,s))return false;
      await tx.query("UPDATE private_subscriptions SET state='active' WHERE id=?",[id]);
      return true;
    });
    if(!accepted)return res.status(409).json({error:'This offer is unavailable or its root license is inactive.'});
    res.json({accepted:true});
  });
  app.post(base+'/:id/stop',authenticated,noStore,async(req,res)=>{
    const row=await db.one("UPDATE private_subscriptions SET state='stopped' WHERE id=? AND (owner=? OR buyer=?) RETURNING id",
      [uuid.parse(req.params.id),req.wallet,req.wallet]);
    if(!row)return res.sendStatus(404);
    res.sendStatus(204);
  });
  app.get(base+'/:id/releases',authenticated,noStore,async(req,res)=>{
    const id=uuid.parse(req.params.id),s=await find(db,id);
    if(!s||![s.owner,s.buyer].includes(req.wallet))return res.sendStatus(404);
    const {rows}=await db.query(`SELECT r.version,r.passed,r.document,CASE WHEN d.state='subscription' AND ${unpaused} THEN 1 ELSE 0 END AS accessible
      FROM private_subscription_releases r LEFT JOIN datasets d ON d.id=r.version AND d.commitment=r.commitment
      WHERE r.subscription=? AND (r.passed=1 OR ?=?) ORDER BY r.created DESC LIMIT 100`,[id,req.wallet,s.owner]);
    const available=s.state==='active'&&Number(s.expires)>Date.now()&&Boolean(await licensedRoot(db,s));
    res.json({subscription:show(s),releases:rows.map(r=>({version:r.version,passed:r.passed===1,
      ...JSON.parse(r.document),download:available&&withinRetention(JSON.parse(r.document).report,Date.now())&&req.wallet===s.buyer&&r.passed===1&&r.accessible===1?
        `${base}/${id}/releases/${r.version}/download`:null}))});
  });
  app.post(base+'/:id/releases',authenticated,noStore,async(req,res)=>{
    const id=uuid.parse(req.params.id);
    const {version}=z.object({version:uuid,consent:z.literal(true)}).strict().parse(req.body);
    const s=await find(db,id);
    if(!s||s.owner!==req.wallet)return res.sendStatus(404);
    const root=await licensedRoot(db,s);
    if(s.state!=='active'||Number(s.expires)<=Date.now()||!root){
      return res.status(409).json({error:'The subscription and root license must be active.'});
    }
    const source=await db.one(`SELECT d.* FROM datasets d WHERE d.id=? AND d.owner=?
      AND d.state IN ('draft','subscription') AND ${unpaused}`,[version,req.wallet]);
    const lineage=source&&JSON.parse(source.analysis).lineage;
    if(!lineage||lineage.parentId!==s.root||lineage.parentCommitment!==s.commitment||source.license!==root.license){
      return res.status(422).json({error:'Use a private direct revision of the licensed root version.'});
    }
    const previous=await db.one('SELECT document FROM private_subscription_releases WHERE subscription=? AND version=?',[id,version]);
    if(previous)return res.json(JSON.parse(previous.document));
    const object=await storage.get(version);
    if(!object.salt||hash(object.salt+'\n'+object.content)!==source.commitment) {
      return res.status(409).json({error:'Dataset commitment verification failed.'});
    }
    const now=Date.now(),criteria=JSON.parse(s.criteria),checks=checkSubscriptionRelease(object.content,criteria,now);
    const passed=Object.values(checks).every(Boolean);
    const report={format:'dataloom-subscription-release-v1',subscription:id,rootCommitment:s.commitment,
      version,commitment:source.commitment,criteria,termsDigest:hash(s.terms),checks,passed,checkedAt:new Date(now).toISOString()};
    if(criteria.refresh&&passed){
      report.snapshot={
        digest:hash(projectRefreshSnapshot(object.content,criteria.fields)),
        fields:criteria.fields.map(f=>f.name),
        availableUntil:Math.min(Number(s.expires),now+criteria.refresh.retentionDays*day),
      };
    }
    const reportData=hash(JSON.stringify(report));
    const quote=await attestationClient.getQuote(Buffer.from(reportData,'hex'));
    if(!quote?.quote)return res.status(503).json({error:'Release attestation unavailable.'});
    const document={report,attestation:{reportData,quote}};
    const saved=await db.transaction(async tx=>{
      const locked=await tx.one("UPDATE private_subscriptions SET state=state WHERE id=? AND state='active' RETURNING *",[id]);
      if(!locked||Number(locked.expires)<=Date.now()||!await licensedRoot(tx,locked))return null;
      const existing=await tx.one('SELECT document FROM private_subscription_releases WHERE subscription=? AND version=?',[id,version]);
      if(existing)return existing;
      if(criteria.refresh&&passed){
        const latest=await tx.one('SELECT MAX(created) AS created FROM private_subscription_releases WHERE subscription=? AND passed=1',[id]);
        if(latest.created!=null&&now<Number(latest.created)+criteria.refresh.intervalHours*hour)return {cadenceBlocked:true};
      }
      const active=await tx.one(`UPDATE datasets SET state=state WHERE id=? AND owner=? AND commitment=?
        AND state IN ('draft','subscription') RETURNING id`,[version,req.wallet,source.commitment]);
      if(!active||await tx.one('SELECT derivative FROM data_royalties WHERE derivative=?',[version])||
        await tx.one('SELECT id FROM orders WHERE dataset=? LIMIT 1',[version])||
        await tx.one('SELECT id FROM licenses WHERE dataset=? LIMIT 1',[version])||
        await tx.one('SELECT dataset FROM consent_state WHERE dataset=? AND paused=1',[version]))return null;
      await tx.query("UPDATE datasets SET state='subscription' WHERE id=?",[version]);
      const inserted=await tx.one(`INSERT INTO private_subscription_releases VALUES(?,?,?,?,?,?)
        ON CONFLICT(subscription,version) DO NOTHING RETURNING document`,[id,version,source.commitment,passed?1:0,JSON.stringify(document),now]);
      return inserted||tx.one('SELECT document FROM private_subscription_releases WHERE subscription=? AND version=?',[id,version]);
    });
    if(saved?.cadenceBlocked)return res.status(409).json({error:'The minimum refresh interval has not elapsed.'});
    if(!saved)return res.status(409).json({error:'Dataset or subscription changed during verification.'});
    res.status(201).json(JSON.parse(saved.document));
  });
  app.get(base+'/:id/releases/:version/download',authenticated,noStore,async(req,res)=>{
    const id=uuid.parse(req.params.id),version=uuid.parse(req.params.version);
    const s=await find(db,id);
    if(!s||req.wallet!==s.buyer||s.state!=='active'||Number(s.expires)<=Date.now()||!await licensedRoot(db,s))return res.sendStatus(403);
    const release=await db.one(`SELECT r.commitment,r.document FROM private_subscription_releases r JOIN datasets d
      ON d.id=r.version AND d.commitment=r.commitment WHERE r.subscription=? AND r.version=?
      AND r.passed=1 AND d.state='subscription' AND ${unpaused}`,[id,version]);
    if(!release)return res.sendStatus(404);
    const object=await storage.get(version);
    if(!object.salt||hash(object.salt+'\n'+object.content)!==release.commitment)return res.sendStatus(409);
    if(Number(s.expires)<=Date.now()||!await db.one("SELECT id FROM private_subscriptions WHERE id=? AND state='active'",[id])||
      !await licensedRoot(db,s)||!await db.one(`SELECT d.id FROM datasets d WHERE d.id=? AND ${unpaused}`,[version]))return res.sendStatus(403);
    const document=JSON.parse(release.document);
    if(!withinRetention(document.report,Date.now()))return res.sendStatus(404);
    if(document.report.snapshot){
      const content=projectRefreshSnapshot(object.content,JSON.parse(s.criteria).fields);
      if(hash(content)!==document.report.snapshot.digest)return res.sendStatus(409);
      return res.attachment(`data-loom-${version}-snapshot.json`).json({id:version,content,
        subscription:id,license:s.terms,receipt:document});
    }
    res.attachment(`data-loom-${version}.json`).json({id:version,content:object.content,
      commitment:release.commitment,verificationSalt:object.salt,license:`Subscription download for this dataset version. The following license restrictions apply: ${s.terms}`,subscription:id,expires:Number(s.expires)});
  });
}
