import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import "./commercial-identity.js";

const local = name => readFile(new URL(name, import.meta.url), "utf8");
const mod = async name => import("data:text/javascript;base64," + Buffer.from(await local(name)).toString("base64"));
const { evaluatePurchase, learningCalibration } = await mod("./valuation.js");
const { relevantMemories } = await mod("./memory.js");
const app = await local("./app-v2.js");
const handler = app.slice(app.indexOf("function renderPriceReview(result)"), app.indexOf("function renderResearchStats(market)"));
const subject = {make:"Tesla",model:"Model Y",trim:"Long Range",fuel:"electric",year:2023,battery_kwh:75,mileage_km:50000,origin:"national"};
const now = new Date().toISOString();
const rules = [4400,4500,4800].map((value,i)=>({id:"rule-"+i,analysis_id:"past-"+i,statement:"margem",scope:{...subject,registration:"fixture-"+i},effect:{mode:"supervised",version:1,kind:"margin",value},updated_at:now}));
const inputs = {tax:{mode:"gross",vatRate:0.23}, parameters:{costs:{},reconditioning_settings:{},source_context:{}}, purchase:{marginMode:"auto",currentPrice:23000,riskReserve:0}, condition_report:{},subject};
function scenario({checked=false, mode="refinement", outcome="ok", registeredRules=rules}={}){
  const element=()=>({children:[],append(...x){this.children.push(...x)},appendChild(x){this.children.push(x)},replaceChildren(){this.children=[]},addEventListener(_,fn){this.callback=fn}});
  const parts={priceReview:element(),priceReviewRows:element(),priceReviewTitle:element()};
  const fakeAds=Array.from({length:3},(_,i)=>({...subject,price:31000+i*250,mileage_km:50000+i*1000,
    label:"Fixture "+i,seller_name:"Stand "+i,seller_type:"professional",country:"PT",price_basis:"gross",availability:"available",
    url:"https://stand"+i+".example/car/"+i,source_domain:"stand"+i+".example",listing_id:"listing-"+i,observed_at:now,
    evidence:{verified:true,observed_at:now,source:"web_search",source_url_verified:true,price_verified:i!==0||checked,price_check:i===0?(checked?"manual":"unchecked"):"match"}}));
  const result={...inputs,comparables:fakeAds,market:{comment:mode,dealer_memories:relevantMemories(rules,subject)}};
  const context={market:{comparables:fakeAds},allRules:result.market.dealer_memories};
  const state={writes:[],evaluations:[],alerts:[],context,result};
  const env = {
    q:id=>parts[id],document:{createElement:element},window:{confirm:()=>true},fmt:String,
    DEAL:{minimum_margin:1200},manualPriceRow:comp=>({url:comp.url,price:comp.price,checked:comp.evidence.price_check==="manual"}),
    evaluateBasePurchase:input=>{
      const originalCal=learningCalibration(input.learning_rules,subject,{excludeAnalysisId:"current"});
      const out=evaluatePurchase(input);
      state.evaluations.push({input,learned:originalCal.learnedMargin,priceVerified:input.comparables[0].evidence.price_verified});
      return out;
    },
    renderResult:()=>{},persistCompletedAnalysis:async(...a)=>{state.writes.push(a);return true},
    toast:msg=>state.alerts.push(msg)
  };
  const entry=new Function("env","state","registeredRules","outcome",`
    const {q,document,window,fmt,DEAL,manualPriceRow,evaluateBasePurchase,renderResult,persistCompletedAnalysis,toast}=env;
    let currentMarketData=state.context,currentAnalysisId="current",currentResult=state.result,session={user:{id:"owner-1"}};
    let activeOperation=null,currentHistoryRevision=null;
    const beginOperation=(kind,analysisId)=>(activeOperation={kind,analysisId,owner:session.user.id});
    const assertOperation=op=>{if(activeOperation!==op||op.owner!==session.user.id)throw Error("stale")};
    const finishOperation=()=>{activeOperation=null};
    const loadMemories=async()=>{
      if(outcome==="fail")throw Error("load unavailable");
      if(outcome==="owner-mid")session={user:{id:"owner-2"}};
      if(outcome==="analysis-mid")currentAnalysisId="other";
      return registeredRules;
    };
    ${handler}
    renderPriceReview(currentResult);
    if(outcome==="owner-before")session={user:{id:"owner-2"}};
  `);
  entry(env,state,registeredRules,outcome);
  return {state,run:()=>parts.priceReviewRows.children[0].children[2].callback()};
}
for(const mode of ["refinement","market_refresh"])for(const checked of [false,true]){
  test(mode+" "+(checked?"undo":"confirm")+" preserves supervised margin",async()=>{
    const s=scenario({mode,checked});
    assert.deepEqual(s.state.context.allRules,[]);
    await s.run();
    assert.equal(s.state.evaluations.length,1);
    assert.equal(s.state.evaluations[0].learned,4500);
    assert.equal(s.state.evaluations[0].priceVerified,!checked);
    assert.equal(s.state.writes.length,1);
    assert.equal(s.state.writes[0].at(-1),"price_check");
  });
}
for(const outcome of ["owner-before","owner-mid","analysis-mid","fail"]){
  test(outcome+" does not recalculate or save",async()=>{
    const s=scenario({outcome});
    await s.run();
    assert.equal(s.state.evaluations.length,0);
    assert.equal(s.state.writes.length,0);
    assert.equal(s.state.context.market.comparables[0].evidence.price_verified,false);
  });
}
test("a revoked rule is not resurrected from the previous result",async()=>{
  const s=scenario({registeredRules:rules.slice(0,2)});
  await s.run();
  assert.equal(s.state.evaluations[0].learned,null);
  assert.equal(s.state.evaluations[0].input.learning_rules.length,2);
});
test("local price check does not enqueue new EV research",()=>{
  assert.match(app,/op\.kind!=="price-check"&&op\.resultReady[^\n]*researchElectricSpecs\(\)/);
});
