"use strict";

const {safeFetch}=require("./safe-fetch");

const MAX_PAGES=6,CONCURRENCY=3,MAX_BYTES=1500000;
const routes=new Map([
  ["standvirtual.com",/^\/carros\/anuncio\/[\w.-]+$/i],
  ["olx.pt",/^\/d\/anuncio\/[\w.-]+$/i],
  ["piscapisca.pt",/^\/carros\/usados\/[\w.-]+\/[\w-]+$/i]
]);

// These portals identify listings by path. Never send tracking parameters,
// credentials, arbitrary paths or links embedded in the page to the server.
function publicListing(raw){
  try{
    if(typeof raw!=="string"||raw.length>2048)return null;
    const u=new URL(raw);
    const host=u.hostname.replace(/^www\./,""),path=u.pathname.replace(/\/$/,"");
    if(u.protocol!=="https:"||u.port||u.username||u.password||!routes.get(host)?.test(path))return null;
    return "https://www."+host+path;
  }catch{return null;}
}

function cents(value){
  const s=String(value??"").trim();
  if(!/^\d{1,8}(?:[.,]\d{1,2})?$/.test(s))return null;
  const n=Math.round(Number(s.replace(",","."))*100);
  return n>0?n:null;
}
const list=value=>value==null?[]:Array.isArray(value)?value:[value];
const hasType=(node,types)=>list(node?.["@type"]).some(t=>typeof t==="string"&&types.includes(t.replace(/^https?:\/\/schema\.org\//i,"")));

function pagePrice(html,url){
  // Read only top-level listing entities (including a WebPage's mainEntity).
  // Never look for matching digits in body copy, related cars or search results.
  const prices=new Set();
  let conflict=false;
  const samePage=raw=>{
    if(!raw)return true;
    try{return publicListing(new URL(raw,url).href)===url;}catch{return false;}
  };
  function offer(item){
    if(!item||!hasType(item,["Offer"])||!samePage(item.url))return;
    if(item.availability&&!/^(?:https?:\/\/schema\.org\/)?(?:InStock|LimitedAvailability|OnlineOnly)$/i.test(item.availability)){
      if(/(?:SoldOut|Discontinued|OutOfStock)$/i.test(item.availability))conflict=true;
      return;
    }
    if(item.priceValidUntil){
      const end=Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(item.priceValidUntil)?item.priceValidUntil+"T23:59:59Z":item.priceValidUntil);
      if(!Number.isFinite(end)||end<Date.now())return;
    }
    if(item.priceCurrency!=="EUR"||String(item.valueAddedTaxIncluded)==="false")return;
    if(item.businessFunction&&!/(?:^|[\/#])Sell$/i.test(item.businessFunction))return;
    const amount=cents(item.price);
    if(amount===null)return;
    if(list(item.priceSpecification).some(s=>String(s?.valueAddedTaxIncluded)==="false"||s?.billingDuration||
      (s?.price!=null&&cents(s.price)!==amount)))return;
    prices.add(amount);
  }
  function listing(item){
    if(!samePage(item?.url))return;
    if(hasType(item,["Car","Vehicle","Product","IndividualProduct"])){
      for(const entry of list(item.offers))offer(entry);
    }else if(hasType(item,["Offer"])&&item.url)offer(item);
  }
  const scripts=/<script\b([^<>]{1,2048})>/gi,close=/<\/script\s*>/gi;
  let tag;
  while((tag=scripts.exec(html))){
    const start=scripts.lastIndex;
    close.lastIndex=start;
    const end=close.exec(html);
    if(!end)break;
    scripts.lastIndex=close.lastIndex;
    if(!/\stype\s*=\s*["']application\/ld\+json(?:;[^"']*)?["']/i.test(tag[1])||end.index-start>200000)continue;
    const body=html.slice(start,end.index);
    let data;
    try{data=JSON.parse(body.trim());}catch{continue;}
    for(const root of list(data)){
      for(const node of [root,...list(root?.["@graph"])]){
        listing(node);
        if(hasType(node,["WebPage","ItemPage"])&&samePage(node.url)){
          for(const entity of list(node.mainEntity))listing(entity);
        }
      }
    }
  }
  // Open Graph product metadata is usable only when bound to this exact
  // listing and expressed in EUR. It must agree with any JSON-LD price.
  const head=html.slice(0,100000).split(/<\/head\s*>|<body\b/i,1)[0];
  const meta=new Map();
  for(const [tag] of head.matchAll(/<meta\s[^<>]{1,2048}>/gi)){
    const key=tag.match(/\sproperty\s*=\s*["'](og:url|product:price:amount|product:price:currency)["']/i)?.[1]?.toLowerCase();
    const value=tag.match(/\scontent\s*=\s*["']([^"']+)["']/i)?.[1]?.trim();
    if(!key||!value)continue;
    if(meta.has(key)&&meta.get(key)!==value)conflict=true;
    meta.set(key,value);
  }
  if(meta.has("og:url")&&!samePage(meta.get("og:url")))return {conflict:true};
  if(meta.has("og:url")&&meta.get("product:price:currency")==="EUR"){
    const amount=cents(meta.get("product:price:amount"));
    if(amount!==null)prices.add(amount);
  }
  if(conflict||prices.size>1)return {conflict:true};
  return prices.size?{amount:[...prices][0]}:null;
}

async function retrieve(url,read,deadline){
  try{
    const response=await read(url,{timeout:Math.max(1,Math.min(1400,deadline-Date.now())),maxBytes:MAX_BYTES,maxRedirects:0});
    if(!response.ok||response.status!==200||response.url!==url||
      !/^(?:text\/html|application\/xhtml\+xml)(?:;|$)/i.test(response.headers.get("content-type")))return null;
    const html=await response.text();
    if(Date.now()>=deadline||Buffer.byteLength(html)>MAX_BYTES)return null;
    return pagePrice(html,url);
  }catch{return null;}
}

// A search citation confirms the URL, not its price. Keep the two signals
// separate. Never overwrite the original price or carry a previous match over.
async function corroboratePrices(comparables,options={}){
  const rows=(Array.isArray(comparables)?comparables:[]).map(c=>{
    const evidence={...c?.evidence,price_verified:false,price_check:"unchecked"};
    delete evidence.price_observed_eur;
    delete evidence.price_checked_at;
    return {...c,evidence};
  });
  const targets=new Map();
  for(const c of rows){
    if(c.evidence.source_url_verified!==true||c.seller_type!=="professional"||
       c.country!=="PT"||c.price_basis!=="gross"||c.availability!=="available")continue;
    const url=publicListing(c.url),expected=cents(c.price_conditioned===true?c.cash_price:c.price);
    if(!url||!expected)continue;
    if(!targets.has(url)&&targets.size<MAX_PAGES)targets.set(url,[]);
    targets.get(url)?.push({evidence:c.evidence,expected});
  }
  if(!targets.size)return rows;
  const budget=Math.max(1,Math.min(3000,Number(options.timeoutMs)||3000)),deadline=Date.now()+budget;
  const queue=[...targets.keys()],observations=new Map();
  async function worker(){
    while(queue.length&&Date.now()<deadline){
      const url=queue.shift();
      const result=await retrieve(url,options.fetchImpl||safeFetch,deadline);
      observations.set(url,result);
    }
  }
  // An unresponsive page must not delay the rest of the assessment. Workers
  // only update the private map, never the objects returned after the deadline.
  let timer;
  try{
    await Promise.race([Promise.all(Array.from({length:CONCURRENCY},worker)),
      new Promise(resolve=>{timer=setTimeout(resolve,budget);})]);
  }finally{clearTimeout(timer);}
  const checkedAt=new Date().toISOString();
  for(const [url,items] of targets){
    const value=observations.get(url);
    for(const {evidence,expected} of items){
      const match=value?.amount===expected;
      evidence.price_verified=match;
      evidence.price_check=!value?"unavailable":match?"match":"conflict";
      evidence.price_checked_at=checkedAt;
      if(value?.amount)evidence.price_observed_eur=value.amount/100;
    }
  }
  return rows;
}
module.exports={corroboratePrices};
