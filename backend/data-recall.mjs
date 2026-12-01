import {randomUUID} from 'node:crypto';
import {z} from 'zod';

const uuid=z.string().uuid();
const pageOffset=z.coerce.number().int().min(0).default(0);
const input=z.strictObject({
  commitment:z.string().regex(/^[a-f0-9]{64}$/),
  confirm:z.literal(true),
});

// A dataset ID names one immutable version. Join recorded results, never their payloads.
// Use UNION to avoid duplicate notices when one trial names the same source twice.
const uses=`WITH versions AS (
  SELECT d.id,d.owner,d.commitment,r.created AS recalled FROM datasets d
  LEFT JOIN data_recalls r ON r.dataset=d.id AND r.commitment=d.commitment
  WHERE FILTER
), uses AS (
  SELECT d.id AS dataset,l.buyer,'Dataset license' AS kind,l.id AS result
  FROM versions d JOIN licenses l ON l.dataset=d.id
  UNION
  SELECT d.id,q.buyer,'Private AI answer',q.id
  FROM versions d JOIN query_orders q ON q.dataset=d.id AND q.commitment=d.commitment
  UNION
  SELECT d.id,t.buyer,'Blind model trial',t.id
  FROM versions d JOIN trial_orders t ON t.dataset=d.id AND t.commitment=d.commitment
  UNION
  SELECT d.id,t.buyer,'Private benchmark pool',t.id
  FROM versions d JOIN trial_pool_sources p ON p.dataset=d.id JOIN trial_orders t ON t.id=p.order_id
  UNION
  SELECT d.id,g.buyer,'Private inference tool',c.id
  FROM versions d JOIN agent_tools t ON t.dataset=d.id AND t.commitment=d.commitment
  JOIN agent_grants g ON g.tool=t.id JOIN agent_calls c ON c.grant_id=g.id
  UNION
  SELECT d.id,b.buyer,'Bring Your Own Model',b.id
  FROM versions d JOIN byom_runs b ON b.dataset=d.id
  UNION
  SELECT d.id,s.buyer,'Confidential Data Ablation',s.id
  FROM versions d JOIN ablation_studies s ON s.manifest LIKE '%"' || d.id || '"%'
  JOIN ablation_results a ON a.study=s.id
  UNION
  SELECT d.id,e.vendor,'Model bake-off',e.id
  FROM versions d JOIN bake_offs b ON b.dataset=d.id AND b.commitment=d.commitment
  JOIN bake_off_entries e ON e.campaign=b.id AND e.state='complete'
  UNION
  SELECT d.id,s.buyer,'Private data subscription',s.id
  FROM versions d JOIN private_subscriptions s ON s.root=d.id AND s.commitment=d.commitment
  UNION
  SELECT d.id,s.buyer,'Private subscription release',s.id
  FROM versions d JOIN private_subscription_releases r ON r.version=d.id AND r.commitment=d.commitment AND r.passed=1
  JOIN private_subscriptions s ON s.id=r.subscription
  UNION
  SELECT d.id,CASE WHEN c.proposer=d.owner THEN c.partner ELSE c.proposer END,'Confidential clean room',c.id
  FROM versions d JOIN clean_room_releases r ON r.dataset=d.id JOIN clean_rooms c ON c.id=r.room
  UNION
  SELECT d.id,o.buyer,'Private aggregate',o.id
  FROM versions d JOIN private_aggregate_offers f ON f.dataset=d.id AND f.commitment=d.commitment
  JOIN private_aggregate_orders o ON o.offer=f.id
)`;

export function installDataRecall(app,{db,authenticated}){
  app.get('/api/data-recall/status',(_req,res)=>res.json({enabled:true,notices:'account'}));

  app.get('/api/datasets/:id/data-recall',authenticated,async(req,res)=>{
    const id=uuid.parse(req.params.id);
    const offset=pageOffset.parse(req.query.offset);
    res.set('Cache-Control','no-store');
    const version=await db.one(`SELECT d.commitment,r.created FROM datasets d
      LEFT JOIN data_recalls r ON r.dataset=d.id AND r.commitment=d.commitment
      WHERE d.id=? AND d.owner=?`,[id,req.wallet]);
    if(!version)return res.status(404).json({error:'Dataset version not found.'});
    const related=uses.replace('FILTER','d.id=? AND d.owner=?');
    const [counts,records]=await Promise.all([
      db.query(related+' SELECT kind,COUNT(*) AS affected FROM uses GROUP BY kind ORDER BY kind',[id,req.wallet]),
      db.query(related+' SELECT DISTINCT kind,result FROM uses ORDER BY kind,result LIMIT 51 OFFSET ?',[id,req.wallet,offset]),
    ]);
    res.json({commitment:version.commitment,recalledAt:version.created===null?null:Number(version.created),
      impact:counts.rows.map(({kind,affected})=>({kind,affected:Number(affected)})),
      records:records.rows.slice(0,50),nextOffset:records.rows.length>50?offset+50:null});
  });

  app.post('/api/datasets/:id/data-recall',authenticated,async(req,res)=>{
    const id=uuid.parse(req.params.id);
    const {commitment}=input.parse(req.body);
    res.set('Cache-Control','no-store');
    const result=await db.transaction(async tx=>{
      const version=await tx.one('UPDATE datasets SET state=state WHERE id=? AND owner=? RETURNING commitment',[id,req.wallet]);
      if(!version)return {status:404,error:'Dataset version not found.'};
      if(version.commitment!==commitment)return {status:409,error:'Dataset commitment changed. Refresh and try again.'};
      const prior=await tx.one('SELECT created FROM data_recalls WHERE dataset=?',[id]);
      if(prior)return {recalledAt:Number(prior.created)};
      const now=Date.now();
      await tx.query('INSERT INTO data_recalls(dataset,commitment,created) VALUES(?,?,?)',[id,commitment,now]);
      await tx.query(`INSERT INTO consent_state(dataset,paused,changed) VALUES(?,1,?)
        ON CONFLICT(dataset) DO UPDATE SET paused=1,changed=excluded.changed`,[id,now]);
      await tx.query('INSERT INTO audit(id,wallet,action,resource,created) VALUES(?,?,?,?,?)',
        [randomUUID(),req.wallet,'recall-version',id,now]);
      return {recalledAt:now};
    });
    if(result.error)return res.status(result.status).json({error:result.error});
    res.json({dataset:id,commitment,recalledAt:result.recalledAt});
  });

  app.get('/api/my/data-recalls',authenticated,async(req,res)=>{
    const offset=pageOffset.parse(req.query.offset);
    res.set('Cache-Control','no-store');
    const {rows}=await db.query(uses.replace('FILTER','r.dataset IS NOT NULL AND d.owner<>?')+
      ` SELECT u.dataset,d.commitment,d.recalled,u.kind,u.result FROM uses u
        JOIN versions d ON d.id=u.dataset WHERE u.buyer=?
        ORDER BY d.recalled DESC,u.dataset,u.kind,u.result LIMIT 51 OFFSET ?`,[req.wallet,req.wallet,offset]);
    res.json({notices:rows.slice(0,50).map(row=>({...row,recalled:Number(row.recalled)})),
      nextOffset:rows.length>50?offset+50:null});
  });
}
