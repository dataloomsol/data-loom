import {createTwoKeyChain,program} from './two-key-chain.mjs';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {hash,validWallet} from './security.mjs';
import {unpaused} from './consent-ledger.mjs';

const base='/api/clean-room';
const uuid=z.string().uuid();
const field=z.string().trim().min(1).max(100);
const maxRows=10000;
const policy={analysis:'matched-conversion-rate-v1',minMatches:50,minPerOutcome:10,roundToPercentagePoints:5};
const lifetime=7*86400000;
const proposal=z.object({
  partner:z.string().refine(validWallet),leftDataset:uuid,rightDataset:uuid,
  leftKey:field,rightKey:field,outcome:field,consent:z.literal(true)
}).strict().refine(p=>p.rightKey!==p.outcome);
const approval=z.object({digest:z.string().regex(/^[a-f0-9]{64}$/),consent:z.literal(true)}).strict();

function index(content,key,outcome) {
  const rows=JSON.parse(content);
  if(!Array.isArray(rows)||rows.length>maxRows)throw Error('Invalid rows');
  const records=new Map();
  for(const row of rows){
    if(!row||typeof row!=='object'||Array.isArray(row)||!Object.hasOwn(row,key))throw Error('Missing join key');
    const id=row[key];
    if(typeof id!=='string'||!id.trim()||id.length>200||records.has(id))throw Error('Invalid join key');
    if(outcome&&(!Object.hasOwn(row,outcome)||typeof row[outcome]!=='boolean'))throw Error('Invalid outcome');
    records.set(id,outcome?row[outcome]:true);
  }
  return records;
}

export function analyzeCleanRoom(left,right,{leftKey,rightKey,outcome}) {
  let matched=0,positive=0;
  try {
    const exposure=index(left,leftKey);
    for(const [id,converted] of index(right,rightKey,outcome)){
      if(!exposure.has(id))continue;
      matched++;
      if(converted)positive++;
    }
  } catch {
    return {status:'suppressed'};
  }
  if(matched<policy.minMatches||Math.min(positive,matched-positive)<policy.minPerOutcome)return {status:'suppressed'};
  const step=policy.roundToPercentagePoints;
  return {status:'released',conversionRatePercent:Math.round(100*positive/matched/step)*step};
}

