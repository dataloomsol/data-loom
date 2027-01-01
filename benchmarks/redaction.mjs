import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {performance} from 'node:perf_hooks';
import {writeFile} from 'node:fs/promises';
import {redact} from '../backend/security.mjs';

const require=createRequire(import.meta.url);
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const url=process.env.BENCHMARK_URL||'http://127.0.0.1:4177';
const variants=[
  ['email','standard email',true,i=>`review${i}@example.test`],
  ['email','plus addressing',true,i=>`QA+${i}@sub.example.test`],
  ['email','obfuscated email',true,i=>`staff${i} [at] example [dot] test`],
  ['email','non-ASCII local part',true,i=>`élodie${i}@example.test`],
  ['key','sk-prefixed key',true,i=>`sk-SyntheticOnlyA1B2C3Code${i}`],
  ['key','GitHub-style key',true,i=>`ghp_SyntheticOnlyA1B2C3Code${i}`],
  ['key','AWS-style access key ID',true,i=>`AKIASYNTHETIC${i}XXXXX`],
  ['key','custom API credential',true,i=>`private_token=SyntheticCredentialOnly${i}`],
  ['phone','domestic spaced phone',true,i=>`415 555 01${i}`],
  ['phone','international plus phone',true,i=>`+44 7700 9000${i}`],
  ['phone','parenthesized area code',true,i=>`(415) 555-01${i}`],
  ['phone','extension',true,i=>`415-555-01${i} ext 34`],
  ['phone','short local phone',true,i=>`555-01${i}`],
  ['name','person name',true,i=>`Amelia Fieldstone-${i}`],
  ['address','street address',true,i=>`8${i} Fictional Orchard Lane`],
  ['email','invalid email lookalike',false,i=>`book${i}@local`],
  ['key','short public label',false,i=>`sk-example${i}`],
  ['key','public documentation placeholder',false,i=>`sk-ExamplePlaceholderOnly${i}`],
  ['number','public order ID',false,i=>`12345678${i}`],
  ['number','public date',false,i=>`2026-12-${i}`],
  ['number','public build number',false,i=>`build908100${i}rc`],
  ['number','public semantic version',false,i=>`2026.12.${i}`],
  ['number','public short count',false,i=>`435${i}`],
  ['text','public prose',false,i=>`Restock shelves in aisle ${i}`]
];
const records=variants.flatMap(([category,shape,sensitive,candidate])=>
  Array.from({length:20},(_,j)=>{
    const value=candidate(String(j+10));
    return {category,shape,sensitive,value,text:`Synthetic sample: <${value}>; end.`};
  }));

function score(results){
  const groups={};
  const totals={tp:0,fp:0,fn:0,tn:0,partial:0};
  results.forEach((output,i)=>{
    const {shape,sensitive,text}=records[i];
    const extracted=/^Synthetic sample: <([^>]*)>; end\.$/.exec(output);
    assert.ok(extracted,`Unexpected surrounding edit in ${shape}`);
    const changed=output!==text;
    const full=/^(?:\[(?:EMAIL|KEY|PHONE|NUMBER|ADDRESS|NAME) REDACTED\])+$/u.test(extracted[1]);
    const partial=sensitive&&changed&&!full;
    const key=sensitive?(full?'tp':'fn'):(changed?'fp':'tn');
    const group=groups[shape]??={category:records[i].category,sensitive,tp:0,fp:0,fn:0,tn:0,partial:0};
    for(const counts of [totals,group]){
      counts[key]++;
      counts.partial+=Number(partial);
    }
  });
  const {tp,fp,fn,tn}=totals;
  // Partial masks are missed positives because part of the labeled secret is still present.
  return {...totals,precision:tp/(tp+fp),recall:tp/(tp+fn),falsePositiveRate:fp/(fp+tn),byShape:groups};
}

const percentile=(sorted,p)=>sorted[Math.ceil(p*sorted.length)-1];
const workload=records.map(record=>record.text).join('\n');
const size=1024*1024;
const input=(workload+'\n').repeat(Math.ceil(size/Buffer.byteLength(workload))).slice(0,size);
const bytes=Buffer.byteLength(input);
function speed(samples){
  const sorted=samples.toSorted((a,b)=>a-b);
  const medianMs=percentile(sorted,.5);
  return {inputBytes:bytes,iterations:sorted.length,medianMs,p95Ms:percentile(sorted,.95),
    medianMiBPerSecond:bytes/1024**2/(medianMs/1000)};
}

const browser=await chromium.launch({headless:true,
  ...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{})});
try{
  const page=await browser.newPage();
  await page.goto(url,{waitUntil:'load'});
  await page.waitForFunction(()=>typeof document.querySelector('#detect')?.onclick==='function');
  const outputs=await page.evaluate(texts=>{
    const textarea=document.querySelector('#redacted');
    const button=document.querySelector('#detect');
    return texts.map(text=>{
      textarea.value=text;
      button.onclick();
      return textarea.value;
    });
  },records.map(record=>record.text));
  const browserSamples=await page.evaluate(text=>{
    const textarea=document.querySelector('#redacted');
    const button=document.querySelector('#detect');
    const samples=[];
    for(let i=0;i<55;i++){
      textarea.value=text;
      const before=performance.now();
      button.onclick();
      const elapsed=performance.now()-before;
      if(i>=5)samples.push(elapsed);
    }
    return samples;
  },input);
  const backendSamples=[];
  for(let i=0;i<55;i++){
    const before=performance.now();
    redact(input);
    if(i>=5)backendSamples.push(performance.now()-before);
  }
  const report={corpus:{records:records.length,positive:records.filter(r=>r.sensitive).length,
    negative:records.filter(r=>!r.sensitive).length,shapes:variants.length},runtime:{browser:browser.version(),node:process.version},
    browser:{accuracy:score(outputs),speed:speed(browserSamples)},
    backend:{accuracy:score(records.map(record=>redact(record.text).text)),speed:speed(backendSamples)}};
  const json=JSON.stringify(report,null,2)+'\n';
  await writeFile(process.argv[2]||'/tmp/dataloom-redaction-benchmark.json',json);
  for(const name of ['browser','backend']){
    const {byShape,...accuracy}=report[name].accuracy;
    console.log(name,{...accuracy,...report[name].speed});
  }
}finally{
  await browser.close();
}
