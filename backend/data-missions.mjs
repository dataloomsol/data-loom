import {installDataDemand} from './data-demand.mjs';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {unpaused} from './consent-ledger.mjs';
import {hash, token} from './security.mjs';
import {compareSwap} from './data-swaps.mjs';
import {hex, quoteBinding} from '../sealed-upload-crypto.mjs';

const base='/api/data-missions';
const runner='/api/agent/v1/data-missions';
const maxCandidates=5;
const uuid=z.string().uuid();
const field=z.string().trim().min(1).max(100);
const schema=z.strictObject({baseline:uuid,idField:field,categoryField:field,category:field,
  minimum:z.number().int().min(5).max(10000),budget:z.number().int().min(10000).max(1000000000),
  consent:z.literal(true)}).refine(value=>value.idField!==value.categoryField);
const policy=z.strictObject({idField:field,categoryField:field,allowGapOrders:z.boolean().default(false),consent:z.literal(true)})
  .refine(value=>value.idField!==value.categoryField);
const records=z.array(z.record(z.string(),z.json())).min(1).max(10000);
const normal=value=>value.normalize('NFC').trim().toLowerCase();
const candidates=`SELECT d.id,d.title,d.owner,d.commitment,d.price,d.fingerprint,p.revision,g.revision AS gap_revision FROM datasets d
 JOIN data_mission_policies p ON p.dataset=d.id AND p.commitment=d.commitment
 LEFT JOIN data_mission_gap_consent g ON g.dataset=d.id AND g.revision=p.revision
 WHERE d.state='published' AND ${unpaused} AND d.owner<>? AND d.price<=?
 AND NOT EXISTS (SELECT 1 FROM licenses l WHERE l.dataset=d.id AND l.buyer=?)
 AND p.id_field=? AND p.category_field=?`;