export async function installCleanRoom(app,{db,storage,authenticated,env,protectedRuntime,approvedHost,attestationClient,hostAppId}){
  const enabled=Boolean(protectedRuntime&&approvedHost&&attestationClient);
  const chain=enabled?await createTwoKeyChain({env,attestationClient,hostAppId,protectedRuntime,approvedHost}).catch(()=>null):null;
  app.get(base+'/status',(_req,res)=>res.json({enabled,maxRows,policy,mainnet:chain?{program,verifier:chain.verifier}:null}));

  await db.query(`CREATE TABLE IF NOT EXISTS clean_rooms (
    id TEXT PRIMARY KEY, proposer TEXT NOT NULL, partner TEXT NOT NULL,
    agreement TEXT NOT NULL, digest TEXT NOT NULL, expires BIGINT NOT NULL,
    state TEXT NOT NULL, document TEXT
  )`);
  await db.query('CREATE TABLE IF NOT EXISTS clean_room_releases (dataset TEXT PRIMARY KEY, room TEXT NOT NULL)');
  await db.query(`CREATE TABLE IF NOT EXISTS clean_room_chain (
    room TEXT PRIMARY KEY, link TEXT NOT NULL, anchored INTEGER NOT NULL DEFAULT 0
  )`);
  if(!enabled)return;

  const chainRow=(client,id)=>client.one('SELECT * FROM clean_room_chain WHERE room=?',[id]);
  const draft=(client,id,owner)=>client.one(`SELECT d.id,d.commitment FROM datasets d
    WHERE d.id=? AND d.owner=? AND d.state='draft' AND ${unpaused}`,[id,owner]);
  const member=(client,id,wallet)=>client.one('SELECT * FROM clean_rooms WHERE id=? AND (proposer=? OR partner=?)',[id,wallet,wallet]);
  const show=async row=>{
    const linked=await chainRow(db,row.id);
    return {
    id:row.id,state:row.state,agreement:JSON.parse(row.agreement),digest:row.digest,
    mainnet:Boolean(linked),result:row.document&&(!linked||linked.anchored===1)?JSON.parse(row.document):null
    };
  };
  const sources=async(client,agreement)=>{
    const left=await draft(client,agreement.left.dataset,agreement.left.owner);
    const right=await draft(client,agreement.right.dataset,agreement.right.owner);
    return left?.commitment===agreement.left.commitment&&right?.commitment===agreement.right.commitment;
  };

  app.post(base,authenticated,async(req,res)=>{
    const p=proposal.parse(req.body);
    if(p.partner===req.wallet||p.leftDataset===p.rightDataset)return res.status(422).json({error:'Use two distinct wallets and dataset versions.'});
    const left=await draft(db,p.leftDataset,req.wallet);
    const right=await draft(db,p.rightDataset,p.partner);
    if(!left||!right)return res.status(404).json({error:'Each party must supply an active private draft version.'});
    const id=randomUUID(),expires=Date.now()+lifetime;
    const agreement={room:id,policy,expires,left:{owner:req.wallet,dataset:left.id,commitment:left.commitment,key:p.leftKey},
      right:{owner:p.partner,dataset:right.id,commitment:right.commitment,key:p.rightKey,outcome:p.outcome}};
    const document=JSON.stringify(agreement),digest=hash(document);
    await db.query(`INSERT INTO clean_rooms(id,proposer,partner,agreement,digest,expires,state) VALUES(?,?,?,?,?,?,'proposed')`,
      [id,req.wallet,p.partner,document,digest,expires]);
    res.status(201).json({id,digest});
  });
  app.get(base,authenticated,async(req,res)=>{
    const {rows}=await db.query('SELECT * FROM clean_rooms WHERE proposer=? OR partner=? ORDER BY expires DESC LIMIT 100',[req.wallet,req.wallet]);
    res.json({rooms:await Promise.all(rows.map(show))});
  });
  app.get(base+'/:id',authenticated,async(req,res)=>{
    const room=await member(db,uuid.parse(req.params.id),req.wallet);
    if(!room)return res.sendStatus(404);
    res.json(await show(room));
  });
  app.post(base+'/:id/approve',authenticated,async(req,res)=>{
    const id=uuid.parse(req.params.id),{digest}=approval.parse(req.body);
    const room=await db.one(`UPDATE clean_rooms SET state='approved' WHERE id=? AND partner=? AND digest=?
      AND state='proposed' AND expires>? AND NOT EXISTS (SELECT 1 FROM clean_room_chain c WHERE c.room=clean_rooms.id) RETURNING id`,[id,req.wallet,digest,Date.now()]);
    if(!room)return res.status(409).json({error:'This agreement cannot be approved.'});
    res.json({approved:true});
  });
  app.post(base+'/:id/cancel',authenticated,async(req,res)=>{
    const room=await db.one(`UPDATE clean_rooms SET state='cancelled' WHERE id=? AND (proposer=? OR partner=?)
      AND state IN ('proposed','approved') AND NOT EXISTS (SELECT 1 FROM clean_room_chain c WHERE c.room=clean_rooms.id) RETURNING id`,[uuid.parse(req.params.id), req.wallet,req.wallet]);
    if(!room)return res.sendStatus(404);
    res.json({cancelled:true});
  });
  app.post(base+'/:id/mainnet',authenticated,async(req,res)=>{
    if(!chain)return res.status(503).json({error:'Mainnet verification is unavailable.'});
    const id=uuid.parse(req.params.id);
    const {action,version}=z.object({action:z.enum(['link','status','propose','approve','record','cancel']),
      version:z.union([z.literal(0),z.literal(1)]).optional()}).strict().parse(req.body);
    const room=await member(db,id,req.wallet);
    if(!room)return res.sendStatus(404);
    if(action==='link'){
      if(room.proposer!==req.wallet||room.state!=='proposed'||Number(room.expires)<=Date.now())return res.sendStatus(409);
      if(!await chainRow(db,id)){
        const link=await chain.reserve(room);
        const linked=await db.transaction(async tx=>{
          const locked=await tx.one("UPDATE clean_rooms SET state=state WHERE id=? AND state='proposed' RETURNING id",[id]);
          if(!locked)return false;
          await tx.query('INSERT INTO clean_room_chain(room,link) VALUES(?,?) ON CONFLICT(room) DO NOTHING',[id,JSON.stringify(link)]);
          return true;
        });
        if(!linked)return res.sendStatus(409);
      }
    }
    const row=await chainRow(db,id);
    if(!row)return res.sendStatus(404);
    const link=JSON.parse(row.link);
    try{
      if(action!=='link'&&action!=='status'){
        if(version===undefined||Number(room.expires)<=Date.now())return res.sendStatus(409);
        return res.json(await chain.prepare(room,link,req.wallet,action,version));
      }
      const state=await chain.state(room,link);
      if(state.state==='approved'&&room.state==='proposed'){
        await db.query("UPDATE clean_rooms SET state='approved' WHERE id=? AND state='proposed' AND expires>?",[id,Date.now()]);
      }
      if(state.state==='cancelled'){
        await db.query("UPDATE clean_rooms SET state='cancelled' WHERE id=? AND state IN ('proposed','approved','complete')",[id]);
      }
      const anchored=state.state==='complete'&&room.state==='complete'&&state.commitment===chain.resultHash(room,link);
      if(anchored)await db.query('UPDATE clean_room_chain SET anchored=1 WHERE room=?',[id]);
      res.json({state:state.state,address:link.address,verifier:link.verifier,expires:link.expires,agreement:link.agreement,
        opening:link.opening,...(anchored?{resultCommitment:state.commitment,resultOpening:link.resultOpening}:{})});
    }catch(error){
      const messages=['Mainnet simulation failed. Check room state and wallet SOL balance.',
        'Action does not match the finalized room state','Phala receipt verification did not pass'];
      res.status(409).json({error:messages.includes(error.message)?error.message:'Mainnet room verification is temporarily unavailable.'});
    }
  });
  app.post(base+'/:id/run',authenticated,async(req,res)=>{
    const id=uuid.parse(req.params.id),room=await member(db,id,req.wallet);
    if(!room)return res.sendStatus(404);
    const linked=await chainRow(db,id);
    const pending={pendingMainnetResult:true};
    if(room.state==='complete')return res.json(linked&&linked.anchored!==1?pending:JSON.parse(room.document));
    if(linked){
      if(!chain)return res.status(503).json({error:'Mainnet verification is unavailable.'});
      const state=await chain.state(room,JSON.parse(linked.link)).catch(()=>null);
      if(state?.state!=='approved')return res.status(409).json({error:'Refresh and confirm both finalized mainnet approvals first.'});
    }
    if(room.state!=='approved'||Number(room.expires)<=Date.now())return res.status(409).json({error:'Both parties must approve the unexpired agreement.'});
    const a=JSON.parse(room.agreement);
    const versions=[a.left.dataset,a.right.dataset].sort();
    const unavailable=()=>res.status(409).json({error:'An input is no longer eligible or has already been used in a clean room.'});
    if(!await sources(db,a)||await db.one('SELECT dataset FROM clean_room_releases WHERE dataset IN (?,?) LIMIT 1',versions))return unavailable();

    const read=async source=>{
      const {content,salt,owner}=await storage.get(source.dataset);
      if(owner!==source.owner||!salt||hash(salt+'\n'+content)!==source.commitment)throw Error('Commitment mismatch');
      return content;
    };
    let left,right;
    try { [left,right]=await Promise.all([read(a.left),read(a.right)]); }
    catch { return res.status(409).json({error:'Dataset versions could not be verified.'}); }
    const result=analyzeCleanRoom(left,right,{leftKey:a.left.key,rightKey:a.right.key,outcome:a.right.outcome});
    const report={format:'dataloom-clean-room-v1',room:id,agreementDigest:room.digest,result,created:new Date().toISOString()};
    const reportData=hash(JSON.stringify(report));
    const quote=await attestationClient.getQuote(Buffer.from(reportData,'hex')).catch(()=>null);
    if(!quote?.quote)return res.status(503).json({error:'Clean room attestation is unavailable.'});
    const document={report,attestation:{reportData,quote}};

    const conflict=new Error('Clean room version already used');
    const saved=await db.transaction(async tx=>{
      const locked=await tx.one('UPDATE clean_rooms SET state=state WHERE id=? RETURNING *',[id]);
      if(locked.state==='complete')return JSON.parse(locked.document);
      if(locked.state!=='approved'||Number(locked.expires)<=Date.now())return null;
      for(const version of versions){
        await tx.one('UPDATE datasets SET state=state WHERE id=? RETURNING id',[version]);
      }
      if(!await sources(tx,a))return null;
      for(const version of versions){
        const reserved=await tx.one(`INSERT INTO clean_room_releases(dataset,room) VALUES(?,?)
          ON CONFLICT(dataset) DO NOTHING RETURNING dataset`,[version,id]);
        if(!reserved)throw conflict;
      }
      await tx.query("UPDATE clean_rooms SET state='complete',document=? WHERE id=?",[JSON.stringify(document),id]);
      return document;
    }).catch(error=>{if(error===conflict)return null;throw error;});
    if(!saved)return unavailable();
    res.json(linked?pending:saved);
  });
}
