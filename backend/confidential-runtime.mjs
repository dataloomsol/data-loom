async function connectHost(){
 const {DstackClient}=await import('@phala/dstack-sdk');
 return new DstackClient('/var/run/dstack.sock');
}

export async function configureConfidentialRuntime(env,connect=connectHost){
 if(env.CONFIDENTIAL_RUNTIME!=='phala')return {env,ready:false,approvedHost:false};
 if(env.VERCEL)throw Error('Protected runtime cannot execute in Vercel');
 const client=await connect();
 const info=await client.info();
 if(!info.app_id||!info.compose_hash)throw Error('Protected runtime identity unavailable');
 const approved=env.CONFIDENTIAL_APPROVED_COMPOSE;
 const approvedHost=!!approved&&approved===info.compose_hash;
 const ready=approvedHost&&env.CONFIDENTIAL_STARTUP_PENDING!=='true';
 // New protected deployments derive their own key. Never silently import an old
 // Vercel-accessible key and describe it as exclusive to protected hardware.
 const derived=await client.getKey('data-loom/storage/v1','dataset-encryption','secp256k1');
 if(derived.key.length!==32)throw Error('Protected storage key has invalid length');
 return{env:{...env,STORAGE_MASTER_KEY:Buffer.from(derived.key).toString('base64'),CONFIDENTIAL_READY:ready?'true':'false'},ready,approvedHost,client,info};
}