export async function installDataMissions(app,{db,storage,authenticated,env,approvedHost,attestationClient,payments}) {
  const enabled=Boolean(approvedHost && attestationClient && env.CONFIDENTIAL_RUNTIME==='phala');
  const gapOrders=enabled&&env.ENABLE_DATA_COMMISSIONS==='true';
  app.get(base+'/status',(_req,res)=>res.json({enabled,payments:enabled&&payments,maxCandidates,gapOrders}));
  for (const sql of [
    `CREATE TABLE IF NOT EXISTS data_mission_policies (
      dataset TEXT PRIMARY KEY,commitment TEXT NOT NULL,id_field TEXT NOT NULL,category_field TEXT NOT NULL,revision TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS data_mission_gap_consent (dataset TEXT PRIMARY KEY, revision TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS data_missions (
      id TEXT PRIMARY KEY,buyer TEXT NOT NULL,spec TEXT NOT NULL,key_hash TEXT NOT NULL,created BIGINT NOT NULL,
      expires BIGINT NOT NULL,revoked INTEGER NOT NULL DEFAULT 0,report TEXT,order_id TEXT UNIQUE,run_id TEXT,run_until BIGINT)`,
    `CREATE TABLE IF NOT EXISTS data_mission_checks (
      scope TEXT PRIMARY KEY, expires BIGINT NOT NULL)`
  ]) await db.query(sql);

  await installDataDemand(app,{db,authenticated,enabled});

  const invalid=res=>res.status(409).json({error:'The mission, source permission, or listing changed.'});
  const eligible=(client,buyer,spec)=>client.query(candidates+' ORDER BY d.price,d.id LIMIT '+maxCandidates,
    [buyer,spec.budget,buyer,spec.idField,spec.categoryField]).then(result=>result.rows);
  const baseline=(client,id,buyer)=>client.one(`SELECT d.id,d.commitment,d.fingerprint FROM datasets d
    WHERE d.id=? AND d.owner=? AND d.state='draft' AND ${unpaused}`,[id,buyer]);
  const describe=row=>({id:row.id,spec:JSON.parse(row.spec),expires:Number(row.expires),revoked:Boolean(row.revoked),
    report:row.report&&JSON.parse(row.report).report,order:row.order_id});
  const ready=row=>enabled&&row&&!row.revoked&&Number(row.expires)>Date.now();
  const own=req=>db.one('SELECT * FROM data_missions WHERE id=? AND buyer=?',[uuid.parse(req.params.id),req.wallet]);
  async function load(version) {
    const object=await storage.get(version.id);
    if (!object?.salt || hash(object.salt+'\n'+object.content)!==version.commitment) throw Error('Invalid version commitment');
    return records.parse(JSON.parse(object.content));
  }

  if(enabled){
    app.get(base,authenticated,async(req,res)=>{
      const {rows}=await db.query('SELECT * FROM data_missions WHERE buyer=? ORDER BY created DESC LIMIT 50',[req.wallet]);
      const {rows:policies}=await db.query(`SELECT p.dataset,p.id_field,p.category_field FROM data_mission_policies p
        JOIN datasets d ON d.id=p.dataset WHERE d.owner=?`,[req.wallet]);
      res.json({missions:rows.map(describe),policies});
    });
    app.post(base+'/policies/:id',authenticated,async(req,res)=>{
      const id=uuid.parse(req.params.id);
      const {idField,categoryField,allowGapOrders}=policy.parse(req.body);
      const revision=randomUUID();
      const saved=await db.transaction(async tx=>{
        const updated=await tx.one(`INSERT INTO data_mission_policies(dataset,commitment,id_field,category_field,revision)
          SELECT d.id,d.commitment,?,?,? FROM datasets d WHERE d.id=? AND d.owner=? AND d.state='published' AND ${unpaused}
          ON CONFLICT(dataset) DO UPDATE SET commitment=excluded.commitment,id_field=excluded.id_field,
            category_field=excluded.category_field,revision=excluded.revision RETURNING dataset`,[idField,categoryField,revision,id,req.wallet]);
        if(updated&&allowGapOrders)await tx.query(`INSERT INTO data_mission_gap_consent VALUES(?,?)
          ON CONFLICT(dataset) DO UPDATE SET revision=excluded.revision`,[id,revision]);
        return updated;
      });
      return saved ? res.json({enabled:true}) : invalid(res);
    });
    app.delete(base+'/policies/:id',authenticated,async(req,res)=>{
      await db.query('DELETE FROM data_mission_policies WHERE dataset IN (SELECT id FROM datasets WHERE id=? AND owner=?)',
        [uuid.parse(req.params.id),req.wallet]);
      res.json({enabled:false});
    });
    app.post(base,authenticated,async(req,res)=>{
      const {consent,...spec}=schema.parse(req.body);
      const version=await baseline(db,spec.baseline,req.wallet);
      if (!version) return invalid(res);
      const key=token();
      const id=randomUUID(), now=Date.now();
      const row=await db.one(`INSERT INTO data_missions(id,buyer,spec,key_hash,created,expires)
        VALUES(?,?,?,?,?,?) RETURNING *`,[id,req.wallet,JSON.stringify({...spec,baselineCommitment:version.commitment}),hash(key),now,now+86400000]);
      res.status(201).json({...describe(row),key,endpoint:runner+'/'+id+'/run'});
    });
    app.post(base+'/:id/revoke',authenticated,async(req,res)=>{
      const row=await own(req);
      if (!row) return res.sendStatus(404);
      await db.query('UPDATE data_missions SET revoked=1 WHERE id=?',[row.id]);
      res.json({revoked:true});
    });
    app.get(base+'/:id/receipt',authenticated,async(req,res)=>{
      const row=await own(req);
      if (!row?.report) return res.sendStatus(404);
      res.set('Cache-Control','no-store').json(JSON.parse(row.report));
    });
    const run=async(row,res)=>{
      if(!ready(row))return invalid(res);
      if(row.report)return res.json(describe(row));
      const spec=JSON.parse(row.spec);
      const ownVersion=await baseline(db,spec.baseline,row.buyer);
      if(ownVersion?.commitment!==spec.baselineCommitment)return invalid(res);
      let ownRows;
      try{ownRows=await load(ownVersion);compareSwap(ownRows,[],spec.idField);}
      catch{return res.status(422).json({error:'The private baseline needs valid JSON rows with distinct string IDs.'});}
      const lease=randomUUID();
      const reserved=await db.one(`UPDATE data_missions SET run_id=?,run_until=?
        WHERE id=? AND report IS NULL AND revoked=0 AND expires>? AND (run_until IS NULL OR run_until<=?) RETURNING id`,
        [lease,Date.now()+120000,row.id,Date.now(),Date.now()]);
      if(!reserved)return invalid(res);
      try {
        const listings=await eligible(db,row.buyer,spec);
        const expires=(Math.floor(Date.now()/86400000)+1)*86400000;
        await db.query('DELETE FROM data_mission_checks WHERE expires<=?',[Date.now()]);
        const shortlisted=[], gaps=[];
        for(const item of listings){
          const scope=hash(JSON.stringify([row.buyer,item.fingerprint||item.commitment,expires]));
          const slot=await db.one('INSERT INTO data_mission_checks VALUES(?,?) ON CONFLICT DO NOTHING RETURNING scope',[scope,expires]);
          if(!slot)continue;
          try{
            const sourceRows=await load(item);
            const canonical=rows=>rows.map(value=>({...value,[spec.idField]:
              typeof value[spec.idField]==='string' ? normal(value[spec.idField]) : value[spec.idField]}));
            const {forRequester}=gapOrders && item.gap_revision ?
              compareSwap(canonical(ownRows),canonical(sourceRows),spec.idField) :
              compareSwap(ownRows,sourceRows,spec.idField);
            const total=forRequester.filter(value=>Object.hasOwn(value,spec.categoryField) &&
              typeof value[spec.categoryField]==='string' && normal(value[spec.categoryField])===normal(spec.category)).length;
            const entry={id:item.id,title:item.title,commitment:item.commitment,
              price:String(item.price),revision:item.revision};
            if(total>=spec.minimum)shortlisted.push(entry);
            else if(gapOrders && item.gap_revision && total>0 && spec.budget-Number(item.price)>=10000){
              gaps.push({...entry,missing:spec.minimum-total});
            }
          }catch{ /* A malformed listing contributes no recommendation. */ }
        }
        const report={format:'dataloom-agent-data-mission-v1',mission:row.id,goal:spec,shortlist:shortlisted,...(gaps.length&&{gaps})};
        const reportData=await quoteBinding(new TextEncoder().encode(JSON.stringify(report)),report.format);
        const evidence=await attestationClient.getQuote(Buffer.from(reportData)).catch(()=>null);
        if(!evidence?.quote)return res.status(503).json({error:'Mission attestation unavailable.'});
        const current=await db.transaction(async tx=>{
          const locked=await tx.one('UPDATE data_missions SET id=id WHERE id=? RETURNING *',[row.id]);
          if(!ready(locked)||locked.run_id!==lease||Number(locked.run_until)<=Date.now())return null;
          if((await baseline(tx,spec.baseline,row.buyer))?.commitment!==spec.baselineCommitment)return null;
          if(locked.report)return locked;
          const live=await eligible(tx,row.buyer,spec);
          if(gaps.some(item=>!live.some(check=>check.id===item.id&&check.gap_revision===item.revision)))return null;
          if([...shortlisted,...gaps].some(item=>!live.some(check=>check.id===item.id&&check.revision===item.revision&&
            check.commitment===item.commitment&&String(check.price)===item.price)))return null;
          return tx.one('UPDATE data_missions SET report=?,run_id=NULL,run_until=NULL WHERE id=? RETURNING *',
            [JSON.stringify({report,attestation:{reportData:hex(reportData),quote:evidence.quote}}),row.id]);
        });
        return current ? res.json(describe(current)) : invalid(res);
      } finally {
        await db.query('UPDATE data_missions SET run_id=NULL,run_until=NULL WHERE id=? AND run_id=?',[row.id,lease]);
      }
    };
    app.post(base+'/:id/run',authenticated,async(req,res)=>run(await own(req),res));
    app.post(runner+'/:id/run',async(req,res)=>{
      const key=req.get('authorization')?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
      const row=key&&await db.one('SELECT * FROM data_missions WHERE id=? AND key_hash=?',
        [uuid.parse(req.params.id),hash(key)]);
      return row?run(row,res):res.sendStatus(401);
    });
  }
  function matchesGapSource(source, entry) {
    return source?.gap_revision===entry.revision && source.commitment===entry.commitment &&
      String(source.price)===entry.price;
  }
  async function gapVersions(client, gap, buyer) {
    const {goal,entry}=gap;
    const own=await baseline(client,goal.baseline,buyer);
    const source=await client.one(`SELECT d.id,d.commitment,d.price,g.revision AS gap_revision FROM datasets d
      JOIN data_mission_policies p ON p.dataset=d.id AND p.commitment=d.commitment
      JOIN data_mission_gap_consent g ON g.dataset=d.id AND g.revision=p.revision
      WHERE d.id=? AND d.state='published' AND ${unpaused}`,[entry.id]);
    return own?.commitment===goal.baselineCommitment && matchesGapSource(source,entry) ? {own,source} : null;
  }
  return {
    async prepareGap(client,{mission,buyer,source,price}) {
      const row=await client.one('SELECT * FROM data_missions WHERE id=? AND buyer=?',[mission,buyer]);
      if(!gapOrders||!ready(row)||!row.report)return null;
      const {report}=JSON.parse(row.report);
      const entry=report.gaps?.find(item=>item.id===source);
      if(!entry||price+Number(entry.price)>report.goal.budget)return null;
      const gap={goal:report.goal,entry};
      return await gapVersions(client,gap,buyer) ? gap : null;
    },
    async gapExclusions(gap,buyer) {
      const versions=await gapVersions(db,gap,buyer);
      if(!versions)return null;
      const rows=await Promise.all([load(versions.own),load(versions.source)]);
      const key=gap.goal.idField;
      return new Set(rows.flat().map(row=>normal(row[key])));
    },
    async eligible(client,{mission,buyer,dataset}) {
      const row=await client.one('SELECT * FROM data_missions WHERE id=? AND buyer=?',[mission,buyer]);
      if(!ready(row)||!row.report||row.order_id)return false;
      const spec=JSON.parse(row.spec);
      const entry=JSON.parse(row.report).report.shortlist.find(item=>item.id===dataset.id);
      if(!entry||entry.commitment!==dataset.commitment||entry.price!==String(dataset.price))return false;
      if((await baseline(client,spec.baseline,buyer))?.commitment!==spec.baselineCommitment)return false;
      const live=await client.one(candidates+' AND d.id=?',[buyer,spec.budget,buyer,spec.idField,spec.categoryField,dataset.id]);
      return Boolean(live&&live.revision===entry.revision&&live.commitment===entry.commitment&&String(live.price)===entry.price);
    },
    async reserve(client,mission,order) {
      return Boolean(await client.one('UPDATE data_missions SET order_id=? WHERE id=? AND order_id IS NULL AND revoked=0 AND expires>? RETURNING id',
        [order,mission,Date.now()]));
    }
  };
}
