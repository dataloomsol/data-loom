import {readFileSync} from 'node:fs';
import {z} from 'zod';

const sources={
  DrivenData:'www.drivendata.org',
  'Mozilla Data Collective':'competitions.mozilladatacollective.com',
  Zindi:'zindi.world'
};
const listing=z.strictObject({
  source:z.enum(Object.keys(sources)),
  title:z.string().trim().min(1).max(140),
  url:z.url({protocol:/^https$/}),
  deadline:z.iso.datetime(),
  prize:z.string().trim().min(1).max(60)
}).refine(({source,url})=>{
  const target=new URL(url);
  return target.hostname===sources[source]&&!target.username&&!target.password&&!target.port
    &&target.pathname.startsWith('/competitions/')&&!target.search&&!target.hash;
},'Use the official competition page.');
const catalog=z.array(listing).max(100).parse(JSON.parse(readFileSync(
  new URL('./external-bounties.json',import.meta.url),'utf8')));

export function openExternalBounties(entries=catalog,now=Date.now()){
  const active=new Map();
  for(const item of entries){
    if(Date.parse(item.deadline)>now&&!active.has(item.url))active.set(item.url,item);
  }
  return [...active.values()].sort((a,b)=>a.deadline.localeCompare(b.deadline));
}
