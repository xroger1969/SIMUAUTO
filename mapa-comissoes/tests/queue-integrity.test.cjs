const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const vm=require("node:vm");
const {collectMarketJob}=require("../lib/market-worker");
const file=path.resolve(__dirname,"../api/comparador-market.js");
const id="00000000-0000-4000-8000-000000000001";
const plate="AA-00-AA";
const car={make:"Fiat",model:"500",year:2018,trim:"Lounge",power_cv:69,fuel:"petrol",mileage_km:37000};
const offer={...car,url:"https://dealer.example/car/1",seller_type:"professional",country:"PT",availability:"available",price_basis:"gross",price:10500};
const snapshot={version:1,kind:"analysis",deal:{target_margin:4100,risk_reserve:100},targetMargin:4100};
const iso=age=>new Date(Date.now()-age).toISOString();
const reply=(comparables,model="example-model")=>({
  status:"completed",model,usage:{input_tokens:70,output_tokens:30,total_tokens:100},
  output:[{type:"web_search_call",status:"completed",action:{sources:comparables.map(c=>({url:c.url}))}}],
  output_text:JSON.stringify({subject:car,comparables})
});

// Locally emulate the relevant PostgREST comparison predicates, never a live database.
function harness({deployed=true,context={}}={}){
  let job={id,status:"queued",response_id:"r1",updated_at:iso(2000),created_at:iso(2000),
    context:{stage:"market",initial_started_at:iso(2000),previous_subject:car,...context}};
  const calls={starts:[],workers:[],gets:0,checked:[]};
  const api={answer:async()=>reply([offer])};
  const rest=async(_token,query,options={})=>{
    if(query==="rpc/cap_claim_job"){
      job={id,context:structuredClone(options.body.p_context),response_id:null,status:"starting",updated_at:iso(200),created_at:iso(200)};
      return {job:structuredClone(job),claimed:true};
    }
    const url=new URL("https://db.example/"+query);
    if(url.pathname==="/cap_registration_cache")return [];
    assert.equal(url.pathname,"/cap_jobs");
    if(options.method==="PATCH"){
      for(const [key,filter] of url.searchParams){
        const value=key.startsWith("context->>")?job.context[key.slice(10)]:job[key];
        if(filter.startsWith("eq.")&&value!==filter.slice(3))return [];
        if(filter.startsWith("neq.")&&value===filter.slice(4))return [];
        if(filter.startsWith("in.(")&&!filter.slice(4,-1).split(",").includes(value))return [];
        if(filter==="is.null"&&value!==null)return [];
      }
      Object.assign(job,structuredClone(options.body));
    }else if(url.searchParams.get("status")==="eq.completed")return [];
    return [structuredClone(job)];
  };
  const ctx={URL,Date,Map,Set,AbortSignal,module:{exports:{}},console:{warn(){}},
    process:{env:{OPENAI_API_KEY:"fake",VERCEL:deployed?"1":undefined}},
    require(name){
      if(name==="../lib/access")return {...require("../lib/access"),rest,
        authenticate:async()=>({token:"local"}),takeQuota:async()=>{},endpoint:f=>f};
      if(name==="../lib/registration")return {...require("../lib/registration"),lookupRegistration:async()=>({...car,registration:plate,provider:"spottd"})};
      if(name==="../lib/market-worker")return {continueMarketJob:(_id,fn)=>calls.workers.push(fn)};
      if(name==="../lib/price-evidence")return {corroboratePrices:async rows=>{
        calls.checked.push(rows.map(c=>c.price));
        return rows.map(c=>({...c,evidence:{...c.evidence,price_verified:true,price_check:"match",price_observed_eur:c.price}}));
      }};
      return require(name.startsWith(".")?path.resolve(path.dirname(file),name):name);
    },
    fetch:async(_url,options)=>{
      if(options.method==="POST"){
        calls.starts.push(JSON.parse(options.body));
        return {ok:true,json:async()=>({id:"next"+calls.starts.length,status:"queued"})};
      }
      calls.gets++;
      const data=await api.answer();
      return {ok:true,json:async()=>data};
    }};
  vm.runInNewContext(fs.readFileSync(file,"utf8"),ctx);
  const call=async(req,worker)=>{
    let status=200;
    const res={status(n){status=n;return this;},json(data){return {status,data};}};
    return worker?ctx.module.exports._test.pollMarketJob("local",id,res,worker):ctx.module.exports(req,res);
  };
  return {api,calls,get job(){return job;},tools:ctx.module.exports._test,
    post:()=>call({method:"POST",body:{analysis_id:id,request_key:id,mode:"manual",description:plate,registration:plate,
      mileage_input_km:37000,deal_snapshot:snapshot}}),
    get:(worker,resume)=>call({method:"GET",query:{job_id:id,resume}},worker)};
}

