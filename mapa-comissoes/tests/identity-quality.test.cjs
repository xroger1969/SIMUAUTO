const test=require("node:test");
const assert=require("node:assert/strict");
const {sameModel,modelFamilyKey,normalizeVehicleIdentity,selectEligibleComparables,recommendationEvidence}
  =require("../comparador-auto-pro/commercial-identity");
const {estimateMileage,marketSearchPlan}=require("../api/comparador-market")._test;

const cla={make:"Mercedes-Benz",model:"CLA 45 AMG 4MATIC SB",trim:"45 AMG 4MATIC",
  fuel:"petrol",year:2015,power_cv:360.3,mileage_km:99000};
const proof={verified:true,source_url_verified:true,observed_at:new Date().toISOString(),
  source:"web_search_source",price_check:"match",price_verified:true};
function ad(id,patch={}){
  return {...cla,model:"CLA Shooting Brake",power_cv:360,mileage_km:100000,price:25000,
    url:"https://dealer.example/car/"+id,listing_id:id,country:"PT",seller_type:"professional",
    availability:"available",price_basis:"gross",evidence:{...proof},...patch};
}

test("CLA Shooting Brake separates the commercial body, derivative and traction in both naming directions",()=>{
  for(const model of ["CLA 45 AMG 4MATIC SB","CLA45 AMG 4MATIC Shooting-Brake","CLA 45 AMG 4MATIC X117"]){
    const raw={...cla,model,trim:null};
    const normalized=normalizeVehicleIdentity(raw);
    assert.equal(normalized.model,"CLA Shooting Brake");
    assert.equal(normalized.trim,"45 AMG 4MATIC");
    assert.equal(normalized.drivetrain,"awd");
    assert.equal(normalized.commercial_identity.raw.model,model);
    assert.deepEqual(normalizeVehicleIdentity(normalized),normalized);
    assert.equal(modelFamilyKey(raw.make,model),"cla shooting brake");
    assert.ok(sameModel(raw,ad(1)));
    assert.ok(sameModel(ad(1),raw));
  }
  const plan=marketSearchPlan(cla,1);
  assert.equal(plan.family_model,"cla shooting brake");
  assert.ok(plan.search_aliases.some(x=>/shooting brake/i.test(x)));
  assert.ok(!plan.search_aliases.some(x=>/45.*45/.test(x)));
  assert.equal(selectEligibleComparables(cla,[ad(1)]).rows.length,1);
});

test("CLA never silently changes body, engine badge, generation, traction or fuel",()=>{
  for(const patch of [
    {model:"CLA Coupé"},{model:"CLA"},{model:"CLA C117"},{model:"CLA Shooting Brake",body_type:"Coupé"},
    {model:"GLA"},{model:"Classe A"},{model:"CLA 35 AMG SB",trim:"45 AMG 4MATIC"},
    {trim:"35 AMG 4MATIC"},{trim:"45 S AMG 4MATIC+"},{trim:"180 d"},
    {fuel:"diesel"},{generation:"X118"},{drivetrain:"fwd"}
  ]){
    const r=selectEligibleComparables({...cla,generation:"X117"},[ad(1,patch)]);
    assert.equal(r.rows.length,0,JSON.stringify(patch));
  }
});

test("same badge with different power remains provisional and cannot move the 360 cv reference",()=>{
  const uncertain=[ad(2,{power_cv:381}),ad(3,{power_cv:null})];
  assert.equal(selectEligibleComparables(cla,uncertain).rows.length,2);
  assert.ok(uncertain.every(c=>!recommendationEvidence(c,{},cla)));
  const selected=selectEligibleComparables(cla,[...uncertain,ad(1)]);
  assert.deepEqual(selected.rows.map(r=>r.comp.listing_id),[1]);
});

