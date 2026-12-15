const test=require("node:test");
const assert=require("node:assert/strict");
const {readFileSync}=require("node:fs");
const {join}=require("node:path");
require("../comparador-auto-pro/commercial-identity.js");
const {finalizeMarketResponse}=require("../api/comparador-market")._test;
const {corroboratePrices}=require("../lib/price-evidence");
const source=readFileSync(join(__dirname,"../comparador-auto-pro/valuation.js"));
const engine=import("data:text/javascript;base64,"+source.toString("base64"));

// Synthetic records and simulated search sources. No providers or storage.
const car={make:"Peugeot",model:"2008",trim:"GT",year:2022,fuel:"diesel",
  mileage_km:37000,power_cv:130,transmission:"automatic",price:20500};
function advert(n,price){
  return {...car,price,url:"https://www.standvirtual.com/carros/anuncio/test-fixture-"+n,seller_name:"Stand "+n,
    seller_type:"professional",country:"PT",price_basis:"gross",availability:"available"};
}
const pair=[advert(1,22000),advert(2,23000)];
const higher=[advert(3,27000),advert(4,28000),advert(5,29000)];
async function evaluate(ads,sources=ads,overrides={}){
  const {evaluatePurchase}=await engine;
  const response=await finalizeMarketResponse({
    status:"completed",output:[{type:"web_search_call",action:{sources:sources.map(({url})=>({url}))}}],
    output_text:JSON.stringify({subject:car,comparables:ads})
  },null,null,null,{preserveIdentity:true});
  const comparables=await corroboratePrices(response.comparables,{fetchImpl:async url=>{
    const price=sources.find(row=>row.url===url)?.price;
    const listing={"@type":"Car",offers:{"@type":"Offer",priceCurrency:"EUR",price}};
    return {ok:true,status:200,url,headers:new Headers({"content-type":"text/html"}),
      text:async()=>'<script type="application/ld+json">'+JSON.stringify(listing)+'</script>'};
  }});
  return evaluatePurchase({subject:response.subject,comparables,
    current_purchase_price:car.price,...overrides});
}

test("three unsupported prices cannot turn two sourced adverts into a green light",async()=>{
  const base=await evaluate(pair);
  assert.equal(base.purchase.eligible,true);
  assert.equal(base.market.saleLikely,21560);
  assert.equal(base.purchase.effectiveCeiling,16910);
  assert.equal(base.commercial.tone,"red");
  for(const ads of [pair.concat(higher),higher.concat(pair)]){
    const mixed=await evaluate(ads,pair);
    assert.equal(mixed.market.comparablesReceived,5);
    assert.equal(mixed.market.comparablesUsed,2);
    assert.equal(mixed.market.verifiedProfessionals,2);
    assert.equal(mixed.market.comparablesExcluded,3);
    for(const key of ["marketValue","saleLikely","saleFast","dispersion","confidencePct"])
      assert.equal(mixed.market[key],base.market[key],key);
    assert.deepEqual(mixed.purchase,base.purchase);
    assert.equal(mixed.commercial.tone,"red");
  }
});

test("matching links without year, version, powertrain or mileage cannot justify buying",async()=>{
  const sparse=higher.map(row=>({...row,year:null,trim:null,fuel:null,mileage_km:null,power_cv:null,transmission:null}));
  const result=await evaluate(sparse);
  assert.equal(result.market.verifiedProfessionals,0);
  assert.equal(result.purchase.eligible,false);
  assert.ok(Number.isNaN(result.purchase.maxPurchase));
  assert.equal(result.commercial.tone,"neutral");
  assert.ok(result.market.confidencePct<=47);
});

test("incomplete subject or absent bid cannot produce a positive purchase decision",async()=>{
  for(const patch of [{trim:"Por confirmar"},{mileage_km:-1},{year:0}]){
    const result=await evaluate(higher,higher,{subject:{...car,...patch}});
    assert.equal(result.purchase.eligible,false);
    assert.notEqual(result.commercial.tone,"green");
  }
  for(const price of [0,-5,null]){
    const result=await evaluate(higher,higher,{current_purchase_price:price});
    assert.ok(Number.isNaN(result.purchase.currentPrice));
    assert.equal(result.commercial.tone,"neutral");
  }
});