test("a plate launch shows the car immediately and keeps deal settings out of prompts and cache keys",async()=>{
  const h=harness();
  const response=await h.post();
  assert.equal(response.status,202);
  assert.equal(response.data.progress.status,"queued");
  assert.equal(response.data.progress.vehicle.make,"Fiat");
  assert.equal(response.data.progress.vehicle.mileage_km,37000);
  assert.deepEqual(h.job.context.deal_snapshot,snapshot);
  assert.doesNotMatch(h.calls.starts[0].input,/4100|deal_snapshot|targetMargin/);
  assert.equal(h.tools.inputSignature({deal_snapshot:snapshot}),h.tools.inputSignature({}));
  assert.throws(()=>h.tools.boundedContext({deal_snapshot:{...snapshot,note:"á".repeat(6200)}}),e=>e.status===413);
  assert.equal((await h.get()).status,202);
  assert.equal(h.calls.gets,0);
  assert.equal((await h.calls.workers[0]()).status,200);
  assert.deepEqual(h.job.context.deal_snapshot,snapshot);
  assert.equal(h.job.result.comparables[0].evidence.price_verified,true);
  assert.equal(h.job.result.research_usage.total_tokens,100);
});

test("one collector wins the lease and a browser can resume an expired owner without another paid request",async()=>{
  const h=harness();
  h.api.answer=async()=>({status:"in_progress",output:[{type:"web_search_call",status:"completed"}]});
  await Promise.all([h.get("worker-A"),h.get("worker-B")]);
  assert.equal(h.calls.gets,1);
  const progress=(await h.get()).data.progress;
  assert.equal(progress.searches_completed,1);
  assert.equal(progress.status,"in_progress");
  assert.equal(h.calls.gets,1);
  const owner=h.job.context.collector_id;
  assert.equal((await h.get("another-worker")).data.background_active,true);
  h.job.updated_at=iso(36000);
  await Promise.all([h.get(null,"1"),h.get()]);
  assert.equal(h.calls.workers.length,1);
  assert.notEqual(h.job.context.collector_id,owner);
  h.api.answer=async()=>reply([offer]);
  await h.calls.workers[0]();
  assert.equal(h.calls.starts.length,0);
  assert.equal(h.job.status,"completed");
  assert.equal(h.calls.gets,2);
  assert.equal((await h.get()).status,200);
});

test("a displaced worker exits instead of polling for four minutes",async()=>{
  let polls=0;
  await collectMarketJob(async()=>{polls++;return {status:202,data:{background_active:true}};},{sleep:async()=>{}});
  assert.equal(polls,1);
});

test("a cancellation that loses the race to completion returns the latest status",async()=>{
  const h=harness();
  const cancellation=h.tools.cancelMarketJob("local",{job_id:id});
  // The initial read already captured 'queued'. Finish before the PATCH runs.
  Object.assign(h.job,{status:"completed",result:{comparables:[offer]}});
  const response=await cancellation;
  assert.equal(response.status,"completed");
  assert.equal(response.job_id,id);
  assert.equal(h.job.status,"completed");
  assert.equal(h.job.result.comparables.length,1);
  assert.equal(response.provider_cancelled,undefined);
});

test("a delayed poll cannot overwrite a final answer or the next response identifier",async()=>{
  for(const advance of [false,true]){
    const h=harness({deployed:false});
    const old=Promise.withResolvers(),started=Promise.withResolvers();
    h.api.answer=async()=>{started.resolve();return old.promise;};
    const slow=h.get();await started.promise;
    h.api.answer=async()=>reply(advance?[]:[offer]);
    const latest=await h.get();
    const saved=structuredClone(h.job);
    if(advance)assert.notEqual(saved.response_id,"r1");
    old.resolve({status:advance?"failed":"queued"});
    const late=await slow;
    assert.equal(late.status,latest.status);
    assert.deepEqual(h.job,saved);
  }
});

test("recovery omits full previous ads, reducing tool budget and summing provider usage once per round",async()=>{
  const h=harness({context:{text_sample:"private original",json_ld:["page markup"],deal_snapshot:snapshot}});
  const bad={...offer,model:"Panda",label:"private previous ad"};
  h.api.answer=async()=>reply([bad]);
  assert.equal((await h.get("worker")).status,202);
  assert.equal(h.calls.starts[0].max_tool_calls,5);
  assert.doesNotMatch(h.calls.starts[0].input,/private original|private previous ad|page markup|recovery_market|4100|research_usage|collector_id/);
  assert.equal((await h.get("worker")).status,202);
  assert.equal(h.calls.starts[1].max_tool_calls,3);
  assert.equal(h.calls.checked.length,1);
  h.api.answer=async()=>reply([{...offer,price:11200}]);
  const final=await h.get("worker");
  assert.equal(final.status,200);
  assert.equal(final.data.research_usage.total_tokens,300);
  assert.equal(final.data.research_usage.stages.length,3);
  assert.equal(final.data.research_usage.web_search_calls,3);
  assert.equal(final.data.usage.total_tokens,100);
  assert.equal(h.calls.checked.length,2);
  assert.equal(final.data.comparables[0].evidence.price_observed_eur,11200);
});

test("after the supplemental search budget is spent, collect the existing answer without another launch",async()=>{
  const h=harness({context:{initial_started_at:iso(91000)}});
  h.api.answer=async()=>reply([]);
  const answer=await h.get("worker");
  assert.equal(answer.status,200);
  assert.equal(answer.data.market_attempts.length,1);
  assert.equal(h.calls.starts.length,0);
});