test("portal and listing id deduplicate query variants, not independent hosts or placeholder ids",()=>{
  const source=ad("l-255",{url:"https://www.dealer.example/offer?type=full",source_domain:"example.com"});
  const repeat=ad("l-255",{url:"https://dealer.example/new-link",source_domain:"mirror.example",price:24000});
  const other=ad("l-255",{url:"https://other.example/offer",source_domain:"example.com"});
  const r=selectEligibleComparables(cla,[source,repeat,other]);
  assert.equal(r.rows.length,2);
  assert.match(r.excluded[0].reason,/duplicado/);
  assert.equal(selectEligibleComparables({...cla,listing_id:"l-255"},[repeat],{source_url:source.url}).rows.length,0);
  for(const id of [null,"unknown","n/a","desconhecido","0","-"]){
    assert.equal(selectEligibleComparables(cla,[ad(1,{listing_id:id}),ad(2,{listing_id:id})]).rows.length,2);
  }
  const portal=ad(1,{url:"https://www.standvirtual.com/carros/1"});
  const stand=ad(1,{url:"https://stand.standvirtual.com/1"});
  assert.equal(selectEligibleComparables(cla,[portal,stand]).rows.length,1);
});

test("the strongest listing wins in any order, including a broadened market",()=>{
  const weak=ad("same",{price:17000,evidence:{...proof,price_verified:false,price_check:"unavailable"}});
  const strong=ad("same",{url:"https://dealer.example/same?display=3"});
  for(const items of [[weak,strong],[strong,weak]]){
    const selected=selectEligibleComparables(cla,items,{minSimilarity:99});
    assert.equal(selected.rows.length,1);
    assert.equal(selected.rows[0].comp.price,strong.price);
  }
  const far=ad("same",{year:2013,mileage_km:190000});
  const farClone={...far,url:far.url+"?view=grid"};
  const r=selectEligibleComparables(cla,[far,farClone],{minSimilarity:99});
  assert.equal(r.broadenedMarket,true);
  assert.equal(r.rows.length,1);
  assert.match(r.excluded[0].reason,/duplicado/);
});

test("source price conflicts are never provisional and legacy URL-only corroboration cannot support a firm price",()=>{
  const conflict=ad(1,{evidence:{...proof,price_check:"conflict",price_verified:false}});
  const r=selectEligibleComparables(cla,[conflict]);
  assert.equal(r.rows.length,0);
  assert.match(r.excluded[0].reason,/preço/);
  const legacy={...proof};
  delete legacy.price_check;
  delete legacy.price_verified;
  assert.equal(recommendationEvidence(ad(1,{evidence:legacy}),{},cla),false);
  for(const price_check of ["unchecked","unavailable","match","manual"]){
    const item=ad(1,{evidence:{...proof,price_check,price_verified:false}});
    assert.equal(recommendationEvidence(item,{},cla),false);
    assert.equal(selectEligibleComparables(cla,[item]).rows.length,1);
  }
  assert.ok(recommendationEvidence(ad(1,{evidence:{...proof,price_check:"manual"}}),{},cla));
});

test("mileage and adjusted prices use the same corroborated cohort, independent of weaker prices",()=>{
  const ads=[ad(1),ad(2,{mileage_km:120000}),ad(3,{mileage_km:220000,evidence:{...proof,source_url_verified:false}}),
    ad(4,{mileage_km:190000,evidence:{...proof,observed_at:"2020-01-01"}}),ad(5,{mileage_km:55000,year:null}),
    ad(6,{mileage_km:10000,evidence:{...proof,price_check:"unchecked",price_verified:false}})];
  const result=estimateMileage({subject:{...cla,mileage_km:null},comparables:ads});
  assert.equal(result.subject.mileage_km,110000);
  assert.equal(result.subject.mileage_estimate.sample_size,2);
  const selected=selectEligibleComparables(result.subject,ads);
  assert.deepEqual(selected.rows.map(row=>row.comp.url),result.subject.mileage_estimate.urls);
  assert.equal(selected.excluded.length,4);
});

test('old records without the evidence source or a price check cannot become recommendations',()=>{
  const legacy={...proof};
  delete legacy.source;delete legacy.price_verified;delete legacy.price_check;
  assert.equal(recommendationEvidence(ad(1,{evidence:legacy}),{},cla),false);
});
