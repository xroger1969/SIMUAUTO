// Synthetic scenarios with fixed commercial assumptions. No network or storage.
import test from 'node:test';
import assert from 'node:assert/strict';
import {isDeepStrictEqual as same} from 'node:util';
import './commercial-identity.js';
import {evaluatePurchase} from './valuation.js';
const records=[
 ['Renault','ZOE','Intens',2020,'electric',135,71000,13500,52],
 ['Tesla','Model Y','Long Range AWD',2021,'electric',351,87000,29100,75],
 ['Peugeot','2008','GT',2022,'diesel',130,37000,22000],
 ['Mercedes-Benz','CLA 180 d','AMG Line',2020,'diesel',116,91000,24300],
 ['BMW','225xe','iPerformance',2017,'phev',225,130000,16400,7.6],
 ['Toyota','Corolla','1.8 Comfort',2019,'hybrid',122,78000,19100],
 ['Volkswagen','Golf','Life',2024,'petrol',115,36000,25100],
 ['Citroën','C4 Grand Picasso','BlueHDi',2016,'diesel',120,216000,12000],
 ['Hyundai','Kona','Premium',2023,'electric',204,43500,22800,64],
 ['BMW','X5','xDrive45e',2021,'phev',394,91000,45000,24],
];
const now=Date.now(),date=h=>new Date(now-3600000*h).toISOString();
const types=['missing-price-check','source-or-price-mismatch','stale-and-future','incomplete','unavailable-or-private'];

for(const [i,[make,model,trim,year,fuel,power_cv,mileage_km,market,battery_kwh]] of records.entries()){
 const subject={make,model,trim,year,fuel,power_cv,mileage_km,transmission:i===7?'manual':'automatic',battery_kwh};
 function ad(n,price){
   return {...subject,seller_name:'Stand '+n,seller_type:'professional',country:'PT',price_basis:'gross',availability:'available',
     price,url:'https://mock'+n+'.example/car/'+i,listing_id:'unit-'+n,evidence:{verified:true,source_url_verified:true,
     source:'web_search_source',price_verified:true,price_check:'match',price_observed_eur:price,observed_at:date(i*9+n),price_checked_at:date(i+1)}};
 }
 const pair=[ad(1,market),ad(2,market+750)];
 for(const [k,type] of types.entries())test(make+" "+model+" · "+type,()=>{
   const sign=(i+k)%2?1:-1;
   const fake=[3,4,5].map(n=>ad(n,Math.round(market*(1+sign*(.09+.025*n)))));
   const e=fake.map(x=>x.evidence);
   for(const a of e){if(k===0){delete a.price_verified;delete a.price_check;delete a.price_observed_eur;delete a.price_checked_at;}}
   if(k===1){e[0].verified=false;e[1].source_url_verified=false;e[2].price_verified=false;e[2].price_check='conflict';e[2].price_observed_eur=2100;}
   if(k===2){e[0].observed_at=date(8*24);e[1].price_checked_at=date(10*24);e[2].observed_at=date(-2);}
   if(k===3){fake[0].mileage_km=null;fake[1].year=null;fake[2].fuel=null;}
   if(k===4){fake[0].availability='sold';fake[1].seller_type='private';fake[2].price_basis='unknown';}
   const target_margin=[null,3500,4200,0,null][k],risk_reserve=50*k;
   const costs={transport:50*i,reconditioning:100*k,warranty_reserve:100};
   const fixed=50*i+100*k+100;
   const likely=Math.round(market*.98);
   const target=target_margin??Math.round((likely<=15000?3500:likely<=20000?3500+.20*(likely-15000):4500+.10*(likely-20000))/50)*50;
   const ceiling=likely-target-fixed-risk_reserve;
   const current=ceiling+[-1200,0,500,1100,5500][(i+k)%5];
   const input={subject,target_margin,risk_reserve,costs,current_purchase_price:current,condition_report:{assessed:true,battery_soh_pct:94,findings:[]}};
   const run=(arr,extra={})=>evaluatePurchase({...input,comparables:arr,...extra});
   const base=run(pair),mixed=run([fake[1],...pair,fake[2],fake[0]]),none=run(fake);
   const more=run([...fake,...pair],{target_margin:target+500}),costly=run([...pair,...fake],{costs:{...costs,transport:costs.transport+250}});
   const checks={
    baseline:base.purchase.eligible&&base.market.comparablesUsed===2&&base.market.verifiedProfessionals===2,
    neutral:same(base.purchase,mixed.purchase)&&same(base.commercial,mixed.commercial),
    unchanged:['marketValue','saleLikely','saleFast','dispersion','confidencePct','comparablesUsed','verifiedProfessionals'].every(k=>base.market[k]===mixed.market[k]),
    absolute:mixed.market.saleLikely===likely&&mixed.purchase.targetMargin===target&&mixed.purchase.effectiveCeiling===ceiling&&mixed.purchase.expectedMargin===likely-current-risk_reserve-fixed,
    margin:more.purchase.effectiveCeiling===ceiling-500,
    cost:costly.purchase.effectiveCeiling===ceiling-250,
    empty:!none.purchase.eligible&&!Number.isFinite(none.purchase.maxPurchase)&&none.commercial.tone!=='green',
    count:mixed.market.comparablesExcluded===3&&mixed.market.comparablesUsed===2,
    signal:mixed.commercial.tone===(current<=ceiling?'green':current>likely-fixed-risk_reserve-Math.min(1200,target)?'red':'amber')
   };
   for(const [key,value] of Object.entries(checks))assert.ok(value,key);
   if(k===0){
     const legacy=structuredClone(fake);
     for(const c of legacy)delete c.evidence.source;
     assert.deepEqual(run([...pair,...legacy]).purchase,base.purchase);
   }
 });
}
