import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {checkMainnet,rpcClient} from './settlement.mjs';
import {hash} from './security.mjs';

const uuid = z.string().uuid();
const base = '/api/sustained-quality';
const day = 86400000;
const terms = 'Data Loom Pay for Sustained Quality v1. A bonus qualifies after two consecutive scheduled passes. Each bonus requires buyer wallet approval. 70% provider, 30% Data Loom. No model access purchase.';

const proposal = z.strictObject({
  campaign:uuid, entry:uuid, minimum:z.number().int().min(1).max(100),
  price:z.number().int().min(10000).max(1000000000),
  cadence:z.union([z.literal(1),z.literal(7),z.literal(30)]),
  rounds:z.number().int().min(2).max(12),
});

export async function installSustainedQuality(app,{
  db,storage,authenticated,models,source,parseBenchmark,evaluateBenchmark,env,infer,build,verify,
  schedule=true,now=Date.now,
}){
  await db.query(`CREATE TABLE IF NOT EXISTS sustained_quality (
    id TEXT PRIMARY KEY, campaign TEXT NOT NULL, entry TEXT NOT NULL, buyer TEXT NOT NULL,
    provider TEXT NOT NULL, dataset TEXT NOT NULL, commitment TEXT NOT NULL, model TEXT NOT NULL,
    minimum INTEGER NOT NULL, price BIGINT NOT NULL, cadence INTEGER NOT NULL, rounds INTEGER NOT NULL,
    claimed INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL, next_run BIGINT
  )`);
  await db.query(`CREATE TABLE IF NOT EXISTS sustained_quality_runs (
    id TEXT PRIMARY KEY, agreement TEXT NOT NULL, round INTEGER NOT NULL, started BIGINT NOT NULL,
    state TEXT NOT NULL, result TEXT, qualified INTEGER NOT NULL DEFAULT 0, quote TEXT,
    signature TEXT UNIQUE, UNIQUE(agreement,round)
  )`);

  await db.query("CREATE UNIQUE INDEX IF NOT EXISTS sustained_quality_live_entry ON sustained_quality(entry) WHERE state IN ('proposed','active')");
  const enabled = models.length > 0;
  const participant = (id,wallet)=>db.one('SELECT * FROM sustained_quality WHERE id=? AND (buyer=? OR provider=?)',[id,wallet,wallet]);
  const unavailable = res=>res.status(409).json({error:'Agreement or bonus is unavailable for this action'});
  let busy=false;
  async function tick(){
    if(!enabled||busy)return;
    busy=true;
    try{
      const time=now(), id=randomUUID();
      // Expire interrupted runs before allowing a later round to claim the same agreement.
      await db.query(`UPDATE sustained_quality_runs SET state='failed'
        WHERE state='running' AND started<?`,[time-50*60000]);
      await db.query(`UPDATE sustained_quality SET state='complete' WHERE state='active' AND claimed=rounds
        AND NOT EXISTS (SELECT 1 FROM sustained_quality_runs r WHERE r.agreement=sustained_quality.id AND r.state='running')`);
      const due=await db.one(`SELECT * FROM sustained_quality a WHERE state='active' AND next_run<=? AND claimed<rounds
        AND NOT EXISTS (SELECT 1 FROM sustained_quality_runs r WHERE r.agreement=a.id AND r.state='running')
        ORDER BY next_run LIMIT 1`,[time]);
      if(!due)return;
      const claimed=await db.transaction(async tx=>{
        const next=await tx.one(`UPDATE sustained_quality SET claimed=claimed+1,next_run=? WHERE id=? AND state='active'
          AND next_run=? AND claimed=? RETURNING claimed`,[time+due.cadence*day,due.id,due.next_run,due.claimed]);
        if(!next)return null;
        await tx.query("INSERT INTO sustained_quality_runs(id,agreement,round,started,state) VALUES(?,?,?,?,'running')",
          [id,due.id,next.claimed,time]);
        return next.claimed;
      });
      if(claimed==null)return;
      const permitted=async()=>{
        const [agreement,dataset,run]=await Promise.all([
          db.one("SELECT id FROM sustained_quality WHERE id=? AND state='active'",[due.id]),
          source(due.dataset,due.buyer),
          db.one("SELECT id FROM sustained_quality_runs WHERE id=? AND state='running'",[id]),
        ]);
        if(!agreement||!run||dataset?.commitment!==due.commitment||!models.includes(due.model))
          throw Error('Agreement, verified model, or benchmark permission changed');
      };
      let result=null;
      try{
        await permitted();
        const cases=parseBenchmark((await storage.get(due.dataset)).content);
        const {models:[score]}=await evaluateBenchmark({cases,models:[due.model],env,infer,beforeCase:permitted});
        await permitted();
        if(score.total!==cases.length||score.total<1||score.receipts.length!==score.total||
          !Number.isInteger(score.correct)||score.correct<0||score.correct>score.total)throw Error('Incomplete verification');
        result={correct:score.correct,total:score.total,verifiedReceipts:score.receipts.length,
          passed:score.correct*100>=due.minimum*score.total};
      }catch{
        // Failed rounds break the qualifying streak and cannot create a checkout.
      }
      await db.transaction(async tx=>{
        const active=await tx.one("UPDATE sustained_quality SET claimed=claimed WHERE id=? AND state='active' RETURNING id",[due.id]);
        if(!active)result=null;
        const previous=await tx.one('SELECT state FROM sustained_quality_runs WHERE agreement=? AND round=?',[due.id,claimed-1]);
        const qualified=Boolean(result?.passed&&previous?.state==='passed');
        await tx.query("UPDATE sustained_quality_runs SET state=?,result=?,qualified=? WHERE id=? AND state='running'",
          [result?(result.passed?'passed':'below-floor'):'failed',result?JSON.stringify(result):null,Number(qualified),id]);
        if(claimed===due.rounds)
          await tx.query("UPDATE sustained_quality SET state='complete' WHERE id=? AND state='active'",[due.id]);
      });
    }finally{busy=false;}
  }

  app.get(base+'/status',(_req,res)=>res.json({enabled,terms,cadenceDays:[1,7,30],consecutivePasses:2}));
  app.get(base+'/campaign/:id',authenticated,async(req,res)=>{
    const {rows}=await db.query('SELECT * FROM sustained_quality WHERE campaign=? AND (buyer=? OR provider=?)',
      [uuid.parse(req.params.id),req.wallet,req.wallet]);
    res.set('Cache-Control','no-store');
    res.json(await Promise.all(rows.map(async a=>{
      const {rows:runs}=await db.query('SELECT id,round,state,result,qualified,quote,signature FROM sustained_quality_runs WHERE agreement=? ORDER BY round',[a.id]);
      return {id:a.id,entry:a.entry,role:a.buyer===req.wallet?'buyer':'provider',state:a.state,model:a.model,
        minimum:a.minimum,price:Number(a.price),cadence:a.cadence,rounds:a.rounds,nextRun:a.state==='active'&&a.claimed<a.rounds?Number(a.next_run):null,
        runs:runs.map(r=>({id:r.id,round:r.round,state:r.state,result:r.result?JSON.parse(r.result):null,
          qualified:!!r.qualified,checkout:!!r.quote,signature:r.signature}))};
    })));
  });
  app.post(base,authenticated,async(req,res)=>{
    if(!enabled)return unavailable(res);
    const input=proposal.parse(req.body);
    const entry=await db.one(`SELECT c.id,c.dataset,c.commitment,b.min_accuracy,e.vendor,e.model,e.result
      FROM bake_offs c JOIN model_bidding_campaigns b ON b.campaign=c.id
      JOIN bake_off_entries e ON e.campaign=c.id JOIN model_bids p ON p.entry=e.id
      WHERE c.id=? AND c.sponsor=? AND e.id=? AND e.state='complete'`,[input.campaign,req.wallet,input.entry]);
    if(!entry||!models.includes(entry.model)||(await source(entry.dataset,req.wallet))?.commitment!==entry.commitment)
      return unavailable(res);
    const initial=JSON.parse(entry.result);
    if(initial.total<1||initial.verifiedReceipts!==initial.total||initial.correct*100<Math.max(input.minimum,entry.min_accuracy)*initial.total)
      return unavailable(res);
    const id=randomUUID();
    const created=await db.one(`INSERT INTO sustained_quality(id,campaign,entry,buyer,provider,dataset,commitment,model,minimum,price,cadence,rounds,state)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'proposed') ON CONFLICT DO NOTHING RETURNING id`,
      [id,entry.id,input.entry,req.wallet,entry.vendor,entry.dataset,entry.commitment,entry.model,input.minimum,input.price,input.cadence,input.rounds]);
    if(!created)return unavailable(res);
    res.status(201).json({id});
  });
  app.post(base+'/:id/accept',authenticated,async(req,res)=>{
    z.strictObject({consent:z.literal(true)}).parse(req.body);
    const a=await participant(uuid.parse(req.params.id),req.wallet);
    if(!enabled||a?.provider!==req.wallet||!models.includes(a.model)||
      (await source(a.dataset,a.buyer))?.commitment!==a.commitment)return unavailable(res);
    const accepted=await db.one("UPDATE sustained_quality SET state='active',next_run=? WHERE id=? AND state='proposed' RETURNING id",
      [now()+a.cadence*day,a.id]);
    return accepted||a.state==='active'?res.json({ok:true}):unavailable(res);
  });
  app.post(base+'/:id/cancel',authenticated,async(req,res)=>{
    const a=await participant(uuid.parse(req.params.id),req.wallet);
    if(!a)return res.sendStatus(404);
    await db.query("UPDATE sustained_quality SET state='cancelled' WHERE id=? AND state IN ('proposed','active')",[a.id]);
    res.json({ok:true});
  });
  const bonus = (agreement,run)=>db.one('SELECT * FROM sustained_quality_runs WHERE agreement=? AND id=? AND qualified=1',[agreement,run]);
  app.post(base+'/:id/runs/:run/checkout',authenticated,async(req,res)=>{
    const {version}=z.strictObject({version:z.union([z.literal(0),z.literal(1)]),accept:z.literal(true)}).parse(req.body);
    const a=await participant(uuid.parse(req.params.id),req.wallet);
    const run=a&&await bonus(a.id,uuid.parse(req.params.run));
    if(!enabled||a?.buyer!==req.wallet||!run||run.signature)return unavailable(res);
    const previous=run.quote&&JSON.parse(run.quote);
    if(previous){
      const rpc=rpcClient(env.SOLANA_RPC_URL);
      await checkMainnet(rpc);
      const height=await rpc('getBlockHeight',[{commitment:'finalized'}]);
      if(!Number.isSafeInteger(height)||!Number.isSafeInteger(previous.lastValidBlockHeight))return unavailable(res);
      if(height<=previous.lastValidBlockHeight)return previous.version===version?res.json(previous):unavailable(res);
      const earliest=await rpc('getFirstAvailableBlock');
      if(!Number.isSafeInteger(earliest)||!Number.isSafeInteger(previous.quoteSlot)||earliest>previous.quoteSlot)
        return res.status(409).json({error:'Payment history is unavailable. Verify your submitted signature.'});
      let before,complete=false;
      for(let page=0;page<10&&!complete;page++){
        const history=await rpc('getSignaturesForAddress',[a.buyer,{commitment:'finalized',limit:100,before}]);
        for(const tx of history){
          if(tx.slot<previous.quoteSlot){complete=true;break;}
          if(!tx.err&&tx.memo?.includes('DataLoom:v1:'+run.id+':')){
            await verify(tx.signature,previous.message,env.SOLANA_RPC_URL);
            const paid=await db.one('UPDATE sustained_quality_runs SET signature=? WHERE id=? AND quote=? AND signature IS NULL RETURNING signature',
              [tx.signature,run.id,run.quote]);
            return (paid??await bonus(a.id,run.id))?.signature===tx.signature?res.json({paid:true,signature:tx.signature}):unavailable(res);
          }
        }
        if(history.length<100)complete=true;
        else before=history.at(-1).signature;
      }
      if(!complete)return res.status(409).json({error:'Verify your previous signature before preparing another payment'});
    }
    const commitment=hash(JSON.stringify({agreement:a.id,run:run.id,benchmark:a.commitment,score:JSON.parse(run.result)}));
    const built=await build({buyer:a.buyer,seller:a.provider,platform:env.PLATFORM_WALLET,
      price:a.price,id:run.id,commitment,license:terms,version,rpcUrl:env.SOLANA_RPC_URL});
    const saved=await db.one(`UPDATE sustained_quality_runs SET quote=? WHERE id=? AND signature IS NULL
      AND quote IS NOT DISTINCT FROM ? RETURNING quote`,[JSON.stringify({...built,version}),run.id,run.quote]);
    return saved?res.json(JSON.parse(saved.quote)):unavailable(res);
  });
  app.post(base+'/:id/runs/:run/confirm',authenticated,async(req,res)=>{
    const {signature}=z.strictObject({signature:z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{80,90}$/)}).parse(req.body);
    const a=await participant(uuid.parse(req.params.id),req.wallet);
    const run=a&&await bonus(a.id,uuid.parse(req.params.run));
    if(a?.buyer!==req.wallet||!run?.quote||(run.signature&&run.signature!==signature))return unavailable(res);
    if(run.signature)return res.json({signature});
    try{await verify(signature,JSON.parse(run.quote).message,env.SOLANA_RPC_URL);}
    catch{return res.status(409).json({error:'Payment is pending or does not match this bonus'});}
    const saved=await db.one('UPDATE sustained_quality_runs SET signature=? WHERE id=? AND quote=? AND signature IS NULL RETURNING signature',[signature,run.id,run.quote]);
    return (saved??await bonus(a.id,run.id))?.signature===signature?res.json({signature}):unavailable(res);
  });

  if(enabled&&schedule){
    const timer=setInterval(()=>void tick().catch(()=>{}),60000);
    timer.unref();
    app.once('loom-close',()=>clearInterval(timer));
  }
  return {tick};
}