test("an electric car without a battery health report cannot receive a positive written decision",async()=>{
  const electric={...car,make:"Renault",model:"ZOE",trim:"Intens",fuel:"electric",battery_kwh:52};
  const ads=higher.map(row=>({...row,make:electric.make,model:electric.model,trim:electric.trim,
    fuel:electric.fuel,battery_kwh:electric.battery_kwh}));
  const pending=await evaluate(ads,ads,{subject:electric});
  assert.equal(pending.purchase.eligible,true);
  assert.equal(pending.commercial.tone,"neutral");
  assert.match(pending.purchase.decision,/SOH/);
  const checked=await evaluate(ads,ads,{subject:electric,condition_report:{assessed:true,battery_soh_pct:92}});
  assert.equal(checked.commercial.tone,"green");
  assert.equal(checked.purchase.effectiveCeiling,pending.purchase.effectiveCeiling);
});

test("costing a critical diagnosis leaves the repair unresolved and the quote provisional",async()=>{
  const finding={component:"gearbox",category:"mechanical",action:"diagnose",
    status:"suspected",evidence:"Ruído na caixa",safety_critical:true};
  const original=await evaluate(higher);
  assert.equal(original.commercial.tone,"green");
  const cost={parts_min_eur:0,parts_max_eur:0,labour_min_eur:125,labour_max_eur:125,
    source_verified:true,source_url:"https://oficina.example/teste",price_basis:"gross"};
  const second={...finding,action:"repair",safety_critical:false,status:"confirmed",cost};
  for(const findings of [[finding],[{...finding,cost}],[finding,second],[second,finding]]){
    const result=await evaluate(higher,higher,{condition_report:{assessed:true,findings},
      reconditioning_settings:findings.length===1&&!findings[0].cost?{overrides:{gearbox:125}}:{}});
    assert.equal(result.purchase.fixedCosts,125);
    assert.equal(result.reconditioning.hasCriticalUnpriced,true);
    assert.equal(result.purchase.eligible,false);
    assert.ok(Number.isNaN(result.purchase.maxPurchase));
    assert.equal(result.purchase.provisionalMaxPurchase,original.purchase.maxPurchase-125);
    assert.equal(result.commercial.tone,"neutral");
    assert.equal(result.commercial.criticalPending,true);
    assert.match(result.commercial.verdict,/diagnóstico crítico/);
    assert.match(result.purchase.decision,/provisório/);
  }
});

test("the learned trade limit applies equally before and after preparation without changing minimum margin",async()=>{
  const rules=[1,2,3].map(n=>({analysis_id:"case-"+n,active:true,updated_at:new Date().toISOString(),
    scope:{...car,registration:"00-AB-0"+n},effect:{mode:"supervised",version:1,
      kind:"purchase",price_basis:"gross",fees_confirmed:true,value:15500,baseline_sale:25000}}));
  for(const repairs of [0,500,7000]){
    const input={costs:{reconditioning:repairs}};
    const original=await evaluate(higher,higher,input);
    const learned=await evaluate(higher,higher,{...input,learning_rules:rules});
    const cap=Math.floor(original.market.saleLikely*.62);
    assert.equal(learned.purchase.tradeLimited,true);
    assert.equal(learned.purchase.tradeCeiling,cap);
    assert.equal(learned.purchase.purchaseWithoutRepairs,cap);
    assert.equal(learned.purchase.purchaseWithRepairs,Math.min(cap,original.purchase.purchaseWithRepairs));
    assert.equal(learned.purchase.absoluteMax,original.purchase.absoluteMax);
    assert.equal(learned.purchase.fixedCosts,repairs);
    assert.ok(learned.purchase.purchaseWithoutRepairs-learned.purchase.purchaseWithRepairs<=repairs);
  }
});

test("the direction of a correction respects the lower weight of personal estimates",async()=>{
  const {learningCalibration}=await engine;
  const feedback=(n,kind,value)=>({analysis_id:"sale-"+n,active:true,updated_at:new Date().toISOString(),
    scope:{...car,registration:"00-AB-0"+n},effect:{mode:"supervised",version:1,kind,value,baseline_sale:25000}});
  const sold=feedback(1,"retail_sale",22500);
  const estimates=[feedback(2,"retail_estimate",27500),feedback(3,"retail_estimate",27500)];
  const mixed=learningCalibration([sold,...estimates],car);
  assert.equal(mixed.confirmedSales,1);
  assert.equal(mixed.retailSamples,3);
  assert.ok(mixed.saleAdjustmentPct<0&&mixed.saleAdjustmentPct>=-.05);
  const tied=learningCalibration([sold,feedback(4,"retail_sale",27500)],car);
  assert.ok(Math.abs(tied.saleAdjustmentPct)<1e-12);
});
