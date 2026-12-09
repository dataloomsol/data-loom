import {z} from 'zod';
import {hash} from './security.mjs';

const base='/api/data-demand';
const week=7*86400000;
const firstMonday=4*86400000;
const minimumWallets=5;
const categories={
  documents:'Documents and forms',
  industrial:'Manufacturing and inspection',
  retail:'Retail and product catalogs',
  finance:'Financial records',
  language:'Language and conversation',
  geospatial:'Geospatial and mapping',
  software:'Software and technical data',
  operations:'Logistics and operations'
};
const choices=Object.entries(categories).map(([id,label])=>({id,label}));
const submission=z.strictObject({mission:z.string().uuid(),category:z.enum(Object.keys(categories)),consent:z.literal(true)});
const start=now=>Math.floor((now-firstMonday)/week)*week+firstMonday;
const walletScope=(wallet,period)=>hash(JSON.stringify(['data-demand-v1',period,wallet]));

export async function installDataDemand(app,{db,authenticated,enabled,now=Date.now}) {
  if(enabled)await db.query(`CREATE TABLE IF NOT EXISTS data_demand_signals (
    period BIGINT NOT NULL,wallet_scope TEXT NOT NULL,category TEXT NOT NULL,
    PRIMARY KEY(period,wallet_scope))`);
  app.get(base,async(_req,res)=>{
    const current=start(now()), period=current-week;
    const signals=enabled ? (await db.query(`SELECT category FROM data_demand_signals WHERE period=?
      GROUP BY category HAVING COUNT(*)>=? ORDER BY category`,[period,minimumWallets])).rows : [];
    res.json({enabled,period,ends:current,minimumWallets,categories:choices,
      demand:signals.filter(row=>Object.hasOwn(categories,row.category)).map(row=>({id:row.category,label:categories[row.category]}))});
  });
  if(!enabled)return;
  app.get(base+'/signal',authenticated,async(req,res)=>{
    const period=start(now());
    const signal=await db.one('SELECT category FROM data_demand_signals WHERE period=? AND wallet_scope=?',
      [period,walletScope(req.wallet,period)]);
    res.json({category:signal?.category??null,closes:period+week});
  });
  app.post(base+'/signal',authenticated,async(req,res)=>{
    const {mission,category}=submission.parse(req.body);
    const saved=await db.transaction(async tx=>{
      const row=await tx.one(`SELECT report FROM data_missions
        WHERE id=? AND buyer=? AND revoked=0 AND expires>? AND report IS NOT NULL AND order_id IS NULL`,
        [mission,req.wallet,now()]);
      if(!row)return null;
      const {report,attestation}=JSON.parse(row.report);
      if(report?.mission!==mission||!attestation?.quote||!Array.isArray(report.shortlist)||report.shortlist.length)return null;
      const period=start(now());
      await tx.query('DELETE FROM data_demand_signals WHERE period<?',[period-week*2]);
      return tx.one(`INSERT INTO data_demand_signals(period,wallet_scope,category) VALUES(?,?,?)
        ON CONFLICT(period,wallet_scope) DO NOTHING RETURNING category`,
        [period,walletScope(req.wallet,period),category]);
    });
    return saved ? res.status(201).json({category:saved.category}) :
      res.status(409).json({error:'Use an active mission without a qualifying listing. Each wallet can share one signal per week.'});
  });
  app.delete(base+'/signal',authenticated,async(req,res)=>{
    const period=start(now());
    await db.query('DELETE FROM data_demand_signals WHERE period=? AND wallet_scope=?',
      [period,walletScope(req.wallet,period)]);
    res.json({category:null});
  });
}
