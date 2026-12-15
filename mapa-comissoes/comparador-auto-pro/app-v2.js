import { evaluatePurchase as evaluateBasePurchase, buildFeedbackRecord, feedbackRecordId } from "./valuation.js?v=20261215-decision-v1";
import { relevantMemories } from "./memory.js?v=20261023-voice-v1";
import { parseVehicleInput,manualMissing,formatVehiclePlate,parseOptionalMileage } from "./input.js?v=20261105-input-reliability-v1";
import { prepareVehicleImage,isVehicleImageFile } from "./image-input.js?v=20261105-image-reliability-v1";
import { createVoiceInput } from "./voice-input.js?v=20261023-voice-v2";
import { createScreenWakeLock } from "./screen-wake-lock.js?v=20261023-wake-v1";

const SUPABASE_URL = "https://ciyycnjxteqpphgbkneg.supabase.co";
const SUPABASE_KEY = "sb_publishable_NLLNaEvhKHfoJNenqpObdA_sNA8UTNa";
const db = globalThis.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth:{persistSession:true,autoRefreshToken:true,detectSessionInUrl:true}
});

const q=id=>document.getElementById(id);
const euro=new Intl.NumberFormat("pt-PT",{style:"currency",currency:"EUR",maximumFractionDigits:0});
const historyDate=new Intl.DateTimeFormat("pt-PT",{dateStyle:"short",timeStyle:"short"});
const fmt=v=>v!==null&&v!==undefined&&Number.isFinite(Number(v))?euro.format(Number(v)):"—";
const esc=v=>String(v??"").replace(/[&<>"']/g,m=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#039;"}[m]));
const toast=message=>{
  const el=q("toast");el.textContent=message;el.classList.add("show");
  clearTimeout(toast.t);toast.t=setTimeout(()=>el.classList.remove("show"),2200);
};

let session=null;
let member=null;
let currentAnalysisId=null;
let currentVehicle=null;
let currentResult=null;
let currentHistoryRevision=null;
let historyControlStates=[];
function publishAssessment(assessment){
  globalThis.AutoProAssessment=assessment||null;
  if(typeof globalThis.dispatchEvent==="function"&&typeof globalThis.Event==="function"){
    globalThis.dispatchEvent(new globalThis.Event("autopro:assessment-change"));
  }
}
publishAssessment(null);
let pendingResearch=null;
let pendingAnalysisSaves=[];
let pendingSavesAttempt=null;
let lastAnalysisContext=null;
let conversation=[];
let selectedImageData=null;
let selectedImages=[];
let preparingImages=false;
let imagePreparationController=null;
let imageGeneration=0;
const MAX_IMAGES=6;
let selectedImageName="";
let voiceInput=null;
let voiceTarget=null;
let voiceGeneration=0;
let pendingTeachingFeedback=null;
let lastTeachingMemory=null;
let lastTeachingReply="";
let spokenReply=null;
let conversationUsesVoice=false;
const screenWake=createScreenWakeLock({
  onStatus({status,enabled,supported}){
    const button=q("screenAwakeBtn");if(!button)return;
    const label=status==="active"?"Ecrã protegido":status==="pending"?"A ativar ecrã…":status==="disabled"?"Ecrã normal":status==="inactive"?"Ecrã em pausa":"Ecrã automático";
    button.textContent=label;button.classList.toggle("awake-active",status==="active");
    button.setAttribute("aria-pressed",String(enabled));
    button.title=status==="active"?"Proteção ativa enquanto a aplicação estiver visível.":status==="unsupported"?"Esta versão do iPhone/navegador não suporta manter o ecrã ativo.":status==="blocked"?"O iPhone recusou manter o ecrã ligado. Toca para tentar novamente.":enabled?"A tentar manter o ecrã ligado.":"Toca para manter o ecrã ligado.";
    button.setAttribute("aria-label",label+". "+button.title);
    if(!supported)button.dataset.unsupported="true";
  }
});
q("screenAwakeBtn")?.addEventListener("click",()=>{
  if(!session){toast("Entra para ativar o ecrã.");return;}
  if(screenWake.enabled&&screenWake.status!=="active"){
    void screenWake.ensure({force:true});
    toast(screenWake.supported?"A tentar manter o ecrã ligado…":"Este iPhone não suporta manter o ecrã ligado neste navegador.");
    return;
  }
  screenWake.setEnabled(!screenWake.enabled);
});
document.addEventListener("pointerdown",()=>{
  if(session?.user?.id&&screenWake.enabled&&screenWake.status!=="active")void screenWake.ensure();
},{passive:true});

const DEFAULT_DEAL={
  costs:{auction_fee:0,transport:0,registration:0,reconditioning:0,warranty_reserve:0,stock_finance:0,other:0},
  risk_reserve:0,
  reconditioning:{paint_mode:"web",pricing_version:2,paint_min_eur:80,paint_max_eur:100},
  target_margin:null,
  minimum_margin:1200
};
let DEAL=JSON.parse(JSON.stringify(DEFAULT_DEAL));
let activeOperation=null;
let operationSequence=0;
let currentMarketData=null;
let electricSpecsRequest=null;
let electricSpecsStatus="";
const electricSpecsAttempts=new Set();
let learningRulesCache=[];
let learningOwner=null;
function evaluatePurchase(input,custom){
  const saved=activeOperation?.dealSnapshot;
  const perCar=saved?"":q("vehicleMargin")?.value?.trim()||"";
  const deal=saved?.deal||DEAL;
  return evaluateBasePurchase({...input,analysis_id:currentAnalysisId,
    learning_rules:learningOwner===session?.user?.id?learningRulesCache:[],
    risk_reserve:deal.risk_reserve,
    ...(saved?{costs:deal.costs,minimum_margin:deal.minimum_margin,
      reconditioning_settings:{...deal.reconditioning,overrides:saved.conditionOverrides}}:{}),
    target_margin:saved?saved.targetMargin:perCar!==""?Number(perCar):input.target_margin},custom);
}
let lastLearningRecord=null;
// A saved revision must explain its own calculation, even after new feedback.
function learningBreakdown(result){
  const {market={},purchase={}}=result;
  const data=market.learning;
  const mode={manual:"escolhida",automatic:"automática",learned:"aprendida"}[purchase.marginMode];
  const margin="Margem"+(mode?" "+mode:"")+" de "+fmt(purchase.targetMargin)+" antes de impostos.";
  if(!data)return {caption:"",lines:[margin,"Esta revisão não inclui o detalhe da aprendizagem."]};
  const count=(n,one,many)=>n+" "+(n===1?one:many);
  const remaining=n=>n<3?" · "+(n===2?"falta 1":"faltam "+(3-n))+" para calibrar":"";
  const {retailSamples=0,confirmedSales=0,marginSamples=0,tradeSamples=0,bidSamples=0}=data;
  const estimates=Math.max(0,retailSamples-confirmedSales);
  const hasSale=Number.isFinite(market.saleBaseline)&&Number.isFinite(market.saleLikely);
  const delta=hasSale?market.saleLikely-market.saleBaseline:0;
  const change=delta?(delta>0?"+":"−")+fmt(Math.abs(delta)):"";
  const saleEffect=!hasSale?"Sem revenda de mercado para ajustar.":delta
    ?"Revenda de "+fmt(market.saleBaseline)+" para "+fmt(market.saleLikely)+" ("+change+")."
    :"Revenda sem ajuste.";
  const lines=[
    margin,
    count(confirmedSales,"venda concluída","vendas concluídas")+" e "+count(estimates,"estimativa","estimativas")+". "+saleEffect,
    count(marginSamples,"margem compatível","margens compatíveis")+remaining(marginSamples)+".",
    count(tradeSamples,"compra ou adjudicação válida","compras ou adjudicações válidas")+remaining(tradeSamples)+"."
  ];
  if(purchase.marginMode==="learned"&&Number.isFinite(purchase.automaticTarget))
    lines.push("A margem automática seria "+fmt(purchase.automaticTarget)+".");
  if(Number.isFinite(purchase.tradeCeiling))
    lines.push("Limite pelas compras anteriores de "+fmt(purchase.tradeCeiling)+".");
  if(bidSamples)lines.push(count(bidSamples,"licitação","licitações")+" apenas para consulta.");
  const caption=delta?"Revenda "+change:purchase.marginMode==="learned"?"Margem aprendida":
    Number.isFinite(purchase.tradeCeiling)?"Limite por compras anteriores":"Sem ajuste aprendido";
  return {caption,lines};
}
function feedbackHint(kind){
  if(kind==="auction_bid")return "A licitação fica apenas para consulta. Regista a adjudicação ou a compra quando estiver confirmada.";
  if(kind==="purchase"||kind==="auction_hammer")return "Confirma o preço bruto sem comissões para contar para o limite de compra.";
  if(kind==="margin")return "A margem escolhida tem prioridade sobre a aprendida.";
  return kind==="retail_sale"?"Indica o valor da venda concluída.":"Uma estimativa pesa menos do que uma venda concluída.";
}
function syncLearningForm(){
  const kind=q("learningKind")?.value;
  const row=session?.user?.id&&learningOwner===session.user.id&&learningRulesCache.find(r=>r.analysis_id===currentAnalysisId&&r.effect?.mode==="supervised"&&r.effect.kind===kind);
  if(q("learningValue"))q("learningValue").value=row?String(row.effect.value):"";
  if(q("learningFeesConfirmed"))q("learningFeesConfirmed").checked=row?.effect?.fees_confirmed===true;
  if(q("learningFeesLabel"))q("learningFeesLabel").style.display=kind==="purchase"||kind==="auction_hammer"?"":"none";
  if(q("learningSaveStatus"))q("learningSaveStatus").textContent=feedbackHint(kind);
  lastLearningRecord=row?{id:row.id,owner:session.user.id,analysisId:currentAnalysisId}:null;
  if(q("learningUndoBtn"))q("learningUndoBtn").hidden=!row;
}
function renderLearning(result){
  const {caption,lines}=learningBreakdown(result);
  if(q("learningCaption"))q("learningCaption").textContent=caption?" · "+caption:"";
  if(q("learningSummary"))q("learningSummary").textContent=lines.join("\n");
  syncLearningForm();
}
function feedbackReceipt(row){
  const {effect,scope}=row;
  const saved="Registo guardado. ";
  if(effect.kind==="auction_bid")return saved+feedbackHint(effect.kind);
  if(scope.mileage_estimated||!Number.isFinite(scope.mileage_km))return saved+"Faltam quilómetros reais para usar este registo.";
  if(!scope.year||!scope.fuel||scope.fuel==="unknown")return saved+"Falta confirmar o ano ou o combustível para usar este registo.";
  if(scope.fuel==="electric"&&!(scope.battery_kwh>0))return saved+"Falta a capacidade da bateria para comparar elétricos.";
  if(effect.kind!=="margin"&&!(effect.baseline_sale>0))return saved+"Sem revenda de referência, fica apenas para consulta.";
  const ratio=effect.value/effect.baseline_sale;
  if(effect.kind==="purchase"||effect.kind==="auction_hammer"){
    if(effect.price_basis!=="gross")return saved+"O limite aprendido só usa avaliações com preço bruto.";
    if(!effect.fees_confirmed)return saved+feedbackHint(effect.kind);
    if(ratio<.30||ratio>1)return saved+"O preço está fora do intervalo usado para limitar a compra.";
  }
  if((effect.kind==="retail_sale"||effect.kind==="retail_estimate")&&(ratio<.65||ratio>1.35))
    return saved+"A diferença face à estimativa original supera 35%. Fica apenas para consulta.";
  return saved+"Pode contar em avaliações futuras de viaturas semelhantes. Esta avaliação mantém os valores originais.";
}
async function saveSupervisedFeedback(kind,value,feesConfirmed=false){
  const owner=session?.user?.id,analysisId=currentAnalysisId;
  if(!owner||!analysisId||!currentResult)throw Error("Conclui uma avaliação primeiro.");
  const operation=activeOperation;
  const row=buildFeedbackRecord({userId:owner,analysisId,vehicle:currentVehicle,result:currentResult,kind,value,feesConfirmed,
    sourceUrl:currentMarketData?.marketPayload?.url||null});
  row.id=await feedbackRecordId(owner,analysisId,kind);
  const {error}=await storageRequest(db.from("cap_memory_rules").upsert(row,{onConflict:"id"}),{signal:operation?.controller?.signal});
  if(error)throw Error("Não foi possível guardar a aprendizagem. Podes tentar novamente.");
  if(session?.user?.id!==owner||currentAnalysisId!==analysisId)throw Error("A avaliação mudou. Abre a avaliação correspondente para consultar este registo.");
  lastLearningRecord={id:row.id,owner,analysisId};
  await loadMemories();
  await refreshMemoryCount();
  if(session?.user?.id===owner&&currentAnalysisId===analysisId)syncLearningForm();
  return row;
}
async function captureEvaluationFeedback(){
  if(q("vehicleMargin")?.value.trim())await saveSupervisedFeedback("margin",Number(q("vehicleMargin").value));
  if(currentResult?.purchase?.acquisition?.isAuction&&Number(currentVehicle?.price)>0)await saveSupervisedFeedback("auction_bid",Number(currentVehicle.price));
}
q("learningKind")?.addEventListener("change",syncLearningForm);
q("learningForm")?.addEventListener("submit",async event=>{
  event.preventDefault();
  if(activeOperation){toast("Aguarda a análise que está em curso.");return;}
  const button=q("learningSaveBtn"),status=q("learningSaveStatus");
  const operation=beginOperation("learning",currentAnalysisId);
  button.disabled=true;
  try{
    const kind=q("learningKind").value;
    const row=await saveSupervisedFeedback(kind,Number(q("learningValue").value),q("learningFeesConfirmed").checked);
    if(currentAnalysisId===operation.analysisId&&session?.user?.id===operation.owner&&q("learningKind").value===kind)
      status.textContent=feedbackReceipt(row);
  }catch(error){status.textContent=error.message;}
  finally{finishOperation(operation);button.disabled=false;}
});
q("learningUndoBtn")?.addEventListener("click",async()=>{
  if(activeOperation||!lastLearningRecord||lastLearningRecord.owner!==session?.user?.id||lastLearningRecord.analysisId!==currentAnalysisId)return;
  const operation=beginOperation("learning-undo",currentAnalysisId);
  try{
    const {error}=await db.from("cap_memory_rules").update({active:false,updated_at:new Date().toISOString()}).eq("id",lastLearningRecord.id).eq("user_id",session.user.id);
    if(error)throw Error("Não foi possível desativar o registo.");
    lastLearningRecord=null;await loadMemories();await refreshMemoryCount();syncLearningForm();
    q("learningSaveStatus").textContent="Registo desativado. Já não será usado nas avaliações seguintes.";
  }catch(error){q("learningSaveStatus").textContent=error.message;}
  finally{finishOperation(operation);}
});
let lastRefineFocus=null;
let auctionLocationOverride=null;
let awaitingVehicleDetails=false;
let pendingVehicleIdentity=null;
let historyOffset=0;
const HISTORY_PAGE_SIZE=40;

function setAuthMessage(message){q("authMessage").textContent=message||""}
function showAuth(){
  cancelElectricSpecsResearch({clearAttempts:true});
  currentResult=null;publishAssessment(null);
  setAnalysisButtonState("idle");
  q("result").classList.add("hidden");
  cancelVoiceInput();stopTeachingSpeech();screenWake.setEnabled(false);
  q("refineDialog")?.classList.add("hidden");
  q("authGate").classList.remove("hidden");q("app").classList.add("hidden");
}
function showApp(){
  q("authGate").classList.add("hidden");q("app").classList.remove("hidden");
  screenWake.setEnabled(true);
  initializeAppData().catch(error=>console.warn("Inicialização CAP:",error));
}
async function validateMember(){
  const {data,error}=await db.schema("mapa_comercial").rpc("get_current_member");
  if(error) throw error;
  member=data||null;
  return !!member?.active && member?.role==="admin";
}
async function boot(){
  resetAnalysisView({announce:false,focus:false,scroll:false});
  const {data}=await db.auth.getSession();
  session=data.session||null;
  if(!session){showAuth();return}
  try{
    if(!await validateMember()){
      setAuthMessage("Nesta V1 o Avaliador Auto Pro está reservado a administradores.");
      await db.auth.signOut();session=null;showAuth();return;
    }
    showApp();
  }catch(err){
    setAuthMessage("Não foi possível validar o acesso.");
    showAuth();
  }
}
q("authForm").addEventListener("submit",async ev=>{
  ev.preventDefault();setAuthMessage("A entrar…");
  const email=q("authEmail").value.trim(),password=q("authPassword").value;
  const {data,error}=await db.auth.signInWithPassword({email,password});
  if(error){setAuthMessage(error.message);return}
  session=data.session;
  if(!await validateMember()){
    setAuthMessage("Conta autenticada, mas sem acesso de administrador.");await db.auth.signOut();session=null;return;
  }
  setAuthMessage("");showApp();
});
q("logoutBtn").addEventListener("click",async()=>{
  if(activeOperation){toast("A análise está em curso. Conclui-a antes de sair.");return}
  await db.auth.signOut();session=null;showAuth();
});

function calculationKindLabel(kind){
  return ({
    analysis:"Avaliação",
    resume:"Análise retomada",
    price_check:"Verificação de preço",
    refinement:"Refinamento",
    electric_specs:"Bateria e autonomia",
    market_refresh:"Mercado atualizado",
    reevaluation:"Reavaliação",
    auction_location:"Localização confirmada",
    registration_origin:"Origem confirmada",
    assumptions:"Premissas recalculadas",
    condition_costs:"Custos de preparação corrigidos"
  })[kind]||"Cálculo";
}
function hasMarketReference(result){
  return Number(result?.market?.comparablesUsed)>0&&result.market.marketValue!=null&&Number.isFinite(Number(result.market.marketValue));
}
function assessmentButtonState(result){
  if(!hasMarketReference(result))return "partial";
  return result.purchase?.eligible===false||result.commercial?.criticalPending||result.commercial?.missingBatteryHealth?"indicative":"complete";
}
function assessmentConfidenceLabel(result){
  if(result?.purchase?.priceScenario)return "Nível 4 · cenário sem mercado verificado";
  if(!(Number(result?.market?.comparablesUsed)>0))return "Sem referência de mercado · evidência 0%";
  const tier=Number(result.market.searchTier);
  return (tier>0?"Nível "+tier+" · ":"")+"índice de evidência "+(result.market.confidencePct??0)+"%"+(result.purchase?.provisionalEligible&&!result.purchase?.eligible?" · provisória":"");
}
function marketSnapshotNote(result,cache){
  if(!(Number(result?.market?.comparablesUsed)>0)||!cache?.snapshot_at)return "";
  const when=new Date(cache.snapshot_at);
  if(!Number.isFinite(when.getTime()))return "";
  return " Anúncios consultados em "+historyDate.format(when)+(cache.hit?" · amostra reutilizada.":".");
}
function historyItem(row){
  const when=row.created_at?historyDate.format(new Date(row.created_at)):"—";
  const title=esc(row.vehicle_title||"Viatura");
  const confidence=Number.isFinite(Number(row.confidence_pct))?Math.round(Number(row.confidence_pct))+"%":"—";
  const comps=Number.isFinite(Number(row.comparables_used))?String(row.comparables_used):"—";
  return '<article class="history-item">'+
    '<div class="history-item-head"><div><strong>'+title+'</strong><small>'+esc(when)+' · '+esc(calculationKindLabel(row.calculation_kind))+'</small></div>'+
    '<span class="history-confidence">'+esc(confidence)+'</span></div>'+
    '<div class="history-values">'+
      '<div><span>Compra</span><strong>'+esc(fmt(row.purchase_ceiling))+'</strong></div>'+
      '<div><span>Revenda</span><strong>'+esc(fmt(row.sale_likely))+'</strong></div>'+
      '<div><span>Venda rápida</span><strong>'+esc(fmt(row.sale_fast))+'</strong></div>'+
    '</div>'+
    '<small class="history-meta">'+esc(comps)+' comparável(is) · motor '+esc(row.engine_version||"—")+'</small>'+
    '<button type="button" class="btn ghost small history-open-btn" data-history-revision="'+esc(row.id)+'" aria-label="Abrir avaliação de '+title+'">Abrir avaliação</button>'+
  '</article>';
}
async function loadHistory(reset=false){
  if(!session)return;
  const list=q("historyList"),status=q("historyStatus"),more=q("historyLoadMoreBtn");
  if(reset){
    historyOffset=0;list.innerHTML="";
    // Load pending work independently so a slow query cannot block saved revisions.
    const owner=session.user.id;
    loadRecoverableJobs(loadPendingReevaluations(owner)).catch(()=>{
      if(session?.user?.id===owner)q("historyPendingList").textContent="Pesquisas pendentes indisponíveis.";
    });
  }
  status.textContent=historyOffset?"A carregar mais cálculos…":"A carregar histórico…";
  more.disabled=true;
  const from=historyOffset,to=historyOffset+HISTORY_PAGE_SIZE-1;
  const {data,error}=await db.from("cap_revisions")
    .select("id,analysis_id,created_at,calculation_kind,engine_version,vehicle_title,purchase_ceiling,sale_likely,sale_fast,confidence_pct,comparables_used")
    .eq("user_id",session.user.id)
    .order("created_at",{ascending:false})
    .range(from,to);
  if(error){
    status.textContent="Não foi possível carregar o histórico.";
    more.classList.add("hidden");
    return;
  }
  const rows=data||[];
  if(!rows.length&&historyOffset===0)list.innerHTML='<div class="history-empty">Ainda não existem cálculos guardados.</div>';
  else list.insertAdjacentHTML("beforeend",rows.map(historyItem).join(""));
  historyOffset+=rows.length;
  status.textContent=historyOffset+" cálculo(s) guardado(s)";
  more.classList.toggle("hidden",rows.length<HISTORY_PAGE_SIZE);
  more.disabled=false;
}
async function loadPendingReevaluations(owner){
  // A new search can be outstanding even though the previous revision is complete.
  const {data,error}=await db.from("cap_jobs")
    .select("id,analysis_id,status,created_at,make:context->previous_subject->>make,model:context->previous_subject->>model,trim:context->previous_subject->>trim,cap_analyses!inner(status)")
    .eq("user_id",owner).eq("cap_analyses.status","done")
    .in("context->deal_snapshot->>kind",["reevaluate","market-refresh","refine"])
    .in("status",["starting","queued","in_progress","completed"])
    .order("created_at",{ascending:false}).limit(40);
  if(error||!data?.length||session?.user?.id!==owner)return [];
  const completed=data.filter(job=>job.status==="completed").map(job=>job.id);
  if(!completed.length)return data;
  const revisions=await db.from("cap_revisions").select("job_id:snapshot->research->>job_id")
    .eq("user_id",owner).in("snapshot->research->>job_id",completed);
  if(revisions.error)return data.filter(job=>job.status!=="completed");
  const collected=new Set((revisions.data||[]).map(row=>row.job_id));
  return data.filter(job=>!collected.has(job.id));
}
async function loadRecoverableJobs(additional=[]){
  const list=q("historyPendingList");if(!list||!session)return;
  const owner=session.user.id;
  const [{data,error},pending]=await Promise.all([db.from("cap_jobs")
    .select("id,analysis_id,status,created_at,make:context->previous_subject->>make,model:context->previous_subject->>model,trim:context->previous_subject->>trim,cap_analyses!inner(status)")
    .eq("user_id",owner).in("status",["starting","queued","in_progress","completed"]).neq("cap_analyses.status","done")
    .order("created_at",{ascending:false}).limit(40),Promise.resolve(additional).catch(()=>[])]);
  if(session?.user?.id!==owner)return;
  list.innerHTML="";
  if(error&&!pending.length){list.textContent="Pesquisas pendentes indisponíveis.";return}
  const jobs=new Map([...(data||[]),...pending].map(job=>[job.id,job]));
  for(const job of [...jobs.values()].sort((a,b)=>Date.parse(b.created_at)-Date.parse(a.created_at))){
    const item=document.createElement("article");item.className="history-item";
    const label=document.createElement("strong");
    const v=job.context?.previous_subject||job;
    label.textContent=[v.make,v.model,v.trim].filter(Boolean).join(" ")||"Pesquisa pendente";
    const when=document.createElement("small");when.textContent=job.created_at?historyDate.format(new Date(job.created_at)):"";
    const button=document.createElement("button");button.type="button";button.className="btn ghost small";button.textContent=job.status==="completed"?"Abrir resultado disponível":"Retomar pesquisa";
    button.addEventListener("click",()=>{closeHistory();resumePendingAnalysis(job.id)});
    item.append(label,when,button);list.appendChild(item);
  }
}
// Reading a revision never runs the valuation engine or writes another revision.
function savedRevisionSnapshot(row){
  const object=value=>value!==null&&typeof value==="object"&&!Array.isArray(value);
  const original=row?.snapshot;
  if(!object(original)||!object(original.result)||!object(original.result.subject)||!object(original.result.market)||!object(original.result.purchase)){
    throw new Error("Este registo não contém a avaliação completa. Não foi feita uma nova pesquisa.");
  }
  const snapshot=JSON.parse(JSON.stringify(original));
  const result=snapshot.result;
  for(const key of ["comparables","excluded","warnings"]){
    if(!Array.isArray(result[key]))result[key]=[];
  }
  if(object(result.reconditioning)){
    if(!Array.isArray(result.reconditioning.items))result.reconditioning.items=[];
    if(!Array.isArray(result.reconditioning.notes))result.reconditioning.notes=[];
  }
  const research=object(snapshot.research)?snapshot.research:{};
  const source=object(snapshot.source)?snapshot.source:{};
  const sourceHost=String(source.url?.startsWith("plate:")&&result.subject.registration_provider||source.domain||"manual");
  const entry={sourceUrl:source.url||null,sourceDomain:sourceHost,mode:source.mode||"manual",registration:result.subject.registration||null};
  const market={...research,subject:result.subject,comparables:result.comparables,
    condition_report:research.condition_report||result.condition_report||null,
    risk_flags:Array.isArray(research.risk_flags)?research.risk_flags:[]};
  const rawDate=row.created_at||snapshot.saved_at;
  const date=new Date(rawDate);
  return {snapshot,result,sourceHost,
    savedAt:Number.isFinite(date.getTime())?date.toISOString():null,
    context:{savedSnapshot:snapshot,market,reader:snapshot.reader||{},entry,sourceHost,marketPayload:{url:entry.sourceUrl},allRules:snapshot.memory_rules||[]}};
}
function clearSavedRevisionView(){
  currentHistoryRevision=null;
  for(const [element,disabled] of historyControlStates)element.disabled=disabled;
  historyControlStates=[];
  q("historySnapshotNotice")?.classList.add("hidden");
  q("conditionPanel")?.classList.remove("hidden");
  syncDealForm();
}
function showSavedRevisionView(row,record){
  currentHistoryRevision={id:row.id,analysisId:row.analysis_id,savedAt:record.savedAt};
  cancelElectricSpecsResearch();
  const notice=q("historySnapshotNotice");
  if(notice){
    const when=record.savedAt?historyDate.format(new Date(record.savedAt)):"data indisponível";
    notice.textContent="Avaliação guardada · "+when+". Valores originais, sem nova pesquisa. Usa Reavaliar com os mesmos dados para atualizar e guardar uma nova avaliação.";
    notice.classList.remove("hidden");
  }
  // Expose the saved assumptions without changing the user's current preferences.
  const deal=record.snapshot.deal||{};
  const fields={targetMarginInput:deal.target_margin,minimumMarginInput:deal.minimum_margin,
    transportCostInput:deal.costs?.transport,reconditioningCostInput:deal.costs?.reconditioning,
    warrantyCostInput:deal.costs?.warranty_reserve,stockCostInput:deal.costs?.stock_finance,
    otherCostInput:deal.costs?.other,auctionCostInput:deal.costs?.auction_fee,registrationCostInput:deal.costs?.registration,
    riskReserveInput:deal.risk_reserve??record.result.purchase.riskReserve??0,
    paintPriceModeInput:deal.reconditioning?.paint_mode,paintMinInput:deal.reconditioning?.paint_min_eur,paintMaxInput:deal.reconditioning?.paint_max_eur};
  for(const [id,value] of Object.entries(fields)){if(q(id))q(id).value=value??"";}
  const controls=new Set();
  for(const id of ["conditionCostForm","assumptionsForm","chatForm"]){
    for(const element of q(id)?.querySelectorAll("input,select,textarea,button")||[])controls.add(element);
  }
  for(const id of ["refreshMarketBtn","auctionLocationPtBtn","auctionLocationForeignBtn"]){if(q(id))controls.add(q(id));}
  historyControlStates=[...controls].map(element=>[element,element.disabled]);
  for(const element of controls)element.disabled=true;
  const result=record.result;
  if(result.purchase.purchaseWithRepairs===undefined){
    q("purchaseCeilingLabel").textContent="Teto de compra guardado";
    q("maxPurchase").textContent=fmt(result.purchase.effectiveCeiling);
    q("purchaseWithoutRepairs").textContent="—";
    q("purchaseComparisonNote").textContent="Este registo não separava os valores com e sem reparações.";
  }
  if(!result.commercial)q("commercialPanel")?.classList.add("hidden");
  if(!result.reconditioning)q("conditionPanel")?.classList.add("hidden");
}
async function openSavedRevision(revisionId){
  if(!session||activeOperation||!revisionId)return;
  const owner=session.user.id;
  const operation=beginOperation("history");
  q("historyStatus").textContent="A abrir a avaliação guardada…";
  try{
    const {data:row,error}=await storageRequest(db.from("cap_revisions")
      .select("id,analysis_id,user_id,created_at,snapshot")
      .eq("user_id",owner).eq("id",revisionId).maybeSingle(),{signal:operation.controller?.signal});
    assertOperation(operation);
    if(session?.user?.id!==owner)return;
    if(error||!row||row.user_id!==owner)throw new Error("Não foi possível abrir esta avaliação guardada. Tenta novamente.");
    const record=savedRevisionSnapshot(row);
    finishOperation(operation);
    resetAnalysisView({announce:false,focus:false,scroll:false});
    currentAnalysisId=row.analysis_id;
    currentMarketData=record.context;
    lastAnalysisContext=null;
    restoreAssessmentInput(record.result,record.context.entry);
    renderResult(record.result,record.sourceHost,record.context.market.risk_flags);
    showSavedRevisionView(row,record);
    closeHistory();
    q("result").scrollIntoView({behavior:"smooth",block:"start"});
  }catch(error){
    if(session?.user?.id!==owner)return;
    q("historyStatus").textContent=error.message||"Não foi possível abrir a avaliação.";
    toast(q("historyStatus").textContent);
  }finally{finishOperation(operation);}
}
q("historyList")?.addEventListener("click",event=>{
  const button=event.target.closest?.("[data-history-revision]");
  if(button&&q("historyList").contains(button))openSavedRevision(button.dataset.historyRevision);
});

function openHistory(){
  if(activeOperation){toast("Aguarda a análise que está em curso.");return}
  cancelVoiceInput();stopTeachingSpeech();
  q("historyDialog").classList.remove("hidden");
  loadHistory(true).catch(()=>{q("historyStatus").textContent="Não foi possível carregar o histórico.";});
}
function closeHistory(){q("historyDialog").classList.add("hidden")}
q("historyBtn")?.addEventListener("click",openHistory);
q("historyDialogClose")?.addEventListener("click",closeHistory);
q("historyDialog")?.addEventListener("click",event=>{if(event.target===q("historyDialog"))closeHistory()});
q("historyLoadMoreBtn")?.addEventListener("click",()=>loadHistory(false));
document.addEventListener("keydown",event=>{if(event.key==="Escape"&&!q("historyDialog")?.classList.contains("hidden"))closeHistory()});

function progress(title,text){
  q("progressPanel").classList.remove("hidden");
  q("progressTitle").textContent=title;q("progressText").textContent=text;
}
function stopProgress(){
  q("progressPanel").classList.add("hidden");
  if(q("backgroundBtn"))q("backgroundBtn").hidden=true;
  if(q("workHint"))q("workHint").hidden=true;
  if(q("workTime"))q("workTime").textContent="";
}
function syncLiveStatus(op){
  if(op!==activeOperation||op.resultReady||!op.cancelable)return;
  const seconds=Math.max(0,Math.floor((Date.now()-op.startedAt)/1000));
  const timer=q("workTime"),hint=q("workHint"),background=q("backgroundBtn");
  if(timer)timer.textContent=Math.floor(seconds/60)+":"+String(seconds%60).padStart(2,"0");
  if(hint){
    hint.hidden=seconds<30;
    hint.textContent=op.jobId?"A pesquisa ainda está em curso. Podes sair e retomar no histórico.":"A aguardar a confirmação do pedido. Não é preciso repetir.";
  }
  if(background){
    background.hidden=!(op.jobId&&op.collecting&&["analysis","resume","reevaluate"].includes(op.kind));
    if(!background.hidden&&!op.progressFocused){
      op.progressFocused=true;
      q("progressPanel")?.scrollIntoView?.({block:"center"});
    }
  }
}
function sourceName(host){
  if(/auto1\.com$/i.test(host))return "AUTO1";
  if(/standvirtual\.com$/i.test(host))return "Standvirtual";
  if(/olx\./i.test(host))return "OLX";
  if(/piscapisca\.pt$/i.test(host))return "PiscaPisca";
  if(host==="photo")return "Fotografia IA";
  if(host==="manual")return "Descrição manual";
  if(host==="mycarplate")return "MyCarPlate";
  if(host==="spottd")return "Spottd";
  if(host==="Matrícula")return "Matrícula";
  return host.replace(/^www\./,"");
}
function hostFromUrl(raw){
  try{return new URL(raw).hostname.replace(/^www\./i,"").toLowerCase()}catch{return ""}
}
function sourceContextFor(sourceUrl,market){
  const host=hostFromUrl(sourceUrl);
  if(host==="standvirtual.com"||host.endsWith(".standvirtual.com")){
    return {is_auction:false,vehicle_location:"PT",evidence:"Standvirtual: viatura em Portugal e já matriculada."};
  }

  const knownAuctionHosts=["auto1.com","openlane.eu","openlane.com","ecarstrade.com","autorola.pt","autorola.com","bca.com","bca-europe.com","manheim.co.uk"];
  const knownAuction=knownAuctionHosts.some(domain=>host===domain||host.endsWith("."+domain));
  const detected=market?.auction_context&&typeof market.auction_context==="object"?market.auction_context:{};
  const evidence=String(detected.evidence||"");
  const detectedAuction=detected.is_auction===true&&/(leil[aã]o|auction|remarketing|wholesale|grossista)/i.test(evidence);

  if(!host){
    return {is_auction:false,vehicle_location:"unknown",evidence:"Sem link de leilão confirmado."};
  }

  const isAuction=knownAuction?true:detectedAuction?true:detected.is_auction===false?false:null;
  const originCountry=String(detected.origin_country||"").trim().toUpperCase();
  const countryLocation=originCountry==="PT"?"PT":/^[A-Z]{2}$/.test(originCountry)?"foreign":"unknown";
  const detectedLocation=["PT","foreign"].includes(detected.vehicle_location)?detected.vehicle_location:countryLocation;
  const vehicleLocation=auctionLocationOverride||detectedLocation;
  return {
    is_auction:isAuction,
    vehicle_location:vehicleLocation,
    origin_country:auctionLocationOverride==="PT"?"PT":auctionLocationOverride==="foreign"?(originCountry||null):(originCountry||null),
    evidence:auctionLocationOverride
      ?(auctionLocationOverride==="PT"?"Localização confirmada pelo utilizador: viatura já em Portugal.":"Localização confirmada pelo utilizador: viatura fora de Portugal/importada.")
      :evidence
  };
}
function ruleType(text){
  const t=text.toLowerCase();
  if(/problema|avaria|bateria|motor|caixa|risco|defeito|falha/.test(t))return "technical_risk";
  if(/procura|vende|vender|roda|rápido|rapido|liquidez|muita saída|muita saida/.test(t))return "liquidity";
  if(/margem|ganhar|custo|comissão|comissao|preço mínimo|preco minimo/.test(t))return "margin_cost";
  return "commercial_preference";
}
function ruleEffect(text,type){
  const t=text.toLowerCase();
  const negative=/não quero|nao quero|evitar|problema|avaria|fraco|lento|difícil|dificil|má saída|ma saida|pouca procura/.test(t);
  const positive=/muito procurado|vende muito|muita procura|boa saída|boa saida|rápido|rapido|forte procura|quero dar ênfase|quero dar enfase/.test(t);
  if(type==="technical_risk"){
    return {mode:"advisory",reserve_eur:negative?250:150,polarity:"negative"};
  }
  if(type==="liquidity"){
    return {mode:"advisory",liquidity_bias:positive?1:negative?-1:0,polarity:positive?"positive":negative?"negative":"neutral"};
  }
  if(type==="margin_cost"){
    return {mode:"advisory",polarity:negative?"negative":"neutral"};
  }
  return {mode:"advisory",polarity:positive?"positive":negative?"negative":"neutral"};
}

function ruleReply(type){
  return {
    technical_risk:"Registei isto como aprendizagem técnica. Começa como regra prudente e ganha peso quando compras/vendas reais a confirmarem.",
    liquidity:"Registei a tua leitura de procura/liquidez. Não vai distorcer o preço sozinho: ganha peso com stock, tempo de venda e resultados reais.",
    margin_cost:"Registei esta regra de margem/custo. Fica auditável e separada do valor de mercado.",
    commercial_preference:"Registei esta preferência comercial. Fica ligada ao contexto da viatura e pode ser reforçada ou contrariada pelos resultados reais."
  }[type];
}
function addMsg(role,text){
  conversation.push({role,content:text});conversation=conversation.slice(-12);
  const div=document.createElement("div");div.className="msg "+role;div.textContent=text;q("chat").appendChild(div);q("chat").scrollTop=q("chat").scrollHeight;
}
async function storeMessage(role,content,rules=[],scope=null){
  const owner=scope?.owner||session?.user?.id,analysisId=scope?.analysisId||currentAnalysisId;
  if(!owner||session?.user?.id!==owner)return;
  try{
    const {error}=await storageRequest(db.from("cap_messages").insert({analysis_id:analysisId,user_id:owner,role,content,extracted_rules:rules}),{signal:scope?.controller?.signal});
    if(error)throw error;
  }catch{toast("Não foi possível guardar esta mensagem no histórico.")}
}
async function refreshMemoryCount(){
  if(!session)return;
  const owner=session.user.id;
  const {count,error}=await storageRequest(db.from("cap_memory_rules").select("id",{count:"exact",head:true}).eq("active",true).eq("user_id",owner),{signal:activeOperation?.controller?.signal});
  if(error)throw new Error("Não foi possível atualizar o total de orientações guardadas.");
  if(session?.user?.id===owner)q("memoryCount").textContent=(count||0)+" "+((count||0)===1?"regra":"regras");
}

async function requestTeachingReply(text,operation){
  const memories=relevantMemories(await loadMemories(),currentVehicle||{});
  assertOperation(operation);
  const {response,data}=await fetchJson("/api/comparador-ai",{
    method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+session.access_token},
    body:JSON.stringify({message:text,analysis_id:operation.analysisId,context:{
      vehicle:currentVehicle,valuation:currentResult?{
        market:currentResult.market,purchase:currentResult.purchase,tax:currentResult.tax,warnings:currentResult.warnings
      }:null,dealer_memories:memories,conversation:conversation.slice(0,-1).slice(-8)
    }})
  },55000);
  assertOperation(operation);
  if(!response.ok||!String(data.reply||"").trim())throw Error(data.message||"Não consegui obter a resposta da IA. A tua mensagem continua no campo para tentares novamente.");
  return data;
}
async function saveTeachingMemory(data,text,operation){
  const memory=data.memory_rule;
  if(!data.should_save_memory||!memory||memory.rule_type==="none")return null;
  assertOperation(operation);
  const owner=operation.owner,analysisId=operation.analysisId;
  if(!owner||!analysisId||!memory.scope?.make||!memory.scope?.model)throw Error("Confirma a marca e o modelo antes de guardar a orientação.");
  const observation=String(memory.source_quote||text).normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase().replace(/\s+/g," ").trim();
  const identity=[memory.rule_type,memory.scope.make,memory.scope.model,memory.scope.trim,memory.scope.fuel,observation].join(":");
  const row={id:await feedbackRecordId(owner,analysisId,"conversation:"+identity),user_id:owner,analysis_id:analysisId,
    rule_type:memory.rule_type,statement:memory.statement||text,scope:memory.scope,
    effect:{...memory.effect,mode:"advisory",source:"user_observation"},evidence_level:"observation",
    confidence:Math.min(.6,Math.max(0,Number(memory.confidence)||.5)),active:true,
    updated_at:new Date().toISOString(),valid_until:new Date(Date.now()+120*86400000).toISOString()};
  assertOperation(operation);
  const {data:saved,error}=await db.from("cap_memory_rules").upsert(row,{onConflict:"id"}).select("id").single();
  assertOperation(operation);
  if(error||saved?.id!==row.id)throw Error("Não consegui confirmar a gravação da orientação. A tua mensagem continua disponível para tentares novamente.");
  lastTeachingMemory={id:row.id,owner,analysisId};
  q("teachingUndoBtn").hidden=false;
  // A failed refresh must not turn a confirmed write into a false failure.
  await loadMemories().catch(()=>{});await refreshMemoryCount().catch(()=>{});
  return row;
}

const originLabel=v=>v==="national"?"Nacional":v==="imported"?"Importado":"Origem por confirmar";
const sellerLabel=v=>v==="professional"?"Profissional":v==="private"?"Particular":"Vendedor por confirmar";
function vehicleMeta(v){
  const bits=[];
  if(v.year_source==="spottd.year_built"&&v.year){
    bits.push(v.year+" (fabrico Spottd)");
    if(v.registration_date_pt)bits.push("matrícula PT "+formatRegistrationDate(v.registration_date_pt));
  }else if(v.first_registration)bits.push(v.first_registration.slice(0,7).split("-").reverse().join("/"));
  else if(v.year)bits.push(v.year);
  if(v.mileage_km!=null)bits.push(Number(v.mileage_km).toLocaleString("pt-PT")+" km"+(v.mileage_estimated?" de referência · média dos comparáveis":""));
  if(v.power_cv)bits.push(v.power_cv+" cv");
  if(v.battery_kwh)bits.push(v.battery_kwh+" kWh");
  bits.push(originLabel(v.origin));
  return bits.join(" · ")||"Dados ainda incompletos";
}
function displayValue(value,fallback="Por confirmar"){
  if(value===null||value===undefined||value==="")return fallback;
  return String(value);
}
function formatRegistrationDate(value){
  if(!value)return "Por confirmar";
  const text=String(value);
  const match=text.match(/^(\d{4})-(\d{2})(?:-(\d{2}))?/);
  if(!match)return text;
  return match[3]?match[3]+"/"+match[2]+"/"+match[1]:match[2]+"/"+match[1];
}
function renderTagList(id,items){
  const box=q(id);if(!box)return;
  const unique=[...new Set((items||[]).map(item=>String(item||"").trim()).filter(Boolean))];
  box.innerHTML="";
  if(!unique.length){box.innerHTML='<span class="readout-empty">Não identificado no anúncio.</span>';return}
  unique.forEach(item=>{
    const tag=document.createElement("span");tag.className="readout-tag";tag.textContent=item;box.appendChild(tag);
  });
}
function renderVehicleReadout(vehicle,context=currentMarketData){
  const v=vehicle||{};
  const evRange=globalThis.ElectricRange?.confirmedRange(v)||null;
  renderElectricRange(v);
  const reader=context?.reader||null;
  const market=context?.market||null;
  const page=reader?.page||{};
  const kind=String(reader?.source_kind||"");
  const status=q("adReadStatus");
  if(status){
    let label="Leitura do anúncio por confirmar",tone="warn";
    const length=Number(page.text_length)||String(page.text_sample||"").length||0;
    const chars=length?Number(length).toLocaleString("pt-PT")+" carateres":"";
    if(v.identity_source==="user_confirmed"){
      label="Marca e modelo confirmados por ti · avaliação provisória";tone="warn";
    }else if(context?.entry?.registration||String(context?.entry?.sourceUrl||"").startsWith("plate:")){
      const identified=!!(market?.registration_data?.make&&market?.registration_data?.model);
      const unavailable=market?.risk_flags?.some(r=>r.code==="registration_lookup_unavailable");
      label=identified?"Identificação pela matrícula":unavailable?"Consulta da matrícula indisponível · confirma a matrícula ou indica os dados":"Identificação pela matrícula por confirmar";tone=identified?"ok":"warn";
    }else if(context?.entry?.mode==="manual"&&kind!=="photo"&&!/photo|screenshot/.test(kind)){
      label="Descrição fornecida manualmente";tone="ok";
    }else if(kind==="photo"){
      label="Leitura pelas fotografias fornecidas";tone="ok";
    }else if(kind==="auto1_link_only"){
      label="AUTO1 privada · o link sozinho não expõe a ficha";
    }else if(kind==="link_only"){
      label="Leitura direta bloqueada · dados pelo link + pesquisa web";
    }else if(kind==="photo_fallback"||kind==="auto1_screenshot"){
      label="Leitura pelas fotografias + contexto do link";tone="ok";
    }else if(kind==="authenticated_browser"){
      label="Anúncio lido em sessão autenticada"+(chars?" · "+chars:"");tone="ok";
    }else if(reader?.status==="ok"){
      label=(page.text_truncated===true?"Texto público lido parcialmente":"Texto público do anúncio lido")+(chars?" · "+chars:"");tone=page.text_truncated===true?"warn":"ok";
    }else if(context?.entry?.mode==="manual"){
      label="Descrição fornecida manualmente";tone="ok";
    }
    status.textContent=label;status.className="read-status "+tone;
  }

  const summary=q("adSummary");
  if(summary){
    summary.textContent=v.identity_source==="user_confirmed"
      ?"A avaliação usa a marca e o modelo que confirmaste na conversa. Os dados técnicos mantêm as respetivas fontes."
      :String(v.ad_summary||(context?.entry?.registration?"Identificação obtida pela matrícula.":page.description)||"Sem descrição adicional.").trim();
  }

  const facts=[
    ["Matrícula",v.registration],
    ["Marca",v.make],
    ["Modelo",v.model],
    ["Modelo comercial (Spottd)",v.commercial_model],
    ["Versão",v.trim],
    ["Geração",v.generation],
    ["Ano de fabrico / ano de referência",v.year],
    ["Fonte do ano",v.year_source==="spottd.year_built"?"Spottd · ano de fabrico":null],
    ["Matrícula portuguesa",v.registration_date_pt?formatRegistrationDate(v.registration_date_pt):null],
    ["1.ª matrícula original",v.first_registration?formatRegistrationDate(v.first_registration):null],
    [v.mileage_estimated?"Quilómetros de referência (média dos anúncios)":"Quilómetros",v.mileage_km!=null?Number(v.mileage_km).toLocaleString("pt-PT")+" km":null],
    ["Preço anunciado",v.price!=null?fmt(v.price):null],
    ["Combustível",v.fuel],
    ["Potência",v.power_cv!=null?v.power_cv+" cv":null],
    ["Bateria",v.battery_kwh!=null?v.battery_kwh+" kWh":null],
    ["Autonomia indicada no anúncio",v.range_km!=null?v.range_km+" km":null],
    ...(globalThis.ElectricRange?.isElectric(v)?[["Autonomia WLTP combinada",evRange?evRange.combined_km+" km":null]]:[]),
    ["Cilindrada",v.engine_cc!=null?Number(v.engine_cc).toLocaleString("pt-PT")+" cc":null],
    ["Potência (kW)",v.power_kw!=null?v.power_kw+" kW":null],
    ["Peso bruto",v.weight_kg!=null?v.weight_kg+" kg":null],
    ["CO₂",v.co2_g_km!=null?v.co2_g_km+" g/km":null],
    ["Tipo de veículo",v.vehicle_type],
    ["Categoria",v.category],
    ["Tração",v.drivetrain],
    ["Caixa",v.transmission],
    ["Carroçaria",v.body_type],
    ["Cor",v.color],
    ["Portas",v.doors],
    ["Lugares",v.seats],
    ["IVA dedutível",v.vat_deductible===true?"Sim":v.vat_deductible===false?"Não":null],
    ["Origem",originLabel(v.origin)],
    ...(v.origin_source==="spottd_api"||v.origin_source==="spottd_app"?
      [["Fonte da origem",v.origin_source==="spottd_api"?"API Spottd":"Ficha na aplicação Spottd"]]:[]),
    ["Garantia",v.warranty_months!=null?v.warranty_months+" meses":null],
    ["Vendedor",v.seller_name],
    ["Localização",v.location]
  ];
  const factsBox=q("vehicleFacts");
  if(factsBox){
    factsBox.innerHTML=facts.map(([label,value])=>'<div class="vehicle-fact"><span>'+esc(label)+'</span><strong>'+esc(displayValue(value))+'</strong></div>').join("");
  }
  renderTagList("vehicleEquipment",v.equipment||[]);
  renderTagList("vehicleHighlights",v.ad_highlights||[]);

  const quality=q("vehicleDataQuality");
  if(quality){
    const data=market?.data_quality||{};
    const completeness=Number.isFinite(Number(data.completeness_pct))?Number(data.completeness_pct):null;
    const uncertain=Array.isArray(data.uncertain_fields)?data.uncertain_fields.filter(Boolean):[];
    const notes=String(data.notes||"").trim();
    const parts=[];
    if(completeness!==null)parts.push("Completude da ficha: "+completeness+"%");
    if(uncertain.length)parts.push("Por confirmar: "+uncertain.join(", "));
    if(notes)parts.push(notes);
    if(page.text_truncated===true)parts.push("A página tinha mais texto do que o limite de leitura; a ficha acima não deve ser tratada como leitura integral.");
    quality.textContent=parts.join(" · ")||"Qualidade dos dados ainda não classificada.";
  }
}

function renderElectricRange(vehicle={}){
  const panel=q("electricRangePanel"),api=globalThis.ElectricRange;
  if(!panel||!api)return;
  const electric=api.isElectric(vehicle),range=api.confirmedRange(vehicle),specs=api.confirmedSpecs?.(vehicle)||null;
  const wltp=specs?.wltp||range;
  const battery=specs?.battery||(range?.reference_battery_kwh?{capacity_kwh:range.reference_battery_kwh,basis:range.battery_basis,source_url:range.source_url,source_title:range.source_title}:null);
  const real=specs?.real_range||range?.real_range;
  const number=value=>new Intl.NumberFormat("pt-PT",{maximumFractionDigits:1}).format(value);
  panel.classList.toggle("hidden",!electric);
  q("electricRangeValue").textContent=wltp?wltp.combined_km+" km":"Por confirmar";
  q("electricRangeVariant").textContent=specs&&(wltp||battery||real)
    ?[vehicle.trim,vehicle.year,"Referência do modelo"].filter(Boolean).join(" · ")
    :range?range.source_variant||[vehicle.trim,range.reference_battery_kwh?number(range.reference_battery_kwh)+" kWh":null].filter(Boolean).join(" · ")
      :"A confirmar nas fontes da versão e do ano da viatura.";
  q("electricBatteryValue").textContent=battery?"Bateria: "+number(battery.capacity_kwh)+" kWh"+(battery.basis==="usable"?" úteis":battery.basis==="gross"?" brutos":" · tipo de capacidade por confirmar"):"Capacidade da bateria: por confirmar";
  q("electricRealRangeValue").textContent=real?"Autonomia real estimada: "+real.min_km+(real.max_km!==real.min_km?"–"+real.max_km:"")+" km · "+real.conditions+". Referência de uso, não medição deste exemplar.":"Autonomia real estimada: por confirmar";
  for(const [id,field] of [["electricRangeSource",wltp],["electricBatterySource",battery],["electricRealRangeSource",real]]){
    const source=q(id);if(!source)continue;
    const url=field&&api.safeUrl(field.source_url);
    source.hidden=!url;
    if(url){source.href=url;source.title=field.source_title||"Consultar a fonte";}
    else{source.removeAttribute("href");source.removeAttribute("title");}
  }
  const clarification=q("electricSpecsClarification");
  if(clarification){clarification.textContent=specs?.clarification||"";clarification.hidden=!clarification.textContent;}
}

function electricSpecsKey(vehicle=currentVehicle,analysisId=currentAnalysisId){
  return [session?.user?.id||"",analysisId||"",JSON.stringify(globalThis.ElectricRange.rangeIdentity(vehicle||{}))].join("|");
}
function canResearchElectricSpecs(){
  return !!session?.user?.id&&!!currentAnalysisId&&!!currentResult&&!!currentMarketData?.market
    &&!currentHistoryRevision&&!currentMarketData.market.valuation_blocked
    &&globalThis.ElectricRange?.isElectric(currentVehicle);
}
function syncElectricSpecsControls(){
  const button=q("electricSpecsResearchBtn"),status=q("electricSpecsStatus");
  const available=canResearchElectricSpecs(),busy=!!electricSpecsRequest;
  if(button){button.hidden=!available;button.disabled=!available||!!activeOperation||busy;button.setAttribute("aria-busy",String(busy));}
  if(status){status.textContent=available?electricSpecsStatus:"";status.hidden=!status.textContent;}
}
function cancelElectricSpecsResearch({clearAttempts=false}={}){
  if(electricSpecsRequest){
    electricSpecsRequest.controller.abort();
    electricSpecsAttempts.delete(electricSpecsRequest.key);
    electricSpecsRequest=null;
  }
  if(clearAttempts)electricSpecsAttempts.clear();
  electricSpecsStatus="";
  syncElectricSpecsControls();
}
function currentElectricSpecsRequest(request){
  return electricSpecsRequest===request&&!request.controller.signal.aborted
    &&session?.user?.id===request.owner&&currentAnalysisId===request.analysisId
    &&currentResult===request.result&&currentMarketData===request.context
    &&!activeOperation&&!currentHistoryRevision&&operationSequence===request.sequence
    &&electricSpecsKey()===request.key;
}
async function researchElectricSpecs({force=false}={}){
  const api=globalThis.ElectricRange;
  if(!canResearchElectricSpecs()||activeOperation||electricSpecsRequest){syncElectricSpecsControls();return;}
  const key=electricSpecsKey();
  if(!force&&(electricSpecsAttempts.has(key)||!api.needsSpecsResearch?.(currentVehicle))){syncElectricSpecsControls();return;}
  const request={key,analysisId:currentAnalysisId,owner:session.user.id,result:currentResult,context:currentMarketData,
    sequence:operationSequence,controller:new AbortController()};
  electricSpecsRequest=request;electricSpecsAttempts.add(key);
  if(electricSpecsAttempts.size>100)electricSpecsAttempts.delete(electricSpecsAttempts.values().next().value);
  electricSpecsStatus="A pesquisar dados técnicos…";syncElectricSpecsControls();
  try{
    const {response,data}=await fetchJson("/api/comparador-electric",{
      method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+session.access_token},
      body:JSON.stringify({vehicle:api.rangeIdentity(currentVehicle),job_id:request.context.market.job_id||null,...(force?{force:true}:{})}),
      signal:request.controller.signal
    },115000);
    if(!currentElectricSpecsRequest(request))return;
    if(!response.ok||data.ok!==true)throw new Error("electric_specs_unavailable");
    const specs=api.confirmedSpecs({...currentVehicle,ev_specs:data.ev_specs});
    if(!specs)throw new Error("invalid_electric_specs");
    // Enrich the technical card without recalculating or replacing purchase prices.
    request.result.subject={...request.result.subject,ev_specs:specs};
    currentVehicle=request.result.subject;
    request.context.market.subject={...request.context.market.subject,ev_specs:specs};
    renderElectricRange(currentVehicle);
    electricSpecsStatus=specs.status==="confirmed"?"Dados técnicos confirmados nas fontes."
      :specs.status==="partial"?"Pesquisa concluída. Os dados confirmados estão apresentados."
        :"Não foi possível confirmar esta versão nas fontes. Podes voltar a pesquisar.";
    syncElectricSpecsControls();
    const saved=await persistCompletedAnalysis(request.analysisId,request.result,request.context.market,request.context.reader,
      request.context.entry,request.context.marketPayload,"electric_specs");
    if(currentElectricSpecsRequest(request)&&!saved)electricSpecsStatus+=" A gravação no histórico está pendente.";
  }catch(error){
    if(currentElectricSpecsRequest(request))electricSpecsStatus="Não foi possível concluir a pesquisa técnica. Podes tentar novamente.";
  }finally{
    if(electricSpecsRequest===request){
      if(!currentElectricSpecsRequest(request))electricSpecsStatus="";
      electricSpecsRequest=null;syncElectricSpecsControls();
    }
  }
}
q("electricSpecsResearchBtn")?.addEventListener("click",()=>{void researchElectricSpecs({force:true});});

const VALUATION_REQUIRED_FIELDS=[
  {key:"make_model",label:"marca e modelo",present:v=>confirmedText(v?.make)&&confirmedText(v?.model)},
  {key:"trim",label:"versão",present:v=>confirmedText(v?.trim)},
  {key:"year",label:"ano / 1.ª matrícula",present:v=>validVehicleYear(v?.year)},
  {key:"fuel",label:"combustível",present:v=>confirmedText(v?.fuel)}
];
function confirmedText(value){
  const text=String(value??"").trim();
  return !!text&&!/^(unknown|desconhecido|por confirmar|n\/a|nao identificado|não identificado)$/i.test(text);
}
function validVehicleYear(value){
  const year=Number(value),maxYear=new Date().getFullYear()+1;
  return Number.isInteger(year)&&year>=1950&&year<=maxYear;
}
function missingVehicleFields(vehicle,market={}){
  const missing=VALUATION_REQUIRED_FIELDS.filter(field=>!field.present(vehicle||{}));
  if(market.valuation_blocked||(market.risk_flags||[]).some(r=>r.code==="registration_unconfirmed"))missing.unshift({key:"registration",label:"matrícula e identificação da viatura"});
  return missing;
}
function blockingVehicleFields(missing=[]){
  return missing.filter(item=>item.key==="registration"||item.key==="make_model");
}
function followupQuestion(vehicle,missing,market={}){
  if(missing.some(item=>item.key==="registration"))return (market.risk_flags||[]).find(r=>r.code==="registration_unconfirmed")?.label||"Não consegui validar a matrícula com a viatura identificada. Confirma a matrícula e a marca/modelo, ou envia uma fotografia mais nítida. A avaliação está bloqueada até esclarecer esta identificação.";
  const labels=missing.map(item=>item.label);
  const title=[vehicle?.make,vehicle?.model,vehicle?.trim].filter(confirmedText).join(" ");
  if(missing.some(item=>item.key==="make_model")){
    return "Ainda não consegui identificar a viatura com segurança. Envia outra fotografia onde se veja melhor a frente/traseira ou o emblema do modelo, ou escreve a marca, modelo, ano, quilómetros e combustível.";
  }
  const prefix=title?"Já identifiquei "+title+". ":"Já li os dados enviados. ";
  return prefix+"Para fechar a avaliação sem inventar dados, confirma "+labels.join(", ")+". Podes escrever o que souber ou enviar mais fotografias do anúncio, documento, quadrante ou emblema da versão.";
}
function hideVehicleFollowup(){
  awaitingVehicleDetails=false;
  clearIdentityQuestion();
  q("vehicleFollowup")?.classList.add("hidden");
  if(q("vehicleFollowupInput"))q("vehicleFollowupInput").value="";
}
function showVehicleFollowup(vehicle,missing,{scroll=true}={}){
  awaitingVehicleDetails=true;
  const panel=q("vehicleFollowup");
  if(!panel)return;
  const labels=missing.map(item=>item.label);
  const optional=hasMarketReference(currentResult);
  const canSearch=blockingVehicleFields(missing).length===0;
  q("vehicleFollowupTitle").textContent=optional
    ?"Podes melhorar a avaliação"
    :missing.some(item=>item.key==="make_model")
      ?"Ajuda-me a identificar melhor a viatura"
      :canSearch?"Podes melhorar a pesquisa"
      :labels.length===1?"Falta 1 dado para fechar a avaliação":"Faltam "+labels.length+" dados para fechar a avaliação";
  q("vehicleFollowupText").textContent=optional
    ?"Já calculei uma avaliação provisória. Para aumentar a confiança, confirma "+labels.join(", ")+"."
    :canSearch
      ?"A pesquisa terminou sem anúncios utilizáveis. Para afinar a próxima tentativa, podes indicar "+labels.join(", ")+". Estes dados ajudam a comparação por aproximação."
      :followupQuestion(vehicle,missing,currentMarketData?.market||{});
  if(q("vehicleFollowupBtn"))q("vehicleFollowupBtn").textContent=optional?"Atualizar avaliação":"Continuar análise";
  const tags=q("vehicleFollowupMissing");tags.replaceChildren();
  labels.forEach(label=>{const tag=document.createElement("span");tag.textContent=label;tags.appendChild(tag)});
  const count=q("vehicleFollowupPhotoCount");
  if(count)count.textContent=selectedImages.length
    ?selectedImages.length+" fotografia"+(selectedImages.length===1?"":"s")+" anexada"+(selectedImages.length===1?"":"s")+" · podes acrescentar mais antes de continuar."
    :"Podes enviar fotos do anúncio, documento, quadrante ou emblema da versão.";
  panel.classList.remove("hidden");
  if(scroll)setTimeout(()=>panel.scrollIntoView({behavior:"smooth",block:"center"}),120);
}
function renderNeedsVehicleInfo(subject,market,reader,sourceHost,missing){
  currentResult=null;publishAssessment(null);
  currentVehicle=subject||{};
  q("valuationShareBar")?.classList.add("hidden");
  q("auctionLocationQuestion")?.classList.add("hidden");
  q("emptyState").classList.add("hidden");
  q("result").classList.remove("hidden");
  q("sourceLabel").textContent=currentVehicle.identity_source==="user_confirmed"?"Identificação confirmada por ti":sourceName(sourceHost);
  q("vehicleTitle").textContent=[currentVehicle.make,currentVehicle.model,currentVehicle.trim].filter(confirmedText).join(" ")||reader?.page?.title||"Viatura por identificar";
  q("vehicleMeta").textContent=vehicleMeta(currentVehicle);
  const readout=q("vehicleReadout");if(readout)readout.open=false;
  renderVehicleReadout(currentVehicle,currentMarketData);
  q("confidencePill").textContent="A confirmar";
  q("maxPurchase").textContent="—";
  q("purchaseWithoutRepairs").textContent="—";
  q("purchaseComparisonNote").textContent="Ainda falta confirmar a viatura para calcular os dois cenários.";
  q("currentPrice").textContent=fmt(currentVehicle.price);
  applyPurchaseSignal(null);
  q("commercialPanel")?.classList.add("hidden");
  q("saleLikely").textContent="—";
  q("saleFast").textContent="—";
  q("expectedMargin").textContent="—";
  if(q("expectedMarginNote"))q("expectedMarginNote").textContent="aguarda dados da viatura";
  q("comparableCount").textContent="0";
  q("decisionText").textContent="Preciso de confirmar a viatura antes de calcular.";
  q("gapText").textContent="—";
  if(q("qualityNote"))q("qualityNote").textContent="A IA não vai inventar ano, quilómetros, combustível ou versão para emitir uma cotação.";
  q("marketSummary").textContent="A pesquisa de preços aguarda a confirmação da identidade da viatura. Responde à indicação abaixo para continuar.";
  q("comparableList").innerHTML="";
  q("allComparableList").innerHTML="";
  q("excludedList").innerHTML='<div class="evidence-empty">A aguardar confirmação dos dados essenciais da viatura.</div>';
  if(q("evidenceSummary"))q("evidenceSummary").textContent="Evidência ainda não usada no cálculo";
  renderRisks(market?.risk_flags||[],["Faltam dados essenciais da viatura: "+missing.map(item=>item.label).join(", ")+"."]);
  const calcBox=q("calcBox");if(calcBox)calcBox.textContent="O cálculo fica bloqueado até confirmar os dados essenciais. Assim evitamos uma cotação falsa com base numa versão, ano ou quilometragem errados.";
  syncDealForm();
  if(activeOperation?.isAssessment){activeOperation.resultReady=true;activeOperation.resultState="needs-info";}
  clearResearchCheckpoint(activeOperation);
  syncStopControls();
  const notice=q("emptyState");
  notice.classList.remove("hidden");
  notice.querySelector("h2").textContent="Confirma a identificação para continuar";
  notice.querySelector("p").textContent=followupQuestion(currentVehicle,missing,market)+" Responde em «Continuar análise» abaixo.";
  showVehicleFollowup(currentVehicle,missing);
  showIdentityQuestion(currentVehicle,market);
}

function identityLabel(vehicle={}){
  const normalized=globalThis.CommercialIdentity?.normalizeVehicleIdentity(vehicle)||vehicle;
  return [normalized.make,normalized.model,normalized.trim].filter(confirmedText).join(" ");
}
function identityChoices(subject={},market={}){
  const supplied=Array.isArray(market.identity_candidates)?market.identity_candidates:[];
  const candidates=supplied.length?supplied:[{source:"read",vehicle:subject},{source:"registration",vehicle:market.registration_data}];
  const choices=[],seen=new Set();
  for(const item of candidates){
    const original=item?.vehicle||item;
    if(!confirmedText(original?.make)||!confirmedText(original?.model))continue;
    const normalized=globalThis.CommercialIdentity?.normalizeVehicleIdentity(original)||original;
    const vehicle={make:String(normalized.make),model:String(normalized.model)};
    if(confirmedText(normalized.trim))vehicle.trim=String(normalized.trim);
    const plate=formatVehiclePlate(normalized.registration);
    if(plate)vehicle.registration=plate;
    const key=JSON.stringify(vehicle).toLocaleLowerCase("pt-PT");
    if(seen.has(key))continue;
    seen.add(key);choices.push({vehicle,source:item.source||"read"});
    if(choices.length===3)break;
  }
  return choices;
}
function clearIdentityQuestion(){
  pendingVehicleIdentity=null;
  const actions=q("identityChoices");if(actions){actions.hidden=true;actions.replaceChildren();}
  if(q("openIdentityDialogBtn"))q("openIdentityDialogBtn").hidden=true;
  if(q("refineDialogTitle"))q("refineDialogTitle").textContent="Conversar e ensinar";
  if(q("teachingInput"))q("teachingInput").placeholder="Fala pelo microfone ou escreve…";
}
function showIdentityQuestion(subject={},market={}){
  pendingTeachingFeedback=null;
  if(q("teachingFeedback"))q("teachingFeedback").hidden=true;
  const candidates=identityChoices(subject,market);
  const labels=candidates.map(({vehicle})=>identityLabel(vehicle)+(vehicle.registration?" (matrícula "+vehicle.registration+")":""));
  const question=labels.length>1
    ?"Encontrei identificações diferentes: "+labels.join(" e ")+". Qual é o carro que estás a avaliar?"
    :labels.length===1
      ?"Identifiquei "+labels[0]+". É este o carro que estás a avaliar?"
      :"Que carro é este? Diz-me a marca e o modelo. Podes escrever ou responder pelo microfone.";
  pendingVehicleIdentity={analysisId:currentAnalysisId,owner:session?.user?.id,candidates,question};
  q("refineDialogTitle").textContent="Vamos confirmar a viatura";
  q("teachingVehicle").textContent="A tua resposta permite continuar a avaliação.";
  q("teachingInput").value="";q("teachingInput").placeholder="Escreve a marca e o modelo corretos…";
  showRefineDialog("Qual é o carro?",question,"question",true);
  const actions=q("identityChoices");actions.replaceChildren();
  for(const candidate of candidates){
    const button=document.createElement("button");button.type="button";button.className="btn primary small";
    button.textContent=(candidates.length===1?"Sim, é ":"É ")+identityLabel(candidate.vehicle)+(candidate.vehicle.registration?" · "+candidate.vehicle.registration:"");
    button.disabled=!!activeOperation;
    button.addEventListener("click",()=>confirmVehicleIdentity(candidate.vehicle));actions.appendChild(button);
  }
  if(candidates.length){
    const other=document.createElement("button");other.type="button";other.className="btn ghost small";other.textContent="É outro carro";
    other.disabled=!!activeOperation;
    other.addEventListener("click",()=>{
      if(activeOperation||!pendingVehicleIdentity)return;
      pendingVehicleIdentity.candidates=[];actions.hidden=true;
      showRefineDialog("Qual é a marca e o modelo?","Diz-me qual é a marca e o modelo corretos. Não precisas de repetir os outros dados da avaliação.","question");
      q("teachingInput").focus({preventScroll:true});
    });actions.appendChild(other);
  }
  actions.hidden=!candidates.length;
  q("openIdentityDialogBtn").hidden=false;
  lastTeachingReply=question;q("teachingListenBtn").hidden=!window.speechSynthesis;
}
async function confirmVehicleIdentity(vehicle){
  const pending=pendingVehicleIdentity;
  if(activeOperation||!pending||pending.analysisId!==currentAnalysisId||pending.owner!==session?.user?.id)return;
  const confirmation={make:vehicle.make,model:vehicle.model,...(vehicle.trim?{trim:vehicle.trim}:{}),...(vehicle.registration?{registration:vehicle.registration}:{})};
  const message="Confirmo que é "+identityLabel(confirmation)+(confirmation.registration?", matrícula "+confirmation.registration:"")+".";
  await refineEvaluation(message,{confirmedIdentity:confirmation});
}
q("openIdentityDialogBtn")?.addEventListener("click",()=>{
  if(activeOperation||!awaitingVehicleDetails||!currentVehicle)return;
  showIdentityQuestion(currentVehicle,currentMarketData?.market||{});
});

function purchaseSignal(result){
  const purchase=result?.purchase||{};
  const current=purchase.currentPrice!==null&&purchase.currentPrice!==undefined&&Number.isFinite(Number(purchase.currentPrice))?Number(purchase.currentPrice):NaN;
  const target=purchase.effectiveCeiling!==null&&purchase.effectiveCeiling!==undefined&&Number.isFinite(Number(purchase.effectiveCeiling))?Number(purchase.effectiveCeiling):NaN;
  const absoluteRaw=purchase.absoluteMax!==null&&purchase.absoluteMax!==undefined&&Number.isFinite(Number(purchase.absoluteMax))
    ?purchase.absoluteMax
    :purchase.provisionalAbsoluteMax;
  const absolute=Number(absoluteRaw);
  if(purchase.priceScenario===true){
    return {tone:"neutral",label:"Simulação",detail:"Só existe o preço conhecido; não há revenda nem mercado confirmados. Não é uma recomendação de compra."};
  }
  if(purchase.needsLocationConfirmation===true){
    return {tone:"neutral",label:"Confirmar origem",detail:"O cenário inclui um custo de importação presumido. Confirma o país antes de comprar."};
  }
  if(!Number.isFinite(target)){
    return {tone:"neutral",label:"Sem referência",detail:"Falta um preço conhecido ou um comparável real para calcular valores."};
  }
  if(Number(result?.market?.dispersion)>.45||result?.market?.broadenedMarket===true){
    return {tone:"neutral",label:"Mercado incerto",detail:"Preços muito dispersos ou anúncios pouco semelhantes: apenas cenários indicativos, não uma decisão de compra."};
  }
  if(result?.reconditioning?.hasCriticalUnpriced||result?.commercial?.criticalPending){
    return {tone:"neutral",label:"Diagnóstico pendente",detail:"Falta confirmar um problema crítico e o custo de reparação."};
  }
  if(!Number.isFinite(current)){
    return {tone:"neutral",label:"A aguardar preço",detail:"Indica o preço ou a licitação atual para classificar a compra."};
  }
  if(purchase.eligible===false){
    return {tone:"neutral",label:"Confirmar riscos",detail:"Valor provisório. Confirma os dados da viatura, os preços e os custos."};
  }
  if(current<=target){
    if(result?.commercial?.criticalPending||result?.reconditioning?.hasCriticalUnpriced||result?.commercial?.missingBatteryHealth===true||result?.commercial?.unpricedRepairs===true||purchase.eligible!==true){
      return {tone:"neutral",label:"Confirmar riscos",detail:"Preço dentro do teto provisório, mas falta confirmar bateria, danos ou evidência de mercado."};
    }
    return {tone:"green",label:"Avançar",detail:"Preço dentro ou abaixo do teto comercial de compra, sujeito a inspeção final."};
  }
  if(Number.isFinite(absolute)&&current<=absolute){
    return {tone:"amber",label:"Risco",detail:"Preço acima do alvo comercial, mas ainda dentro do limite de margem mínima."};
  }
  return {tone:"red",label:"Não avançar",detail:"Preço acima do limite comercial: a margem mínima deixou de estar protegida."};
}
function applyPurchaseSignal(result){
  const badge=q("purchaseSignal");
  const side=q("currentPrice")?.closest(".decision-side");
  const signal=purchaseSignal(result);
  if(side){
    side.classList.remove("signal-green","signal-amber","signal-red","signal-neutral");
    side.classList.add("signal-"+signal.tone);
  }
  if(badge){
    badge.className="purchase-signal "+signal.tone;
    badge.textContent=signal.label;
    badge.title=signal.detail;
    badge.setAttribute("aria-label",signal.label+". "+signal.detail);
  }
}

function renderRisks(flags,warnings){
  const list=q("riskList");if(!list)return;list.innerHTML="";
  const panel=q("assessmentRisks");if(panel)panel.open=false;
  const all=[...(flags||[]).map(x=>({text:typeof x==="string"?x:x.label,severity:x.severity||"medium"})),...(warnings||[]).map(x=>({text:x,severity:"medium"}))]
    .filter((item,index,rows)=>item.text&&rows.findIndex(other=>other.text===item.text)===index);
  if(!all.length)all.push({text:"Sem alertas relevantes registados nesta análise.",severity:"low"});
  all.forEach(x=>{
    const el=document.createElement("div");el.className="risk "+(x.severity==="high"?"high":x.severity==="low"?"low":"");el.textContent=x.text;list.appendChild(el);
  });
}
function comparableElement(c){
  const el=document.createElement("div");el.className="comp";
  const evidence=c.evidence?.price_check==="manual"?" · preço confirmado por ti"
    :c.evidence?.price_verified===true?" · preço confirmado na página"
    :c.evidence?.verified===true?" · fonte identificada, preço por confirmar":" · por confirmar";
  el.innerHTML="<div><strong>"+esc(c.label||c.trim||"Comparável")+"</strong><small>"+esc((c.year||"")+" · "+(c.mileage_km!=null?Number(c.mileage_km).toLocaleString("pt-PT")+" km":"km por confirmar")+" · "+originLabel(c.origin)+" · "+sellerLabel(c.seller_type)+evidence)+"</small></div><div style='text-align:right'><b>"+esc(fmt(c.price))+"</b><br><em>"+esc((c.similarity??0)+"% semelhante")+"</em></div>";
  const destination=globalThis.CommercialIdentity.listingUrl(c.url);
  if(destination){const a=document.createElement("a");a.href=destination;a.target="_blank";a.rel="noopener noreferrer";a.textContent="Consultar anúncio ↗";el.firstElementChild.appendChild(a)}
  return el;
}
function renderComparables(rows){
  const box=q("comparableList");box.innerHTML="";
  (rows||[]).slice(0,6).forEach(c=>box.appendChild(comparableElement(c)));
}
function manualPriceRow(c,subject){
  const ev=c?.evidence||{};
  if(!ev.verified||!ev.source_url_verified||ev.price_check==="conflict"||ev.price_check==="match")return null;
  const url=globalThis.CommercialIdentity.listingUrl(c.url);
  const price=Number(c.price_conditioned?c.cash_price:c.price);
  if(!url||!Number.isFinite(price)||price<=0)return null;
  const test=globalThis.CommercialIdentity.normalizeVehicleIdentity({...c,price,evidence:{...ev,price_verified:true,price_check:"manual"}});
  if(!globalThis.CommercialIdentity.recommendationEvidence(test,{},subject))return null;
  return {url,price,checked:ev.price_check==="manual"};
}
function renderPriceReview(result){
  const panel=q("priceReview"),rows=q("priceReviewRows");
  if(!panel||!rows)return;
  rows.replaceChildren();panel.hidden=true;
  const context=currentMarketData,analysis=currentAnalysisId,owner=session?.user?.id;
  if(!owner||currentHistoryRevision||!context?.market?.comparables?.length)return;
  const candidates=new Set([...(result.comparables||[]).map(r=>r.url),
    ...(result.excluded||[]).filter(r=>r.comp?.evidence?.price_verified!==true&&r.reason==="preço a pronto por confirmar na fonte").map(r=>r.comp?.url)]);
  const seen=new Set();
  for(const comp of context.market.comparables){
    const row=manualPriceRow(comp,result.subject);
    if(!row||(!row.checked&&!candidates.has(row.url))||seen.has(row.url))continue;
    seen.add(row.url);
    const card=document.createElement("div");card.className="review-row";
    const link=document.createElement("a");link.href=row.url;link.target="_blank";link.rel="noopener noreferrer";
    const name=[comp.make,comp.model,comp.trim,comp.year].filter(Boolean).join(" ");
    link.textContent=name+" · "+fmt(row.price)+" ↗";
    const detail=document.createElement("small");
    detail.textContent=Number(comp.mileage_km).toLocaleString("pt-PT")+" km · "+new URL(row.url).hostname;
    const action=document.createElement("button");action.type="button";
    action.textContent=row.checked?"Anular a minha confirmação":"Confirmar preço a pronto";
    action.addEventListener("click",async()=>{
      if(activeOperation||currentHistoryRevision||owner!==session?.user?.id||analysis!==currentAnalysisId||context!==currentMarketData||result!==currentResult)return;
      if(!row.checked&&!window.confirm("Confirmaste no anúncio que o "+name+" está disponível por "+fmt(row.price)+" a pronto, com as despesas obrigatórias incluídas?"))return;
      const operation=beginOperation("price-check",analysis);
      try{
        // Refresh active rules for this owner; narrative research memories omit supervised feedback.
        const learningRules=await loadMemories();
        assertOperation(operation);
        if(owner!==session?.user?.id||analysis!==currentAnalysisId||context!==currentMarketData||result!==currentResult)return;
        const ev=comp.evidence;
        const evidence=row.checked?{...ev,price_check:ev.check_before_manual||"unchecked",price_verified:false}
          :{...ev,price_check:"manual",price_verified:true,check_before_manual:ev.price_check||"unchecked",confirmed_by_user_at:new Date().toISOString()};
        if(row.checked){delete evidence.confirmed_by_user_at;delete evidence.check_before_manual;}
        const market={...context.market,comparables:context.market.comparables.map(c=>c===comp?{...c,evidence}:c)};
        const next=evaluateBasePurchase({
          subject:result.subject,comparables:market.comparables,analysis_id:analysis,source_url:context.marketPayload?.url||context.entry?.sourceUrl,
          current_purchase_price:result.purchase.currentPrice,source_context:result.parameters.source_context,
          tax:{mode:result.tax.mode,vat_rate:result.tax.vatRate},costs:result.parameters.costs,
          target_margin:result.purchase.marginMode==="manual"?result.purchase.targetMargin:null,
          minimum_margin:DEAL.minimum_margin,risk_reserve:result.purchase.riskReserve,
          condition_report:result.condition_report,reconditioning_settings:result.parameters.reconditioning_settings,
          risk_flags:market.risk_flags||[],learning_rules:learningRules
        });
        next.market.comment=result.market.comment;next.market.dealer_memories=result.market.dealer_memories;
        context.market=market;
        renderResult(next,context.sourceHost,market.risk_flags||[]);
        const saved=await persistCompletedAnalysis(analysis,next,market,context.reader,context.entry,context.marketPayload,"price_check");
        if(activeOperation===operation)toast(saved?"Preço revisto e avaliação guardada.":"Avaliação recalculada. Falta guardar no histórico.");
      }catch{toast("Não consegui concluir a verificação do preço.");}
      finally{finishOperation(operation);}
    });
    card.append(link,detail,action);rows.appendChild(card);
  }
  panel.hidden=!seen.size;
  if(seen.size)q("priceReviewTitle").textContent="Rever preços a pronto ("+seen.size+")";
}

function renderResearchStats(market){
  const area=q("researchStats");
  if(!area)return;
  area.textContent="";area.hidden=true;
  const usage=market?.research_usage;
  if(!usage||!Array.isArray(usage.stages))return;
  const add=(tag,text)=>{
    const line=document.createElement(tag);line.textContent=text;area.appendChild(line);
  };
  const time=ms=>Number.isFinite(ms)?Math.round(ms/1000)+" s":"tempo indisponível";
  add("h4","Pesquisa de mercado · "+time(usage.elapsed_ms));
  if(market.market_cache?.hit)add("p","Foram reutilizados anúncios de uma pesquisa anterior.");
  for(const row of usage.stages){
    const step=row.stage==="identify"?"Identificação":row.step?"Alargamento "+row.step:"Pesquisa inicial";
    const tokens=Number.isSafeInteger(row.total_tokens)?row.total_tokens.toLocaleString("pt-PT")+" tokens":"consumo indisponível";
    add("p",[step,time(row.elapsed_ms),tokens,(row.web_search_calls||0)+" consultas web"].join(" · "));
  }
  if(!usage.stages.length&&!market.market_cache?.hit)add("p","Sem dados de consumo por etapa.");
  area.hidden=false;
}
function renderEvidence(result){
  renderResearchStats(currentMarketData?.market);
  renderPriceReview(result);
  const all=q("allComparableList"),excluded=q("excludedList"),summary=q("evidenceSummary");
  if(!all||!excluded)return;
  all.innerHTML="";excluded.innerHTML="";
  (result.comparables||[]).forEach(c=>all.appendChild(comparableElement(c)));
  (result.excluded||[]).forEach(item=>{
    const el=document.createElement("div");el.className="evidence-excluded";
    el.innerHTML="<strong>"+esc(item.label||item.comp?.label||"Comparável excluído")+"</strong><span>"+esc(item.reason||"Excluído do cálculo")+"</span>";
    excluded.appendChild(el);
  });
  if(!(result.excluded||[]).length)excluded.innerHTML='<div class="evidence-empty">Sem exclusões adicionais.</div>';
  if(summary)summary.textContent="Ver evidência completa · "+(result.comparables?.length||0)+" usados · "+(result.excluded?.length||0)+" excluídos";
}

function renderCommercialDiagnosis(result){
  const info=result?.commercial||{};
  const panel=q("commercialPanel");
  if(!panel)return;
  panel.classList.remove("hidden");
  panel.classList.remove("commercial-green","commercial-amber","commercial-red","commercial-neutral");
  panel.classList.add("commercial-"+(info.tone||"neutral"));
  q("commercialVerdict").textContent=info.verdict||"A aguardar dados suficientes";
  q("commercialSale").textContent=fmt(info.saleLikely);
  q("commercialCeiling").textContent=fmt(info.targetCeiling);
  q("commercialCosts").textContent=fmt(info.fixedCosts);
  if(q("commercialReserve"))q("commercialReserve").textContent=fmt(info.riskReserve);
  const breakdown=q("commercialCostBreakdown");
  if(breakdown){
    const costs=result.parameters?.costs||{};
    const parts=[["Preparação/reparações",result.reconditioning?.appliedEconomic??info.preparation],["Transporte",costs.transport],
      ["Garantia",costs.warranty_reserve],["Financiamento de stock",costs.stock_finance],
      ["Comissão de leilão",costs.auction_fee],["Legalização/registo",costs.registration],
      ["Outros custos",costs.other],["Importação/leilão",result.purchase?.importCost]];
    breakdown.textContent=parts.filter(([,value])=>Number(value)>0).map(([label,value])=>label+": "+fmt(value)).join(" · ")||"Sem custos indicados ou reparações com valor estimado.";
  }
  q("commercialMargin").textContent=fmt(info.expectedMargin);
  q("commercialTarget").textContent=fmt(info.targetMargin);
  q("commercialGap").textContent=fmt(info.excessBid);
  const range=q("commercialSaleRange");
  if(range)range.textContent=info.saleRange
    ?"Intervalo de referências ajustadas: "+fmt(info.saleRange.low)+" – "+fmt(info.saleRange.high)
    :"Sem intervalo fiável (menos de 2 comparáveis independentes).";
  const note=q("commercialEvidenceNote");
  if(note)note.textContent=info.hasIndependentMarket
    ?String(info.comparablesUsed||0)+" anúncios usados: são preços pedidos, não vendas comprovadas. O valor de revenda já considera negociação."
    :"Sem anúncios comparáveis independentes: qualquer cálculo é uma simulação, não uma recomendação.";
  const riskBox=q("commercialRisks");
  if(riskBox){
    riskBox.replaceChildren();
    for(const risk of info.risks||[]){
      const li=document.createElement("li");
      li.textContent=risk;
      riskBox.appendChild(li);
    }
    if(!(info.risks||[]).length){
      const li=document.createElement("li");
      li.textContent="Sem riscos adicionais identificados nos dados recebidos; inspeção e documentação continuam necessárias.";
      riskBox.appendChild(li);
    }
  }
}

function renderMileageReference(result){
  const panel=q("mileageReference"),v=result.subject||{},estimate=v.mileage_estimate;
  panel.classList.toggle("hidden",!v.mileage_estimated);
  if(!v.mileage_estimated){panel.textContent="";return}
  const km=value=>Number(value).toLocaleString("pt-PT")+" km";
  const range=estimate?km(estimate.min_km)+" a "+km(estimate.max_km):"intervalo indisponível";
  panel.replaceChildren();
  const title=document.createElement("strong");title.textContent="Avaliação pela quilometragem média do mercado";
  const detail=document.createElement("p");
  detail.textContent="Referência de "+km(v.mileage_km)+" · intervalo "+range+(estimate?" · "+estimate.sample_size+" anúncio(s)":"")+". Os quilómetros reais desta viatura não foram indicados.";
  const price=document.createElement("p");
  price.textContent=Number.isFinite(result.market?.marketValue)
    ?"Preço médio ajustado dos comparáveis aceites: "+fmt(result.market.marketValue)+". Revenda estimada: "+fmt(result.market.saleLikely)+"; compra máxima após custos e margem: "+fmt(result.purchase?.effectiveCeiling)+"."
    :"A pesquisa continua sem exigir quilómetros. Ainda não existe uma referência de preço suficiente.";
  panel.append(title,detail,price);
}

function renderResult(result,sourceHost,riskFlags=[]){
  hideVehicleFollowup();
  currentResult=result||null;
  currentVehicle=result.subject||{};
  renderLearning(result);
  const shareBar=q("valuationShareBar");
  if(shareBar)shareBar.classList.add("hidden");
  const vehicleReadout=q("vehicleReadout");if(vehicleReadout)vehicleReadout.open=false;
  q("emptyState").classList.add("hidden");q("result").classList.remove("hidden");
  q("sourceLabel").textContent=currentVehicle.identity_source==="user_confirmed"?"Identificação confirmada por ti":sourceName(sourceHost);
  q("vehicleTitle").textContent=[currentVehicle.make,currentVehicle.model,currentVehicle.trim].filter(Boolean).join(" ")||"Viatura";
  q("vehicleMeta").textContent=vehicleMeta(currentVehicle);
  renderVehicleReadout(currentVehicle,currentMarketData);
  renderMileageReference(result);
  q("confidencePill").textContent=assessmentConfidenceLabel(result);
  const rawCeiling=result.purchase?.effectiveCeiling;
  const displayedCeiling=rawCeiling!==null&&rawCeiling!==undefined&&Number.isFinite(Number(rawCeiling))?Number(rawCeiling):NaN;
  const acquisition=result.purchase?.acquisition||{};
  const askingPrice=acquisition.priceRole!=="acquisition_price";
  if(q("purchaseCeilingLabel"))q("purchaseCeilingLabel").textContent="Compra com reparações";
  q("maxPurchase").textContent=fmt(result.purchase?.purchaseWithRepairs);
  q("purchaseWithoutRepairs").textContent=fmt(result.purchase?.purchaseWithoutRepairs);
  const prep=result.reconditioning||{};
  const prepNote=prep.hasUnpriced?" · orçamento incompleto: o custo real pode ser superior.":"";
  q("purchaseComparisonNote").textContent=Number.isFinite(displayedCeiling)
    ?"Diferença efetiva: "+fmt(Math.max(0,Number(result.purchase.purchaseWithoutRepairs)-Number(result.purchase.purchaseWithRepairs)))+". Preparação considerada: "+fmt(prep.appliedGross)+" com IVA. Margem e restantes custos idênticos."+prepNote+(result.purchase?.priceScenario?" ATENÇÃO: apenas simulação pelo preço conhecido, sem valor de mercado confirmado.":"")
    :"Para obter valores em euros, indica um preço de anúncio/licitação ou fornece pelo menos um anúncio comparável.";
  if(Number.isFinite(displayedCeiling)){
    q("purchaseComparisonNote").textContent+=" Margem aplicada de "+fmt(result.purchase.targetMargin)+".";
    if(result.purchase.tradeLimited)q("purchaseComparisonNote").textContent+=" O histórico de compras também limita o teto.";
  }
  const currentLabel=q("currentPrice")?.previousElementSibling;
  if(currentLabel)currentLabel.textContent=askingPrice?"Preço pedido":"Preço / licitação atual";
  q("currentPrice").textContent=fmt(result.purchase?.currentPrice);
  applyPurchaseSignal(result);
  renderCommercialDiagnosis(result);
  q("saleLikely").textContent=fmt(result.market?.saleLikely);
  q("saleFast").textContent=fmt(result.market?.saleFast);
  const hasCurrent=result.purchase?.currentPrice!=null&&Number.isFinite(Number(result.purchase.currentPrice));
  const marginLabel=q("expectedMargin")?.previousElementSibling;
  if(marginLabel)marginLabel.textContent=hasCurrent?"Margem no preço atual":"Margem no teto estimado";
  q("expectedMargin").textContent=fmt(hasCurrent?result.purchase?.expectedMargin:result.purchase?.marginAtCeiling);
  if(q("expectedMarginNote"))q("expectedMarginNote").textContent=result.purchase?.priceScenario
    ?"hipótese matemática sem revenda confirmada"
    :hasCurrent?(askingPrice?"se comprasses ao preço pedido":"se comprares ao preço/licitação atual")
    :"comprando ao teto comercial";
  if(q("expectedMarginNote"))q("expectedMarginNote").textContent+=" · antes de impostos";
  q("comparableCount").textContent=String(result.market?.comparablesUsed??0);
  q("decisionText").textContent=Number.isFinite(displayedCeiling)
    ?(result.purchase?.priceScenario?"SIMULAÇÃO FINANCEIRA · mercado não confirmado":result.purchase?.needsLocationConfirmation?"Cenário provisório · confirmar localização":result.market?.dispersion>.45?"Cenários indicativos — anúncios com preços muito dispersos":result.market?.broadenedMarket?"Cenários indicativos — anúncios menos semelhantes":result.purchase?.eligible?"Teto de compra recomendado · evidência "+(result.market?.confidencePct??0)+"%":"Teto comercial provisório · evidência "+(result.market?.confidencePct??0)+"%")
    :(result.purchase?.decision||"—");
  const auctionQuestion=q("auctionLocationQuestion");
  if(auctionQuestion){
    const needs=!!result.purchase?.needsLocationConfirmation;
    auctionQuestion.classList.toggle("hidden",!needs);
    const note=q("auctionLocationEvidence");
    if(note)note.textContent=needs
      ?"Detetei uma viatura de leilão, mas não consegui confirmar se já está em Portugal. Preciso desta resposta antes de aplicar ou excluir os 1 200 €."
      :"";
  }
  const gap=hasCurrent&&Number.isFinite(displayedCeiling)?Number(result.purchase.currentPrice)-displayedCeiling:NaN;
  q("gapText").textContent=result.purchase?.priceScenario
    ?"Não utilizar para decidir a compra sem confirmar preços de mercado"
    :Number.isFinite(gap)
      ?(gap>0
        ?(askingPrice?"Negociar pelo menos "+fmt(gap):fmt(gap)+" acima do teto comercial")
        :(askingPrice?fmt(Math.abs(gap))+" abaixo do teto comercial":fmt(Math.abs(gap))+" de margem até ao teto"))
      :"—";
  const verified=result.market?.verifiedProfessionals??0;
  const quality=result.purchase?.priceScenario
    ?"NÍVEL 4: dois resultados financeiros com base apenas no "+result.purchase.referenceSource+" ("+fmt(result.purchase.referencePrice)+"). Não existe mercado independente nem revenda verificada. Os valores NÃO são recomendação de compra."
    :result.purchase?.eligible
      ?"Teto de compra suportado por "+verified+" comparáveis profissionais verificados e pela margem comercial definida."
      :hasMarketReference(result)
        ?"Cenários calculados por aproximação ponderada a partir de "+(result.market?.comparablesUsed??0)+" anúncio(s). A confiança é um índice heurístico, não uma probabilidade comprovada de acerto."
        :(result.warnings?.find(w=>/Sem comparáveis e sem preço conhecido/i.test(w))||"Não existe preço independente utilizável. Introduz um preço ou atualiza a pesquisa.");
  const marketCache=currentMarketData?.market?.market_cache;
  const snapshotNote=marketSnapshotNote(result,marketCache);
  if(q("qualityNote")){
    const why=result.reconditioning?.hasCriticalUnpriced?"Diagnóstico crítico pendente. "
      :result.reconditioning?.hasUnpriced?"Faltam custos de preparação. "
      :hasMarketReference(result)&&verified<2?"Menos de dois anúncios profissionais com dados e preço confirmados. ":"";
    q("qualityNote").textContent=why+quality+snapshotNote;
  }
  q("marketSummary").textContent=hasMarketReference(result)
    ?"Valor de mercado de referência: "+fmt(result.market.marketValue)+". "+(result.purchase?.eligible
      ?"A evidência mínima para o teto recomendado foi atingida."
      :result.purchase?.provisionalEligible
        ?"Compra estimada após custos, reserva e margem objetivo. Valor provisório; a amostra é limitada ou não está verificada."
        :"Ainda não existe base suficiente para calcular um valor de compra.")
    :result.purchase?.priceScenario
      ?"Sem comparáveis: hipótese de revenda calculada APENAS a partir do "+result.purchase.referenceSource+" de "+fmt(result.purchase.referencePrice)+". Não equivale ao valor comercial do carro. Confirma anúncios reais antes de comprar."
      :"Sem comparáveis e sem preço conhecido: indica o preço ou adiciona uma referência verificável.";
  renderComparables(result.comparables);
  renderEvidence(result);
  renderRisks(riskFlags,result.warnings);
  renderConditionCosts(result);
  const calcBox=q("calcBox");
  if(calcBox)calcBox.innerHTML=
    "Compra sem reparações: <strong>"+esc(fmt(result.purchase?.purchaseWithoutRepairs))+"</strong><br>"+
    "Compra com reparações: <strong>"+esc(fmt(result.purchase?.purchaseWithRepairs))+"</strong><br>"+
    "Preparação aplicada: <strong>"+esc(fmt(result.reconditioning?.appliedGross))+"</strong><br>"+
    "Custos totais (base económica): <strong>"+esc(fmt(result.purchase?.fixedCosts))+"</strong><br>"+
    "Margem objetivo: <strong>"+esc(fmt(result.purchase?.targetMargin))+"</strong><br>"+
    "Custo importação/leilão: <strong>"+esc(fmt(result.purchase?.importCost||0))+"</strong><br>"+
    "Teto absoluto: <strong>"+esc(fmt(
      result.purchase?.absoluteMax!==null&&result.purchase?.absoluteMax!==undefined&&Number.isFinite(Number(result.purchase.absoluteMax))
        ?result.purchase.absoluteMax
        :result.purchase?.provisionalAbsoluteMax
    ))+"</strong><br>"+
    (result.purchase?.priceScenario?"Base exclusivamente hipotética: <strong>"+esc(fmt(result.purchase.referencePrice))+"</strong> · não é uma cotação de mercado<br>":"")+
    "Versão do motor: <strong>"+esc(result.engine_version||"—")+"</strong>";
  const shareReady=result.purchase?.effectiveCeiling!=null&&result.market?.saleFast!=null&&Number.isFinite(Number(result.purchase.effectiveCeiling))&&Number.isFinite(Number(result.market.saleFast));
  if(shareBar)shareBar.classList.toggle("hidden",!shareReady);
  syncDealForm();
  publishAssessment(currentResult);
  const resultState=assessmentButtonState(result);
  if(activeOperation?.isAssessment){
    activeOperation.resultReady=true;activeOperation.resultState=resultState;
    stopProgress();setAnalysisButtonState(resultState);
    if(["analysis","resume","reevaluate"].includes(activeOperation.kind)){
      q("decisionCard")?.scrollIntoView?.({block:"center"});
    }
  }
  else if(!activeOperation)setAnalysisButtonState(resultState);
  syncStopControls();
  syncElectricSpecsControls();
  syncReevaluationControl();
}

function conditionCostContext(market={}){
  return {condition_report:market.condition_report||null,reconditioning_settings:{...DEAL.reconditioning,overrides:market.condition_overrides||{}}};
}
function renderConditionCosts(result){
  const prep=result.reconditioning,report=result.condition_report||{};
  if(!prep||!q("conditionCostList"))return;
  const actions={polish:"Polimento",paint:"Pintura",repair:"Reparação",repair_and_paint:"Chapa e pintura",replace:"Substituição",service:"Manutenção",diagnose:"Diagnóstico",inspect:"Verificação"};
  const statuses={confirmed:"Identificado",suspected:"Suspeita por confirmar",unassessed:"Zona por verificar",ok:"Sem anomalias reportadas"};
  const overrides=currentMarketData?.market?.condition_overrides||{};
  const costRange=(a,b)=>a===null||b===null?"Por orçamentar":a===b?fmt(a):fmt(a)+" – "+fmt(b);
  q("conditionCostTotal").textContent="Preparação: "+fmt(prep.appliedGross)+(prep.hasUnpriced?" · incompleto":"");
  q("conditionSummary").textContent=report.summary||(report.assessed?"Leitura das observações disponíveis. Não equivale a uma inspeção completa.":"Sem relatório de condição suficiente. A ausência de danos identificados não confirma que a viatura esteja sem defeitos.");
  const inspection=report.inspection||{};
  q("conditionInspection").textContent=[
    inspection.last_date?"Inspeção reportada: "+inspection.last_date:null,
    inspection.mileage_km!==null&&inspection.mileage_km!==undefined?Number(inspection.mileage_km).toLocaleString("pt-PT")+" km na inspeção":null,
    inspection.due_date?"Próxima inspeção/validade: "+inspection.due_date:null,
    report.battery_soh_pct!==null&&report.battery_soh_pct!==undefined?"SOH documentado: "+report.battery_soh_pct+"%":null
  ].filter(Boolean).join(" · ");
  q("conditionCostList").innerHTML=prep.items.length?prep.items.map(item=>{
    const basis=item.basis==="trade"?"Referência da tua oficina · por painel · inclui IVA"
      :item.basis==="manual"?"Custo corrigido pelo utilizador · total com IVA"
      :item.basis==="web"?"Referência pesquisada · total com IVA"
      :item.basis==="fallback"?"Hipótese provisória · sem preço publicado aplicável"
      :"Custo pendente — não foi considerado como reparação gratuita";
    const canOverride=item.status==="confirmed"||(item.status==="suspected"&&item.action==="diagnose");
    const source=item.source?'<a href="'+esc(item.source)+'" target="_blank" rel="noopener noreferrer">'+esc(item.sourceTitle||"Ver fonte do preço")+'</a>'+(item.observedAt?' · consultada '+esc(historyDate.format(new Date(item.observedAt))):""):"";
    return '<article class="condition-item"><div class="condition-item-head"><strong>'+esc(item.label)+'</strong><span>'+esc(costRange(item.low,item.high))+(item.partial?" (parcial)":"")+'</span></div>'+
      '<small>'+esc(actions[item.action]||item.action)+' · '+esc(statuses[item.status]||item.status)+(item.quantity>1?' · '+item.quantity+' unidades':"")+'</small>'+
      (item.technicianMarked?'<small>Dano identificado pelo técnico avaliador</small>':"")+
      '<small>'+esc(item.evidence)+(item.sourceImage?' · Imagem '+item.sourceImage:"")+'</small>'+
      '<small>'+esc(basis)+'</small>'+(item.pendingReason?'<small>'+esc(item.pendingReason)+'</small>':"")+(source?'<small>'+source+'</small>':"")+
      (item.fitmentNote?'<small>'+esc(item.fitmentNote)+'</small>':"")+
      (canOverride?'<label>Custo total confirmado (€ com IVA)<input type="number" min="0" max="100000" step="0.01" data-condition-key="'+esc(item.key)+'" value="'+esc(overrides[item.key]??"")+'" placeholder="'+(item.high!==null?esc(Math.round(item.high)):"Orçamento da oficina")+'"></label>':"")+
      '</article>';
  }).join(""):'<p class="condition-muted">Não foram identificadas intervenções concretas suficientes para criar um orçamento por peça.</p>';
  q("applyConditionCostsBtn").classList.toggle("hidden",!prep.items.some(x=>x.status==="confirmed"||(x.status==="suspected"&&x.action==="diagnose")));
  q("conditionBudgetNote").textContent="Intervenções identificadas: "+costRange(prep.estimatedMin,prep.estimatedMax)+". Reserva mínima: "+fmt(prep.minimumGross)+". Preparação aplicada: "+fmt(prep.appliedGross)+" (o maior dos dois valores)."+(prep.hasUnpriced?" Há "+prep.unpriced+" custo(s)/verificação(ões) pendente(s); o valor pode aumentar.":"");
  const checks=Array.isArray(report.checks)?report.checks:[];
  q("conditionChecks").innerHTML=checks.map(x=>'<div><strong>'+esc(x.system)+'</strong><br>'+esc(x.note||(x.result==="no_findings_reported"?"Sem anomalias reportadas neste teste":"Por confirmar"))+'</div>').join("");
  const electric=/ele[c]?tri|electric/i.test(currentVehicle?.fuel||"");
  q("conditionLimitations").textContent=[
    ...(report.maintenance_notes||[]),...prep.notes,
    electric&&(report.battery_soh_pct===null||report.battery_soh_pct===undefined)?"SOH da bateria não documentado. Um teste dinâmico sem anomalias não o substitui.":null,
    "Preços online são referências individuais, sujeitos a compatibilidade, mão de obra, IVA e confirmação da oficina. Fotografias não mostram todas as avarias."
  ].filter(Boolean).join(" ");
}
q("conditionCostForm")?.addEventListener("submit",async ev=>{
  ev.preventDefault();
  if(activeOperation){toast("Aguarda a análise que está em curso.");return}
  if(!currentMarketData||!currentVehicle||!currentAnalysisId)return;
  const overrides={};
  for(const input of q("conditionCostForm").querySelectorAll("[data-condition-key]")){
    if(input.value!==""&&Number.isFinite(Number(input.value))&&Number(input.value)>=0)overrides[input.dataset.conditionKey]=Number(input.value);
  }
  const operation=beginOperation("condition-costs",currentAnalysisId);
  try{
    const market=currentMarketData.market;
    market.condition_overrides=overrides;
    const result=evaluatePurchase({
      subject:currentVehicle,comparables:market.comparables||[],source_url:currentMarketData.marketPayload?.url||null,
      current_purchase_price:typeof currentVehicle.price==="number"&&currentVehicle.price>0?currentVehicle.price:null,
      tax:{mode:currentVehicle.vat_deductible===true?"deductible":"gross",vat_rate:.23},
      source_context:sourceContextFor(currentMarketData.marketPayload?.url||null,market),
      ...conditionCostContext(market),costs:DEAL.costs,risk_flags:market.risk_flags||[],target_margin:DEAL.target_margin,minimum_margin:DEAL.minimum_margin
    });
    result.market.comment=market.market_comment||"";
    result.market.dealer_memories=currentResult?.market?.dealer_memories||[];
    renderResult(result,currentMarketData.sourceHost,market.risk_flags||[]);
    await persistCompletedAnalysis(currentAnalysisId,result,market,currentMarketData.reader,currentMarketData.entry,currentMarketData.marketPayload,"condition_costs");
    toast("Custos corrigidos, valor de compra recalculado e histórico guardado.");
  }catch(error){toast(error.message||"Não foi possível guardar os custos.")}
  finally{finishOperation(operation)}
});

function cleanValuationSummary(value){
  return String(value||"")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g,"$1")
    .replace(/\s+/g," ")
    .trim();
}
function valuationShareData(){
  if(!currentResult||!currentVehicle)return null;
  const purchase=Number(currentResult.purchase?.effectiveCeiling);
  const saleFast=Number(currentResult.market?.saleFast);
  if(!Number.isFinite(purchase)||!Number.isFinite(saleFast))return null;
  const advertised=Number(currentResult.purchase?.currentPrice);
  const title=[currentVehicle.make,currentVehicle.model,currentVehicle.trim].filter(Boolean).join(" ")||"Viatura";
  const summary=cleanValuationSummary(currentVehicle.ad_summary||"").slice(0,700);
  return {
    title,
    meta:vehicleMeta(currentVehicle),
    summary,
    purchase,
    purchaseWithoutRepairs:currentResult.purchase?.purchaseWithoutRepairs,
    saleFast,
    advertised:Number.isFinite(advertised)?advertised:null,
    source:String(q("sourceLabel")?.textContent||"").trim(),
    provisional:currentResult.purchase?.eligible!==true,
    preparation:currentResult.reconditioning?.appliedGross??null,
    preparationPending:currentResult.reconditioning?.unpriced||0,
    date:currentHistoryRevision?(currentHistoryRevision.savedAt?new Date(currentHistoryRevision.savedAt).toLocaleDateString("pt-PT"):"Data não registada"):new Date().toLocaleDateString("pt-PT")
  };
}
function valuationShareText(data){
  const lines=[
    "AVALIADOR AUTO PRO",
    data.title,
    data.meta
  ];
  lines.push("");
  lines.push("Compra sem reparações: "+fmt(data.purchaseWithoutRepairs));
  lines.push((data.provisional?"Compra com reparações (provisória): ":"Compra com reparações: ")+fmt(data.purchase));
  lines.push("Venda rápida estimada: "+fmt(data.saleFast));
  lines.push("Preparação considerada: "+fmt(data.preparation)+(data.preparationPending?" · "+data.preparationPending+" custo(s)/verificação(ões) pendente(s)":""));
  if(data.advertised!==null)lines.push("Preço do anúncio: "+fmt(data.advertised));
  lines.push("");
  lines.push("Avaliação indicativa · "+data.date);
  return lines.join("\n");
}
function roundedCanvasRect(ctx,x,y,w,h,r){
  const radius=Math.min(r,w/2,h/2);
  ctx.beginPath();
  ctx.moveTo(x+radius,y);
  ctx.arcTo(x+w,y,x+w,y+h,radius);
  ctx.arcTo(x+w,y+h,x,y+h,radius);
  ctx.arcTo(x,y+h,x,y,radius);
  ctx.arcTo(x,y,x+w,y,radius);
  ctx.closePath();
}
function drawWrappedCanvasText(ctx,text,x,y,maxWidth,lineHeight,maxLines=2){
  const words=String(text||"").split(/\s+/).filter(Boolean);
  const lines=[];
  let line="";
  for(const word of words){
    const test=line?line+" "+word:word;
    if(ctx.measureText(test).width>maxWidth&&line){
      lines.push(line);line=word;
      if(lines.length===maxLines-1)break;
    }else line=test;
  }
  if(line&&lines.length<maxLines)lines.push(line);
  const consumed=lines.join(" ").split(/\s+/).filter(Boolean).length;
  if(consumed<words.length&&lines.length){
    let last=lines[lines.length-1];
    while(last.length>1&&ctx.measureText(last+"…").width>maxWidth)last=last.slice(0,-1);
    lines[lines.length-1]=last.replace(/[\s,.]+$/,"")+"…";
  }
  lines.forEach((value,index)=>ctx.fillText(value,x,y+(index*lineHeight)));
  return y+(Math.max(0,lines.length-1)*lineHeight);
}
async function createValuationShareCard(data){
  const canvas=document.createElement("canvas");
  canvas.width=1200;canvas.height=1350;
  const ctx=canvas.getContext("2d");
  if(!ctx)return null;

  const bg=ctx.createLinearGradient(0,0,1200,1350);
  bg.addColorStop(0,"#071525");bg.addColorStop(.48,"#0d2e4c");bg.addColorStop(1,"#06111e");
  ctx.fillStyle=bg;ctx.fillRect(0,0,1200,1350);

  const glow=ctx.createRadialGradient(1010,165,20,1010,165,470);
  glow.addColorStop(0,"rgba(62,142,255,.42)");glow.addColorStop(1,"rgba(62,142,255,0)");
  ctx.fillStyle=glow;ctx.fillRect(520,-160,800,760);

  ctx.fillStyle="rgba(255,255,255,.04)";
  roundedCanvasRect(ctx,70,70,1060,1210,44);ctx.fill();
  ctx.strokeStyle="rgba(145,195,245,.22)";ctx.lineWidth=2;ctx.stroke();

  ctx.fillStyle="#4b8fff";
  roundedCanvasRect(ctx,108,112,112,112,30);ctx.fill();
  ctx.fillStyle="#fff";ctx.font="800 38px Inter, Arial, sans-serif";ctx.textAlign="center";ctx.textBaseline="middle";
  ctx.fillText("AAP",164,169);

  ctx.textAlign="left";ctx.textBaseline="alphabetic";
  ctx.fillStyle="#ffffff";ctx.font="800 34px Inter, Arial, sans-serif";ctx.fillText("Avaliador Auto Pro",246,154);
  ctx.fillStyle="rgba(222,239,255,.72)";ctx.font="500 20px Inter, Arial, sans-serif";ctx.fillText("Resumo de avaliação comercial",246,190);

  ctx.fillStyle="#fff";ctx.font="800 48px Inter, Arial, sans-serif";
  const titleBottom=drawWrappedCanvasText(ctx,data.title,108,318,950,58,2);
  ctx.fillStyle="rgba(215,232,248,.72)";ctx.font="500 25px Inter, Arial, sans-serif";
  drawWrappedCanvasText(ctx,data.meta,108,titleBottom+48,950,34,2);

  const purchaseY=485;
  const purchaseGradient=ctx.createLinearGradient(108,purchaseY,1092,purchaseY+300);
  purchaseGradient.addColorStop(0,"#1d67db");purchaseGradient.addColorStop(1,"#3d8dff");
  ctx.fillStyle=purchaseGradient;roundedCanvasRect(ctx,108,purchaseY,984,300,34);ctx.fill();

  ctx.fillStyle="rgba(237,247,255,.82)";ctx.font="700 23px Inter, Arial, sans-serif";
  ctx.fillText(data.provisional?"VALOR COMERCIAL DE COMPRA · PROVISÓRIO":"VALOR COMERCIAL DE COMPRA",152,purchaseY+72);
  ctx.fillStyle="#fff";ctx.font="800 82px Inter, Arial, sans-serif";
  ctx.fillText(fmt(data.purchase),152,purchaseY+178);
  ctx.fillStyle="rgba(237,247,255,.76)";ctx.font="500 20px Inter, Arial, sans-serif";
  ctx.fillText("Referência para comprar com margem de revenda.",152,purchaseY+236);

  const metricY=830;
  const boxW=data.advertised!==null?472:984;
  ctx.fillStyle="rgba(7,25,42,.84)";roundedCanvasRect(ctx,108,metricY,boxW,190,28);ctx.fill();
  ctx.strokeStyle="rgba(126,180,235,.22)";ctx.lineWidth=2;ctx.stroke();
  ctx.fillStyle="rgba(199,222,244,.72)";ctx.font="700 21px Inter, Arial, sans-serif";ctx.fillText("VENDA RÁPIDA",144,metricY+55);
  ctx.fillStyle="#fff";ctx.font="800 48px Inter, Arial, sans-serif";ctx.fillText(fmt(data.saleFast),144,metricY+125);

  if(data.advertised!==null){
    ctx.fillStyle="rgba(7,25,42,.84)";roundedCanvasRect(ctx,620,metricY,472,190,28);ctx.fill();
    ctx.strokeStyle="rgba(126,180,235,.22)";ctx.lineWidth=2;ctx.stroke();
    ctx.fillStyle="rgba(199,222,244,.72)";ctx.font="700 21px Inter, Arial, sans-serif";ctx.fillText("PREÇO DO ANÚNCIO",656,metricY+55);
    ctx.fillStyle="#fff";ctx.font="800 48px Inter, Arial, sans-serif";ctx.fillText(fmt(data.advertised),656,metricY+125);
  }

  if(data.summary){
    ctx.fillStyle="rgba(204,224,243,.70)";ctx.font="500 20px Inter, Arial, sans-serif";
    drawWrappedCanvasText(ctx,data.summary,108,1085,984,30,3);
  }

  ctx.fillStyle="rgba(191,215,238,.58)";ctx.font="600 18px Inter, Arial, sans-serif";
  ctx.fillText("Avaliação indicativa · "+data.date,108,1218);
  ctx.textAlign="right";ctx.fillText("Avaliador Auto Pro",1092,1218);

  return await new Promise(resolve=>canvas.toBlob(resolve,"image/png",.96));
}
async function shareValuationSummary(){
  const data=valuationShareData();
  if(!data){toast("Ainda não existe uma cotação completa para partilhar.");return}
  const text=valuationShareText(data);
  const button=q("shareValuationBtn");
  const oldLabel=button?.querySelector("strong")?.textContent||"Partilhar resumo";
  try{
    if(button?.querySelector("strong"))button.querySelector("strong").textContent="A preparar cartão…";
    const blob=await createValuationShareCard(data);
    let file=null;
    if(blob){
      const safeName=data.title.normalize("NFD").replace(/[\u0300-\u036f]/g,"").replace(/[^a-z0-9]+/gi,"-").replace(/^-|-$/g,"").toLowerCase()||"avaliacao";
      file=new File([blob],"avaliador-auto-pro-"+safeName+".png",{type:"image/png"});
    }
    if(file&&navigator.share&&navigator.canShare?.({files:[file]})){
      await navigator.share({title:"Avaliação · "+data.title,text,files:[file]});
      return;
    }
    if(navigator.share){
      await navigator.share({title:"Avaliação · "+data.title,text});
      return;
    }
    if(navigator.clipboard?.writeText){
      await navigator.clipboard.writeText(text);
      toast("Resumo copiado para partilhar.");
      return;
    }
    const area=document.createElement("textarea");
    area.value=text;area.style.position="fixed";area.style.opacity="0";
    document.body.appendChild(area);area.select();document.execCommand("copy");area.remove();
    toast("Resumo copiado para partilhar.");
  }catch(error){
    if(error?.name!=="AbortError")toast("Não consegui abrir a partilha.");
  }finally{
    if(button?.querySelector("strong"))button.querySelector("strong").textContent=oldLabel;
  }
}
function printValuationSummary(){
  const data=valuationShareData();
  if(!data){toast("Ainda não existe uma cotação completa para imprimir.");return}
  const popup=window.open("","_blank");
  if(!popup){toast("O navegador bloqueou a janela de impressão.");return}
  const purchaseLabel=data.provisional?"Cotação de compra provisória":"Cotação de compra ideal";
  const advertised=data.advertised!==null
    ?'<div class="line"><span>Preço do anúncio</span><strong>'+esc(fmt(data.advertised))+'</strong></div>'
    :"";
  const summary=data.summary
    ?'<section><h2>Resumo do anúncio</h2><p>'+esc(data.summary)+'</p></section>'
    :"";
  popup.document.open();
  popup.document.write('<!doctype html><html lang="pt"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Cotação · '+esc(data.title)+'</title><style>'+
    'body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif;color:#152033;margin:0;background:#fff}'+
    '.sheet{max-width:760px;margin:0 auto;padding:42px}'+
    '.screen-actions{display:flex;justify-content:flex-start;margin:0 0 24px}'+
    '.back-btn{appearance:none;-webkit-appearance:none;border:1px solid #d8dee8;background:#f7f9fb;color:#152033;border-radius:13px;padding:12px 16px;font:700 14px -apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif;cursor:pointer;box-shadow:0 1px 2px rgba(21,32,51,.04)}'+
    '.back-btn:active{transform:translateY(1px);background:#eef2f6}'+
    '.brand{font-size:12px;font-weight:800;letter-spacing:.14em;color:#506176;text-transform:uppercase}'+
    'h1{font-size:28px;margin:8px 0 4px} .meta{color:#627085;margin-bottom:28px}'+
    '.quotes{display:grid;grid-template-columns:1fr 1fr;gap:14px;margin:22px 0}'+
    '.quote{border:1px solid #d8dee8;border-radius:16px;padding:18px} .quote span{display:block;color:#627085;font-size:12px;margin-bottom:8px} .quote strong{font-size:28px}'+
    '.line{display:flex;justify-content:space-between;gap:20px;border-top:1px solid #e5e9ef;padding:14px 0}'+
    'section{margin-top:26px;border-top:1px solid #e5e9ef;padding-top:20px} h2{font-size:16px;margin:0 0 10px} p{font-size:13px;line-height:1.6;margin:0}'+
    '.foot{margin-top:30px;color:#7a8798;font-size:11px}'+
    '@media(max-width:560px){.sheet{padding:24px}.quotes{grid-template-columns:1fr}.quote strong{font-size:24px}.back-btn{width:100%;padding:13px 16px}}'+
    '@media print{.screen-actions{display:none!important}.sheet{padding:18mm 14mm}.quotes{break-inside:avoid}}'+
    '</style></head><body><main class="sheet">'+
    '<div class="screen-actions"><button class="back-btn" id="backToComparator" type="button">← Voltar ao Avaliador</button></div>'+
    '<div class="brand">Avaliador Auto Pro</div>'+
    '<h1>'+esc(data.title)+'</h1>'+
    '<div class="meta">'+esc(data.meta)+'</div>'+
    advertised+
    '<div class="line"><span>Preparação considerada'+(data.preparationPending?" (orçamento incompleto)":"")+'</span><strong>'+esc(fmt(data.preparation))+'</strong></div>'+
    '<div class="quotes">'+
      '<div class="quote"><span>Compra sem reparações</span><strong>'+esc(fmt(data.purchaseWithoutRepairs))+'</strong></div>'+
      '<div class="quote"><span>'+esc(purchaseLabel)+" com reparações"+'</span><strong>'+esc(fmt(data.purchase))+'</strong></div>'+
      '<div class="quote"><span>Cotação de venda ideal para vender rápido</span><strong>'+esc(fmt(data.saleFast))+'</strong></div>'+
    '</div>'+
    summary+
    '<div class="foot">'+(data.source?"Fonte: "+esc(data.source)+" · ":"")+'Análise: '+esc(data.date)+' · Valores indicativos com base na evidência disponível no momento da avaliação.</div>'+
    '</main><script>'+
      'document.getElementById("backToComparator")?.addEventListener("click",()=>{try{if(window.opener&&!window.opener.closed){window.opener.focus();window.close();return}}catch(e){}window.location.href="/comparador-auto-pro/"});'+
      'window.addEventListener("load",()=>{setTimeout(()=>window.print(),180)});'+
    '<\/script></body></html>');
  popup.document.close();
}
function renderAuto1NeedsPhotos(reader,url){
  currentResult=null;publishAssessment(null);
  currentVehicle=null;
  q("result").classList.add("hidden");
  const empty=q("emptyState");
  empty.classList.remove("hidden");
  empty.querySelector("h2").textContent="AUTO1: falta a ficha da viatura";
  empty.querySelector("p").textContent="O link AUTO1 foi reconhecido, mas no iPhone a oferta é privada e o link sozinho não expõe marca, modelo, preço ou quilómetros. Anexa 1 a 3 capturas da ficha e volta a tocar em Analisar compra.";
  const panel=q("auto1Connection");
  if(panel){
    panel.classList.remove("hidden");
    const title=panel.querySelector("h3");
    if(title)title.textContent="AUTO1 · "+(reader?.vehicle_code||"oferta privada");
    setTimeout(()=>panel.scrollIntoView({behavior:"smooth",block:"center"}),120);
  }
}
function renderReaderOnly(reader,url){
  hideVehicleFollowup();
  currentResult=null;publishAssessment(null);
  const shareBar=q("valuationShareBar");if(shareBar)shareBar.classList.add("hidden");
  currentVehicle={make:"",model:"",trim:"",year:null,mileage_km:null};
  const vehicleReadout=q("vehicleReadout");if(vehicleReadout)vehicleReadout.open=false;
  q("emptyState").classList.add("hidden");q("result").classList.remove("hidden");
  const host=url?new URL(url).hostname:"Descrição manual";
  q("sourceLabel").textContent=sourceName(host);
  q("vehicleTitle").textContent=reader.page?.title||"Anúncio lido";
  q("vehicleMeta").textContent=reader.page?.description||"Leitura concluída; falta normalizar a viatura.";
  renderVehicleReadout(currentVehicle,{reader,market:null,entry:{mode:url?"url":"manual"}});
  ["maxPurchase","currentPrice","saleLikely","saleFast","expectedMargin"].forEach(id=>q(id).textContent="—");
  q("comparableCount").textContent="0";q("confidencePill").textContent="Confiança —";
  q("decisionText").textContent="Não foi possível confirmar todos os dados da viatura.";
  q("gapText").textContent="Sem decisão de compra ainda.";
  q("marketSummary").textContent=String(reader?.source_kind||"").startsWith("auto1_")
    ?"A AUTO1 não devolveu dados suficientes para identificar a viatura com segurança. Acrescenta capturas legíveis da ficha."
    :"A leitura pública do link funcionou. Confirma os dados do anúncio antes de tomar uma decisão de compra.";
  q("comparableList").innerHTML="";
  renderRisks([{label:"Análise ainda sem comparáveis; não usar para licitar.",severity:"high"}],[]);
  const calcBox=q("calcBox");if(calcBox)calcBox.textContent="O motor de cálculo só é ativado quando existirem dados suficientes do carro e do mercado.";
}

async function createAnalysis(url,host){
  const {data,error}=await storageRequest(db.from("cap_analyses").insert({
    user_id:session.user.id,source_url:url,source_domain:host,status:"reading"
  }).select("id").single(),{signal:activeOperation?.controller?.signal});
  if(error||!data?.id)throw new Error("Não foi possível iniciar o registo da avaliação. Confirma a ligação e tenta novamente.");
  return data.id;
}
async function updateAnalysis(patch,analysisId=currentAnalysisId){
  if(!analysisId)return;
  const payload={...patch,updated_at:new Date().toISOString()};
  const {error}=await storageRequest(db.from("cap_analyses").update(payload).eq("id",analysisId),{signal:activeOperation?.controller?.signal});
  if(error)throw new Error("Não foi possível guardar o estado da análise.");
}
function setAnalysisButtonState(state){
  const button=q("analyzeBtn");if(!button)return;
  button.dataset.state=state;
  button.textContent=state==="running"?"A avaliar…":state==="indicative"?"Avaliação provisória":state==="complete"?"Avaliação concluída":state==="partial"?"Pesquisa sem cotação":state==="needs-info"?"Aguarda confirmação abaixo":state==="stopped"?"Avaliação parada":state==="error"?"Tentar avaliar novamente":"Analisar viatura";
  button.setAttribute("aria-busy",String(state==="running"));
  syncReevaluationControl();
}
function syncReevaluationControl(){
  const button=q("reevaluateBtn");if(!button)return;
  button.hidden=!(session&&currentResult&&currentVehicle&&currentMarketData&&currentAnalysisId);
  button.disabled=!!activeOperation;
  const running=activeOperation?.kind==="reevaluate";
  button.textContent=running?"A reavaliar com os mesmos dados…":"Reavaliar com os mesmos dados";
  button.setAttribute("aria-busy",String(running));
}
function markAnalysisInputChanged(){
  if(!activeOperation)setAnalysisButtonState("idle");
}
function setOperationBusy(busy){
  for(const id of ["resumeResearchBtn","retryAnalysisSaveBtn","analyzeBtn","refineBtn","refineMicBtn","teachingMicBtn","teachingSendBtn","teachingFeedbackSave","teachingUndoBtn","logoutBtn","historyBtn","refreshMarketBtn","applyConditionCostsBtn","vehicleUrl","vehicleMileage","vehicleMargin","plateModeBtn","linkModeBtn","photosModeBtn","vehiclePhoto","micBtn","resetSearchBtn","newSearchBtn","startNewAnalysisBtn","clearAssessmentBtn","removeImage","shareValuationBtn","printValuationBtn","vehicleFollowupInput","vehicleFollowupBtn"]){
    if(q(id))q(id).disabled=!!busy;
  }
  for(const button of q("attachmentList")?.querySelectorAll("button")||[])button.disabled=!!busy;
  for(const button of q("identityChoices")?.querySelectorAll("button")||[])button.disabled=!!busy;
  if(q("openIdentityDialogBtn"))q("openIdentityDialogBtn").disabled=!!busy;
  const chatButton=q("chatForm")?.querySelector("button[type=submit]");
  if(chatButton)chatButton.disabled=!!busy;
  syncStopControls();
  syncReevaluationControl();
}
function syncStopControls(){
  const visible=!!activeOperation?.cancelable&&!activeOperation.resultReady;
  for(const id of ["stopAssessmentBtn","refineStopAssessmentBtn"]){
    const button=q(id);if(button){button.hidden=!visible;button.disabled=!visible;}
  }
}
async function notifyResearchStop(op){
  if(!op.analysisId&&!op.jobId)return false;
  for(let attempt=0;attempt<2;attempt++){
    try{
      const {response,data}=await fetchJson("/api/comparador-market",{
        method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+op.token},
        body:JSON.stringify({action:"cancel",job_id:op.jobId||null,analysis_id:op.analysisId,request_key:op.requestKey})
      },15000);
      if(!response.ok||data.provider_cancelled===false)throw Error("cancel_unconfirmed");
      return data.status||"cancelled";
    }catch(error){
      if(attempt===0){await wait(300);continue;}
      // Never let an old cancellation warning overwrite a newer assessment.
      if(operationSequence===op.id&&session?.user?.id===op.owner){
        const status=q("stopAssessmentStatus");
        if(status){status.hidden=false;status.textContent="Avaliação parada neste ecrã. Não foi possível confirmar a interrupção no servidor. O pedido já enviado poderá terminar em segundo plano.";}
      }
    }
  }
}
function stopActiveAssessment(){
  const op=activeOperation;
  if(!op?.cancelable||op.resultReady)return;
  op.cancelled=true;op.controller.abort();
  clearResearchCheckpoint(op);
  activeOperation=null;setOperationBusy(false);stopProgress();
  pendingResearch=null;q("pendingResearch")?.classList.add("hidden");
  q("refineDialog")?.classList.add("hidden");
  q("refineInput").disabled=false;q("refineBtn").textContent="Enviar";
  q("refineInlineStatus").classList.add("hidden");
  setAnalysisButtonState("stopped");
  if(currentHistoryRevision)for(const [element] of historyControlStates)element.disabled=true;
  if(!currentResult){
    q("emptyState").classList.remove("hidden");
    q("emptyState").querySelector("h2").textContent="Avaliação parada";
    q("emptyState").querySelector("p").textContent="Os dados introduzidos foram mantidos. Podes corrigi-los e avaliar novamente ou limpar para começar outra viatura.";
  }
  const status=q("stopAssessmentStatus");
  if(status){status.hidden=false;status.textContent="Avaliação parada. Podes editar os dados ou iniciar uma nova avaliação.";}
  toast("Avaliação parada.");
  void notifyResearchStop(op).then(state=>{
    if(operationSequence!==op.id||activeOperation||session?.user?.id!==op.owner)return;
    if(state==="completed"){
      if(status)status.hidden=true;
      q("emptyState").classList.add("hidden");
      setAnalysisButtonState("idle");
      showPendingResearch(op,"A pesquisa terminou antes da paragem. Retoma para ver o resultado sem repetir a consulta.");
    }
  });
}
function beginOperation(kind,analysisId=null){
  if(currentHistoryRevision&&!["history","reevaluate","learning","learning-undo","conversation"].includes(kind))throw new Error("Esta avaliação guardada está em modo de consulta. Usa Reavaliar com os mesmos dados para a atualizar.");
  if(activeOperation)throw new Error("Já existe uma análise em curso.");
  cancelElectricSpecsResearch();
  if(preparingImages){cancelImagePreparation();imageGeneration++;}
  const isAssessment=["analysis","resume","reevaluate","refine","market-refresh","auction-location","condition-costs","price-check","recalculate"].includes(kind);
  const cancelable=["analysis","resume","reevaluate","refine","market-refresh"].includes(kind);
  const op={id:++operationSequence,kind,analysisId,owner:session?.user?.id,token:session?.access_token,requestKey:crypto.randomUUID(),jobId:null,isAssessment,resultReady:false,cancelable,cancelled:false,controller:new AbortController()};
  if(q("stopAssessmentStatus"))q("stopAssessmentStatus").hidden=true;
  q("emptyState").classList.add("hidden");
  if(q("apiBillingLink"))q("apiBillingLink").hidden=true;
  activeOperation=op;q("pendingResearch")?.classList.add("hidden");setOperationBusy(true);syncElectricSpecsControls();
  if(isAssessment)setAnalysisButtonState("running");
  if(cancelable){
    op.startedAt=Date.now();syncLiveStatus(op);
    op.clock=setInterval(()=>syncLiveStatus(op),1000);
    op.controller.signal.addEventListener("abort",()=>clearInterval(op.clock),{once:true});
  }
  return op;
}
function assertOperation(op){
  if(op.cancelled)throw Object.assign(new Error("Avaliação parada."),{cancelled:true});
  if(activeOperation!==op||(op.owner&&op.owner!==session?.user?.id))throw new Error("Esta operação já não é a análise ativa.");
}
function finishOperation(op){
  if(op.clock)clearInterval(op.clock);
  if(activeOperation===op){
    activeOperation=null;setOperationBusy(false);
    if(op.isAssessment)setAnalysisButtonState(op.failed?"error":op.resultReady?(op.resultState||"partial"):"idle");
    if(currentHistoryRevision)for(const [element] of historyControlStates)element.disabled=true;
    syncElectricSpecsControls();
    if(op.isAssessment&&op.kind!=="price-check"&&op.resultReady&&!op.failed&&!op.cancelled)void researchElectricSpecs();
  }
}
function mergeDeal(settings){
  const src=settings&&typeof settings==="object"?settings:{};
  const out=JSON.parse(JSON.stringify(DEFAULT_DEAL));
  for(const key of Object.keys(out.costs)){
    const value=Number(src.costs?.[key]);
    if(Number.isFinite(value)&&value>=0)out.costs[key]=value;
  }
  for(const key of ["target_margin","minimum_margin","risk_reserve"]){
    const value=Number(src[key]);
    if(src[key]!==null&&src[key]!==undefined&&src[key]!==""&&Number.isFinite(value)&&value>=0)out[key]=value;
  }
  // Migrate the former fixed default to automatic pricing; preserve deliberate custom targets.
  if(src.margin_policy_version!==1&&out.target_margin===3500)out.target_margin=null;
  out.margin_policy_version=1;
  const prep=src.reconditioning||{};
  out.reconditioning={paint_mode:prep.pricing_version===2&&prep.paint_mode==="trade"?"trade":"web",pricing_version:2,paint_min_eur:Math.max(0,Number.isFinite(Number(prep.paint_min_eur))?Number(prep.paint_min_eur):80),paint_max_eur:Math.max(0,Number.isFinite(Number(prep.paint_max_eur))?Number(prep.paint_max_eur):100)};
  out.reconditioning.paint_max_eur=Math.max(out.reconditioning.paint_min_eur,out.reconditioning.paint_max_eur);
  if(out.target_margin!==null)out.minimum_margin=Math.min(out.minimum_margin,out.target_margin);
  return out;
}
function resetDealCosts(){
  DEAL={...DEAL,costs:{...DEFAULT_DEAL.costs},risk_reserve:0};
  syncDealForm();
}
// Commercial inputs belong to the request. Never read a different car's form on resume.
// The job and its local checkpoint share this small, photo-free record.
function captureDealSnapshot(kind,mileageInput,saved=null){
  const deal=mergeDeal({...(saved?.deal||DEAL),margin_policy_version:1});
  const manual=saved?"":q("vehicleMargin")?.value?.trim()||"";
  const targetMargin=saved?saved.targetMargin:manual!==""?Number(manual):deal.target_margin;
  const conditionOverrides=kind==="analysis"?{}:saved?.conditionOverrides||currentMarketData?.market?.condition_overrides||{};
  const fixed=kind==="market-refresh"||kind==="reevaluate";
  return JSON.parse(JSON.stringify({
    version:1,kind,deal,targetMargin,mileageInput:mileageInput==null?null:Number(mileageInput),conditionOverrides,
    sourceContext:saved?.sourceContext||(fixed?currentResult?.parameters?.source_context:null),
    currentPrice:saved?.currentPrice??(fixed?currentResult?.purchase?.currentPrice:null),
    tax:saved?.tax||(fixed?currentResult?.tax:null)
  }));
}
function readDealSnapshot(record){
  if(record?.version!==1||!record.deal?.costs||!["analysis","refine","market-refresh","reevaluate"].includes(record.kind))return null;
  if(record.targetMargin!==null&&!(Number.isFinite(record.targetMargin)&&record.targetMargin>=0))return null;
  if(record.mileageInput!=null&&!(Number.isInteger(record.mileageInput)&&record.mileageInput>=0&&record.mileageInput<=2000000))return null;
  return {...record,deal:mergeDeal({...record.deal,margin_policy_version:1}),conditionOverrides:record.conditionOverrides||{}};
}
async function loadDealPreferences(){
  if(!session)return;
  const {data,error}=await db.from("cap_preferences").select("settings").eq("user_id",session.user.id).maybeSingle();
  if(error)throw error;
  DEAL=mergeDeal(data?.settings||DEFAULT_DEAL);
  // Costs belong to one assessment, including when old preferences contained defaults.
  resetDealCosts();
}
function syncDealForm(){
  const map={
    targetMarginInput:DEAL.target_margin,minimumMarginInput:DEAL.minimum_margin,
    paintPriceModeInput:DEAL.reconditioning.paint_mode,paintMinInput:DEAL.reconditioning.paint_min_eur,paintMaxInput:DEAL.reconditioning.paint_max_eur,
    transportCostInput:DEAL.costs.transport,reconditioningCostInput:DEAL.costs.reconditioning,
    warrantyCostInput:DEAL.costs.warranty_reserve,stockCostInput:DEAL.costs.stock_finance,
    otherCostInput:DEAL.costs.other,auctionCostInput:DEAL.costs.auction_fee,registrationCostInput:DEAL.costs.registration,
    riskReserveInput:DEAL.risk_reserve
  };
  for(const [id,value] of Object.entries(map))if(q(id))q(id).value=value===null?"":String(value);
}
function dealFromForm(){
  const read=id=>Math.max(0,Number(q(id)?.value||0));
  return mergeDeal({
    risk_reserve:read("riskReserveInput"),margin_policy_version:1,target_margin:q("targetMarginInput")?.value.trim()?read("targetMarginInput"):null,minimum_margin:read("minimumMarginInput"),
    reconditioning:{paint_mode:q("paintPriceModeInput")?.value,pricing_version:2,paint_min_eur:read("paintMinInput"),paint_max_eur:read("paintMaxInput")},
    costs:{
      transport:read("transportCostInput"),reconditioning:read("reconditioningCostInput"),
      warranty_reserve:read("warrantyCostInput"),stock_finance:read("stockCostInput"),
      other:read("otherCostInput"),auction_fee:read("auctionCostInput"),registration:read("registrationCostInput")
    }
  });
}
async function saveDealPreferences(){
  const {error}=await storageRequest(db.from("cap_preferences").upsert({
    user_id:session.user.id,settings:{...DEAL,costs:{...DEFAULT_DEAL.costs},risk_reserve:0},updated_at:new Date().toISOString()
  },{onConflict:"user_id"}),{signal:activeOperation?.controller?.signal});
  if(error)throw new Error("Não foi possível guardar as premissas.");
}
async function saveAnalysisSnapshot(analysisId,snapshot){
  const {error}=await storageRequest(db.rpc("cap_save_analysis",{p_id:analysisId,p_snapshot:snapshot}));
  if(error)throw new Error("A análise foi calculada, mas não foi possível guardar toda a evidência.");
}
function makeSnapshot(result,market,reader,entry,marketPayload,calculationKind="analysis"){
  return {
    saved_at:new Date().toISOString(),
    calculation_kind:calculationKind,
    result:{...result,tax_simulation:result.tax_simulation||globalThis.AutoProTaxSimulation?.snapshot()},
    research:{
      job_id:market?.job_id||null,response_id:market?.response_id||null,model:market?.model||null,
      user_confirmed_identity:market?.user_confirmed_identity||marketPayload?.user_confirmed_identity||null,
      condition_report:market?.condition_report||null,condition_overrides:market?.condition_overrides||{},
      search_sources:market?.search_sources||[],data_quality:market?.data_quality||{},risk_flags:market?.risk_flags||[],
      market_cache:market?.market_cache||null,input_signature:market?.input_signature||null,
      research_usage:market?.research_usage||null,
      electric_specs:result?.subject?.ev_specs||null
    },
    reader,
    source:{url:entry?.sourceUrl||marketPayload?.url||null,domain:entry?.sourceDomain||null,mode:entry?.mode||null},
    deal:DEAL,
    memory_rules:result?.market?.dealer_memories||[]
  };
}
function pendingSavesKey(){return "cap:pending-analysis-saves:"+(session?.user?.id||"")}
function syncPendingSaves(){
  q("analysisSaveNotice")?.classList.toggle("hidden",!pendingAnalysisSaves.length);
  try{
    if(pendingAnalysisSaves.length)sessionStorage.setItem(pendingSavesKey(),JSON.stringify(pendingAnalysisSaves));
    else sessionStorage.removeItem(pendingSavesKey());
  }catch{}
}
async function retryPendingSaves(){
  if(pendingSavesAttempt)return pendingSavesAttempt;
  pendingSavesAttempt=(async()=>{
    while(pendingAnalysisSaves.length){
      const item=pendingAnalysisSaves[0];
      try{await saveAnalysisSnapshot(item.analysisId,item.snapshot)}catch{syncPendingSaves();return false}
      pendingAnalysisSaves.shift();syncPendingSaves();
    }
    return true;
  })();
  try{return await pendingSavesAttempt}finally{pendingSavesAttempt=null}
}
async function persistCompletedAnalysis(analysisId,result,market,reader,entry,marketPayload,calculationKind="analysis"){
  const item={analysisId,snapshot:JSON.parse(JSON.stringify(calculationKind==="tax_simulation"&&currentMarketData?.savedSnapshot?{...currentMarketData.savedSnapshot,result,saved_at:new Date().toISOString(),calculation_kind:calculationKind}:makeSnapshot(result,market,reader,entry,marketPayload,calculationKind)))};
  pendingAnalysisSaves.push(item);syncPendingSaves();
  const saved=await retryPendingSaves();
  if(saved)clearResearchCheckpoint({analysisId,jobId:market?.job_id});
  return saved;
}
globalThis.saveAutoProTaxSimulation=async function(simulation){
  if(activeOperation||!session||!currentAnalysisId||!currentResult||!currentMarketData)throw new Error("Conclui uma avaliação primeiro.");
  const original=currentResult;
  const result={...original,tax_simulation:simulation};
  const context=currentMarketData;
  const saved=await persistCompletedAnalysis(currentAnalysisId,result,context.market,context.reader,context.entry,context.marketPayload,"tax_simulation");
  original.tax_simulation=simulation;
  return saved;
};
q("retryAnalysisSaveBtn")?.addEventListener("click",async()=>{
  if(activeOperation)return;
  const button=q("retryAnalysisSaveBtn");button.disabled=true;
  try{toast(await retryPendingSaves()?"Histórico guardado.":"Avaliação disponível. O histórico continua por guardar.")}
  finally{button.disabled=false}
});
async function initializeAppData(){
  await Promise.allSettled([refreshMemoryCount(),loadDealPreferences(),loadMemories()]);
  try{pendingAnalysisSaves=JSON.parse(sessionStorage.getItem(pendingSavesKey())||"[]").filter(item=>item.analysisId&&item.snapshot?.result)}catch{pendingAnalysisSaves=[]}
  if(pendingAnalysisSaves.length)await retryPendingSaves();
  // Keep the form empty on launch; offer explicit recovery without a new search.
  restoreResearchCheckpoint();
}

function auto1Request(action,url,timeout=80000){
  return new Promise((resolve,reject)=>{
    const id=crypto.randomUUID();
    const timer=setTimeout(()=>{window.removeEventListener("message",listener);reject(new Error(action==="ping"?"Instala a extensão AUTO1 e recarrega esta página.":"A ligação AUTO1 não respondeu. Confirma a sessão e tenta novamente."))},timeout);
    function listener(event){
      if(event.source!==window||event.origin!==location.origin||event.data?.channel!=="CAP_AUTO1_RESPONSE"||event.data.id!==id)return;
      clearTimeout(timer);window.removeEventListener("message",listener);
      if(event.data.ok)resolve(event.data);else reject(new Error(event.data.message||"Falha na ligação AUTO1."));
    }
    window.addEventListener("message",listener);
    window.postMessage({channel:"CAP_AUTO1_REQUEST",id,action,url},location.origin);
  });
}
async function checkAuto1(){
  try{await auto1Request("ping",null,1800);return true}catch{return false}
}
function auto1VehicleCode(url){
  try{
    const m=new URL(url).pathname.match(/\/merchant\/car\/([^/?#]+)/i);
    return m?decodeURIComponent(m[1]).trim():"";
  }catch{return ""}
}
function auto1LinkReader(url){
  const code=auto1VehicleCode(url);
  return {
    ok:true,
    status:"ok",
    source_kind:"auto1_link_only",
    vehicle_code:code||null,
    page:{
      title:"AUTO1 "+(code||""),
      description:"Link privado AUTO1 reconhecido. O sistema vai tentar identificar a viatura pelo código da oferta e pela pesquisa de mercado.",
      text_sample:"AUTO1 offer code: "+(code||"unknown")+"\nSource URL: "+url,
      json_ld:[]
    }
  };
}
function auto1ScreenshotReader(url,description){
  const code=auto1VehicleCode(url);
  return {
    ok:true,
    status:"ok",
    source_kind:"auto1_screenshot",
    vehicle_code:code||null,
    page:{
      title:description&&description!=="Fotografia anexada para identificação da viatura."?description:("AUTO1 "+(code||"")),
      description:"Link AUTO1 reconhecido. A ficha será lida a partir da fotografia anexada e cruzada com a pesquisa de mercado.",
      text_sample:"AUTO1 offer code: "+(code||"unknown")+"\nSource URL: "+url,
      json_ld:[]
    }
  };
}
function parsePtNumber(raw){
  const normalized=String(raw||"").replace(/\s+/g,"").replace(/\.(?=\d{3}(?:\D|$))/g,"").replace(",",".").replace(/[^\d.]/g,"");
  const value=Number(normalized);
  return Number.isFinite(value)?value:null;
}
function auto1AuthenticatedFacts(reader){
  if(reader?.source_kind!=="authenticated_browser")return {};
  const full=String(reader.page?.text_sample||"");
  const main=full.split(/Carros semelhantes que podem interessar-lhe:/i)[0];
  const priceMatch=main.match(/Licita(?:ç|c)[aã]o\s+m[ií]nima\s*:\s*€?\s*([\d.\s]+(?:,\d{1,2})?)/i)
    ||main.match(/Preço\s+Auto1\s*:\s*€?\s*([\d.\s]+(?:,\d{1,2})?)/i);
  const mileageMatch=main.match(/Leitura\s+conta-quil[oó]metros\s*:\s*([\d.\s]+)\s*km/i);
  const yearMatch=main.match(/Ano\s+de\s+fabrica[cç][aã]o\s*:\s*(20\d{2}|19\d{2})/i);
  const registrationMatch=main.match(/1ª\s*Matricula[cç][aã]o\s*:\s*(\d{1,2})\/(20\d{2}|19\d{2})/i);
  const powerMatch=main.match(/Pot[eê]ncia\s+em\s+cavalos\s*:\s*[\d.,]+\s*kW\s*\/\s*([\d.,]+)\s*CV/i);
  const fuelMatch=main.match(/Combust[ií]vel\s*:\s*([^:]{2,30}?)(?=Pot[eê]ncia|Cilindrada|Caixa|Data|Carro[cç]aria|N[uú]mero|Chaves|Danos|Pa[ií]s|Classe|COC|Bancos|Cor|Estofos|$)/i);
  const transmissionMatch=main.match(/Caixa\s+de\s+velocidades\s*:\s*([^:]{2,30}?)(?=Data|Carro[cç]aria|N[uú]mero|Chaves|Danos|Pa[ií]s|Classe|COC|Bancos|Cor|Estofos|$)/i);
  const bodyMatch=main.match(/Carro[cç]aria\s*:\s*([^:]{2,30}?)(?=N[uú]mero|Chaves|Danos|Pa[ií]s|Classe|COC|Bancos|Cor|Estofos|$)/i);
  const originMatch=main.match(/Pa[ií]s\s+de\s+origem\s*:\s*([A-Z]{2})\b/i);
  const month=registrationMatch?String(registrationMatch[1]).padStart(2,"0"):null;
  const year=registrationMatch?Number(registrationMatch[2]):(yearMatch?Number(yearMatch[1]):null);
  return {
    price:priceMatch?parsePtNumber(priceMatch[1]):null,
    mileage_km:mileageMatch?Math.round(parsePtNumber(mileageMatch[1])):null,
    year:yearMatch?Number(yearMatch[1]):year,
    first_registration:registrationMatch?registrationMatch[2]+"-"+month:null,
    power_cv:powerMatch?Math.round(parsePtNumber(powerMatch[1])):null,
    fuel:fuelMatch?fuelMatch[1].trim():null,
    transmission:transmissionMatch?transmissionMatch[1].trim():null,
    body_type:bodyMatch?bodyMatch[1].trim():null,
    origin:originMatch?(originMatch[1].toUpperCase()==="PT"?"national":"imported"):null
  };
}
function mergeAuto1AuthenticatedFacts(subject,reader){
  const facts=auto1AuthenticatedFacts(reader);
  if(Number.isFinite(facts.price)&&facts.price>0)subject.price=facts.price;
  for(const key of ["mileage_km","year","first_registration","power_cv","fuel","transmission","body_type","origin"]){
    if((subject[key]===null||subject[key]===undefined||subject[key]===""||subject[key]==="unknown")&&facts[key]!==null&&facts[key]!==undefined&&facts[key]!=="")subject[key]=facts[key];
  }
  return subject;
}
function setImageStatus(name){
  markAnalysisInputChanged();
  selectedImageName=name||"";
  if(selectedImageData){
    q("attachmentName").textContent=selectedImages.length+"/"+MAX_IMAGES+" fotografias prontas para a IA · usa o clipe para acrescentar";
    const list=q("attachmentList");list.replaceChildren();
    selectedImages.forEach((image,index)=>{
      const row=document.createElement("div");
      const label=document.createElement("span");label.textContent=image.name+" ";
      const button=document.createElement("button");button.type="button";button.textContent="Remover";
      button.setAttribute("aria-label","Remover "+image.name);
      button.disabled=!!activeOperation;
      button.onclick=()=>{if(activeOperation)return;cancelImagePreparation();imageGeneration++;selectedImages.splice(index,1);selectedImageData=selectedImages[0]?.data||null;setImageStatus("")};
      row.append(label,button);list.append(row);
    });
    q("attachmentStatus").classList.remove("hidden");
  }else{
    q("attachmentStatus").classList.add("hidden");
  }
  const followupCount=q("vehicleFollowupPhotoCount");
  if(followupCount&&awaitingVehicleDetails){
    followupCount.textContent=selectedImages.length
      ?selectedImages.length+" fotografia"+(selectedImages.length===1?"":"s")+" anexada"+(selectedImages.length===1?"":"s")+" · toca em Continuar análise quando estiveres pronto."
      :"Podes enviar fotos do anúncio, documento, quadrante ou emblema da versão.";
  }
}
function resetSearchInput({announce=true,focus=true}={}){
  if(activeOperation)return;
  const input=q("vehicleUrl");
  input.value="";
  q("vehicleMileage").value="";
  if(q("vehicleMargin"))q("vehicleMargin").value="";
  cancelImagePreparation();imageGeneration++;selectedImages=[];
  selectedImageData=null;
  selectedImageName="";
  q("vehiclePhoto").value="";
  setImageStatus("");

  cancelVoiceInput();
  stopTeachingSpeech();

  if(focus)input.focus();
  if(announce)toast("Pesquisa limpa.");
}
function resetAnalysisView({announce=true,focus=true,scroll=true}={}){
  if(activeOperation){toast("Aguarda a análise que está em curso.");return}
  cancelElectricSpecsResearch({clearAttempts:true});

  clearSavedRevisionView();
  resetDealCosts();
  resetSearchInput({announce:false,focus:false});
  if(q("stopAssessmentStatus"))q("stopAssessmentStatus").hidden=true;
  stopProgress();
  q("pendingResearch")?.classList.add("hidden");pendingResearch=null;

  currentAnalysisId=null;
  currentVehicle=null;
  currentResult=null;publishAssessment(null);
  currentMarketData=null;
  lastAnalysisContext=null;
  auctionLocationOverride=null;
  hideVehicleFollowup();
  conversation=[];
  pendingTeachingFeedback=null;lastTeachingMemory=null;lastTeachingReply="";conversationUsesVoice=false;
  q("teachingInput").value="";q("teachingFeedback").hidden=true;
  q("teachingUndoBtn").hidden=true;q("teachingListenBtn").hidden=true;
  q("teachingVoiceStatus").textContent="";

  q("result").classList.add("hidden");
  q("emptyState").classList.add("hidden");
  q("valuationShareBar")?.classList.add("hidden");
  q("mileageReference").classList.add("hidden");
  q("auto1Connection").classList.add("hidden");
  q("chat").innerHTML="";
  q("refineInput").value="";
  q("refineInlineStatus").textContent="";
  q("refineInlineStatus").classList.add("hidden");
  q("refineDialog").classList.add("hidden");
  q("refineDialogState").textContent="A analisar…";
  q("refineDialogState").className="refine-dialog-state";
  q("refineDialogMessages").innerHTML='<div class="refine-dialog-message assistant" id="refineDialogText">A cruzar a tua indicação com a viatura e o mercado.</div>';
  lastRefineFocus=null;
  syncReevaluationControl();

  if(scroll)q("analyzeForm").scrollIntoView({behavior:"smooth",block:"center"});
  if(focus)setTimeout(()=>q("vehicleUrl").focus({preventScroll:true}),220);
  if(announce)toast("Pronto para uma nova pesquisa.");
}
function setImagePreparationStatus(message){
  let status=q("imagePreparationStatus");
  if(!status&&message){
    status=document.createElement("p");status.id="imagePreparationStatus";
    status.className="stop-assessment-status";status.setAttribute("role","status");status.setAttribute("aria-live","polite");
    q("attachmentStatus").before(status);
  }
  if(status){status.textContent=message||"";status.hidden=!message;}
}
function cancelImagePreparation(){
  imagePreparationController?.abort();imagePreparationController=null;preparingImages=false;
  setImagePreparationStatus("");
}
async function prepareImage(file,{signal}={}){
  return prepareVehicleImage(file,{signal});
}
async function attachImageFiles(files){
  if(activeOperation){toast("Aguarda a análise que está em curso ou toca em Parar avaliação.");return}
  if(preparingImages){toast("Aguarda a preparação das fotografias.");return}
  const batch=Array.from(files||[]);
  if(!batch.length)return;
  if(selectedImages.length+batch.length>MAX_IMAGES){
    const message="Podes anexar até 6 fotografias. Remove uma ou seleciona menos.";
    setImagePreparationStatus(message);toast(message);q("vehiclePhoto").value="";return;
  }
  preparingImages=true;
  const generation=imageGeneration,controller=new AbortController();
  imagePreparationController=controller;
  const failures=[];
  let added=0;
  const isCurrent=()=>generation===imageGeneration&&imagePreparationController===controller&&!controller.signal.aborted;
  try{
    for(let index=0;index<batch.length;index++){
      if(!isCurrent())return;
      const file=batch[index],name=file.name||"Fotografia "+(index+1);
      setImagePreparationStatus("A preparar fotografia "+(index+1)+" de "+batch.length+"… Se estiver no iCloud, aguarda o carregamento.");
      try{
        const data=await prepareImage(file,{signal:controller.signal});
        if(!isCurrent())return;
        selectedImages.push({data,name});added++;
        selectedImageData=selectedImages[0]?.data||null;setImageStatus("");
      }catch(error){
        if(!isCurrent()||error.name==="AbortError")return;
        failures.push(name+": "+error.message);
      }
    }
    if(!isCurrent())return;
    const ready=selectedImages.length+" fotografia"+(selectedImages.length===1?" pronta":"s prontas")+" para a IA.";
    setImagePreparationStatus(failures.length?[added?ready:"",...failures].filter(Boolean).join(" "):"");
    toast(failures.length?"Algumas fotografias não foram anexadas. Vê a indicação junto às fotografias.":ready);
  }finally{
    if(imagePreparationController===controller){preparingImages=false;imagePreparationController=null;q("vehiclePhoto").value="";}
  }
}
function imageFromClipboard(event){
  const items=Array.from(event.clipboardData?.items||[]);
  for(const item of items){
    if(item.kind==="file"){
      const file=item.getAsFile();
      if(isVehicleImageFile(file))return file;
    }
  }
  const files=Array.from(event.clipboardData?.files||[]);
  return files.find(isVehicleImageFile)||null;
}
function appendDictation(text){
  const input=q("vehicleUrl"),current=input.value.trim();
  input.value=(current?current+" ":"")+String(text||"").trim();
  input.dispatchEvent(new Event("input",{bubbles:true}));
}
function blobToDataUrl(blob){
  return new Promise((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>resolve(String(reader.result||""));
    reader.onerror=()=>reject(new Error("Não consegui preparar o áudio."));
    reader.readAsDataURL(blob);
  });
}
function voiceContextCurrent(context){
  return context.generation===voiceGeneration&&context.owner===session?.user?.id&&context.analysisId===currentAnalysisId;
}
async function transcribeAudio(blob,{context,signal}){
  if(!voiceContextCurrent(context))throw Error("A avaliação mudou.");
  const audio_data_url=await blobToDataUrl(blob);
  if(signal.aborted||!voiceContextCurrent(context))throw Error("Gravação cancelada.");
  const timeout=new AbortController(),timer=setTimeout(()=>timeout.abort(),45000);
  const abort=()=>timeout.abort();signal.addEventListener("abort",abort,{once:true});
  try{
    const response=await fetch("/api/comparador-transcribe",{
      method:"POST",signal:timeout.signal,
      headers:{"content-type":"application/json",authorization:"Bearer "+session.access_token},
      body:JSON.stringify({audio_data_url})
    });
    const data=await response.json().catch(()=>({}));
    if(!response.ok)throw Error(data.message||"Não consegui transcrever a voz. Tenta novamente.");
    return String(data.text||"");
  }finally{clearTimeout(timer);signal.removeEventListener("abort",abort);}
}
function renderVoiceState({state,elapsedSeconds=0}){
  const recording=state==="recording",waiting=["requesting","transcribing"].includes(state),busy=state!=="idle";
  const inConversation=voiceTarget==="conversation";
  const text=recording?"Terminar e enviar":state==="requesting"?"A ligar…":state==="transcribing"?"A transcrever…":"Gravar voz";
  const label=recording?"Terminar e enviar a voz":state==="requesting"?"A pedir acesso ao microfone":state==="transcribing"?"A transcrever a voz":"Gravar voz";
  for(const id of ["refineMicBtn","teachingMicBtn"]){
    const button=q(id);if(!button)continue;
    button.classList.toggle("recording",recording&&inConversation);
    button.setAttribute("aria-pressed",String(recording&&inConversation));
    button.setAttribute("aria-label",inConversation?label:"Gravar voz com o Comprador IA");
    button.title=button.getAttribute("aria-label");
    button.disabled=!!activeOperation||waiting||(busy&&!inConversation);
  }
  if(q("teachingMicLabel"))q("teachingMicLabel").textContent=inConversation?text:"Gravar voz";
  const mic=q("micBtn");
  mic.classList.toggle("recording",recording&&voiceTarget==="vehicle");
  mic.setAttribute("aria-label",recording&&voiceTarget==="vehicle"?"Terminar ditado":"Ditar por voz");
  mic.disabled=!!activeOperation||waiting||(busy&&voiceTarget!=="vehicle");
  for(const id of ["analyzeBtn","refineBtn","teachingSendBtn","teachingFeedbackSave","plateModeBtn","linkModeBtn","photosModeBtn"]){
    if(q(id))q(id).disabled=!!activeOperation||busy;
  }
  const message=state==="requesting"?"A pedir autorização ao iPhone para usar o microfone…":recording?"A gravar · "+elapsedSeconds+" s · toca em Terminar e enviar para obter a resposta.":state==="transcribing"?"A gravação terminou. A transcrever a voz…":"";
  const status=q("teachingVoiceStatus");
  if(inConversation&&status){
    if(message)status.textContent=message;
    else if(/^A gravar|^A gravação terminou/.test(status.textContent))status.textContent="A preparar a mensagem gravada…";
  }
  if(recording&&inConversation)q("refineDialogState").textContent="Microfone ligado · a gravar";
  if(state==="requesting"&&inConversation)q("refineDialogState").textContent="A iniciar o microfone…";
  if(state==="transcribing"&&inConversation)q("refineDialogState").textContent="A transcrever a gravação…";
  q("teachingVoiceCancel").hidden=!inConversation||!busy;
  q("teachingVoiceCancel").textContent=state==="transcribing"?"Cancelar envio":"Cancelar gravação";
  const vehicleStatus=q("vehicleVoiceStatus");
  if(vehicleStatus){
    vehicleStatus.hidden=voiceTarget!=="vehicle"||state==="idle";
    vehicleStatus.textContent=message.replace("Terminar e enviar", "Voz");
  }
  if(voiceTarget==="vehicle"&&state!=="idle"&&elapsedSeconds===0)toast(message);
}
function getVoiceInput(){
  if(!voiceInput)voiceInput=createVoiceInput({
    isContextCurrent:voiceContextCurrent,transcribe:transcribeAudio,onState:renderVoiceState,
    onText(text,context){
      if(!voiceContextCurrent(context))return;
      if(context.target==="vehicle"){appendDictation(text);toast("Ditado concluído.");return;}
      q("teachingInput").value=text;q("refineInput").value=text;
      q("teachingVoiceStatus").textContent="Transcrição recebida: “"+text.slice(0,200)+"” · A enviar à IA…";
      q("refineDialogState").textContent="A enviar a tua mensagem…";
      sendTeachingMessage(text,{voice:true}).catch(error=>{
        q("teachingVoiceStatus").textContent=error.message;toast(error.message);
      });
    },
    onError(error,context){
      if(context&&!voiceContextCurrent(context))return;
      if(context?.target==="conversation"){
        q("teachingVoiceStatus").textContent=error.message;
        q("refineDialogState").textContent="Não foi possível gravar";
      }
      toast(error.message);
    }
  });
  return voiceInput;
}
function cancelVoiceInput(){
  voiceGeneration++;voiceInput?.cancel();voiceTarget=null;
}
function startVoiceInput(target="vehicle"){
  if(activeOperation){toast("Aguarda a resposta que está em curso.");return;}
  if(!session){toast("Entra na tua conta para falar.");return;}
  if(target==="conversation"&&!currentVehicle){toast("Faz primeiro uma avaliação.");return;}
  if(voiceInput?.state!=="idle"&&voiceTarget&&voiceTarget!==target)cancelVoiceInput();
  stopTeachingSpeech();voiceTarget=target;
  if(target==="conversation"){
    conversationUsesVoice=true;openTeachingConversation();
    if(voiceInput?.state==="idle"||!voiceInput)q("teachingVoiceStatus").textContent="A iniciar o microfone…";
    // Do not bring up the keyboard when the microphone is the chosen input.
    if(document.activeElement?.tagName==="INPUT"||document.activeElement?.tagName==="TEXTAREA")document.activeElement.blur();
  }
  return getVoiceInput().toggle({target,owner:session.user.id,analysisId:currentAnalysisId,generation:voiceGeneration});
}
function stopTeachingSpeech(){
  window.speechSynthesis?.cancel();spokenReply=null;
  if(q("teachingListenBtn"))q("teachingListenBtn").textContent="Ouvir resposta";
}
function speakTeachingReply(manual=false){
  if(!lastTeachingReply||!window.speechSynthesis||!window.SpeechSynthesisUtterance)return;
  if(!manual&&(!conversationUsesVoice||!q("teachingSpeakEnabled").checked||q("refineDialog").classList.contains("hidden")))return;
  stopTeachingSpeech();
  const utterance=new window.SpeechSynthesisUtterance(lastTeachingReply);
  utterance.lang="pt-PT";utterance.rate=1;
  const voices=window.speechSynthesis.getVoices();
  const voice=voices.find(v=>v.lang.toLowerCase()==="pt-pt")||voices.find(v=>v.lang.toLowerCase().startsWith("pt"));
  if(voice)utterance.voice=voice;
  spokenReply=utterance;
  utterance.onstart=()=>{if(spokenReply===utterance)q("teachingListenBtn").textContent="Parar voz";};
  const finish=()=>{if(spokenReply===utterance){spokenReply=null;q("teachingListenBtn").textContent="Ouvir resposta";}};
  utterance.onend=finish;utterance.onerror=finish;
  try{window.speechSynthesis.speak(utterance);}catch{finish();}
}
q("refineMicBtn")?.addEventListener("click",()=>startVoiceInput("conversation"));
q("teachingMicBtn")?.addEventListener("click",()=>startVoiceInput("conversation"));
q("teachingVoiceCancel")?.addEventListener("click",()=>{cancelVoiceInput();q("teachingVoiceStatus").textContent="Gravação cancelada.";});
q("teachingListenBtn")?.addEventListener("click",()=>spokenReply?stopTeachingSpeech():speakTeachingReply(true));
q("teachingSpeakEnabled")?.addEventListener("change",()=>{if(!q("teachingSpeakEnabled").checked)stopTeachingSpeech();});
window.addEventListener("pagehide",()=>{cancelVoiceInput();stopTeachingSpeech();});
document.addEventListener("visibilitychange",()=>{if(document.hidden)stopTeachingSpeech();});

q("vehiclePhoto").addEventListener("change",ev=>attachImageFiles(ev.target.files));
q("analyzeForm").addEventListener("input",markAnalysisInputChanged);
q("vehicleUrl").addEventListener("input",ev=>{
  // Ao escrever bm55dn, apresentar logo BM-55-DN, sem exigir hífens ou Shift.
  const formatted=formatVehiclePlate(ev.target.value);
  if(formatted&&ev.target.value!==formatted)ev.target.value=formatted;
});
q("vehicleUrl").addEventListener("paste",ev=>{
  const files=Array.from(ev.clipboardData?.files||[]).filter(isVehicleImageFile);
  if(!files.length){const file=imageFromClipboard(ev);if(file)files.push(file)}
  if(files.length){
    ev.preventDefault();
    attachImageFiles(files);
    return;
  }

  const text=String(ev.clipboardData?.getData("text/plain")||"").trim();
  if(!text)return;
  markAnalysisInputChanged();
  try{
    const parsed=parseVehicleInput(text);
    if(parsed.mode==="url"&&parsed.url){
      ev.preventDefault();
      q("vehicleUrl").value=parsed.url.toString();
      toast("Link reconhecido.");
    }else if(parsed.registration){
      ev.preventDefault();
      q("vehicleUrl").value=parsed.registration;
      toast("Matrícula reconhecida: "+parsed.registration);
    }
  }catch{}
});
q("removeImage").addEventListener("click",()=>{
  if(activeOperation)return;
  cancelImagePreparation();imageGeneration++;selectedImages=[];selectedImageData=null;selectedImageName="";q("vehiclePhoto").value="";setImageStatus("");
});
q("resetSearchBtn").addEventListener("click",resetSearchInput);
q("newSearchBtn").addEventListener("click",resetAnalysisView);
q("clearAssessmentBtn")?.addEventListener("click",resetAnalysisView);
q("backgroundBtn")?.addEventListener("click",()=>{
  const op=activeOperation;
  if(!op?.jobId||!op.collecting||op.resultReady||!["analysis","resume","reevaluate"].includes(op.kind))return;
  showPendingResearch(op,"Pesquisa guardada. Podes retomar aqui ou no Histórico sem iniciar outra consulta.");
  op.controller.abort();
  stopProgress();finishOperation(op);
});
q("stopPendingBtn")?.addEventListener("click",async()=>{
  const pending=pendingResearch;
  if(activeOperation||!pending?.jobId||!session)return;
  const button=q("stopPendingBtn");
  button.disabled=true;q("resumeResearchBtn").disabled=true;
  const owner=session.user.id;
  const status=await notifyResearchStop({...pending,owner,token:session.access_token});
  button.disabled=false;
  if(!activeOperation)q("resumeResearchBtn").disabled=false;
  if(pending!==pendingResearch||session?.user?.id!==owner||activeOperation)return;
  if(status==="cancelled"){
    clearResearchCheckpoint(pending);pendingResearch=null;q("pendingResearch").classList.add("hidden");
    setAnalysisButtonState("stopped");toast("Pesquisa parada.");
  }else q("pendingResearchText").textContent=status==="completed"?"A pesquisa já terminou. Retoma para ver o resultado.":"Não foi possível confirmar a paragem. Consulta o estado no histórico.";
});
q("stopAssessmentBtn")?.addEventListener("click",stopActiveAssessment);
q("refineStopAssessmentBtn")?.addEventListener("click",stopActiveAssessment);
q("dismissNoticeBtn")?.addEventListener("click",()=>{
  q("emptyState").classList.add("hidden");
  q("auto1Connection").classList.add("hidden");
  q("vehicleUrl").focus({preventScroll:true});
});
q("startNewAnalysisBtn").addEventListener("click",resetAnalysisView);
q("shareValuationBtn").addEventListener("click",shareValuationSummary);
q("printValuationBtn").addEventListener("click",printValuationSummary);
q("micBtn").addEventListener("click",()=>startVoiceInput());

async function loadMemories(){
  const owner=session.user.id;
  const {data,error}=await storageRequest(db.from("cap_memory_rules").select("id,analysis_id,rule_type,statement,scope,effect,evidence_level,confidence,created_at,updated_at,valid_until").eq("active",true).eq("user_id",owner).order("updated_at",{ascending:false}).limit(200),{signal:activeOperation?.controller?.signal});
  if(error)throw new Error("Não foi possível recuperar as tuas orientações guardadas.");
  if(session?.user?.id===owner){learningRulesCache=data||[];learningOwner=owner;}
  return data||[];
}

const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function storageRequest(query,{timeout=20000,signal}={}){
  const controller=new AbortController();
  let timer,abort;
  const interrupted=new Promise((resolve,reject)=>{
    abort=()=>{controller.abort();reject(Object.assign(new Error("Pedido cancelado."),{cancelled:true}));};
    timer=setTimeout(()=>{
      controller.abort();
      reject(Object.assign(new Error("A ligação aos dados demorou demasiado. Confirma a ligação e tenta novamente."),{code:"storage_timeout"}));
    },timeout);
    if(signal?.aborted)abort();
    else signal?.addEventListener("abort",abort,{once:true});
  });
  try{
    const request=typeof query?.abortSignal==="function"?query.abortSignal(controller.signal):query;
    return await Promise.race([interrupted,Promise.resolve(request)]);
  }finally{clearTimeout(timer);signal?.removeEventListener("abort",abort);}
}
async function fetchJson(url,options={},timeout=25000){
  const controller=new AbortController();
  const abort=()=>controller.abort();
  if(options.signal?.aborted)controller.abort();
  else options.signal?.addEventListener("abort",abort,{once:true});
  const timer=setTimeout(()=>controller.abort(),timeout);
  try{
    const response=await fetch(url,{...options,signal:controller.signal});
    let data;
    try{data=await response.json();}
    catch(error){
      if(controller.signal.aborted)throw error;
      if(response.ok)throw Object.assign(new Error("O serviço devolveu uma resposta incompleta. A pesquisa guardada pode ser retomada."),{code:"invalid_service_response"});
      data={error:"invalid_service_response",message:response.status===413?"As fotografias excederam o limite do envio. Remove uma fotografia e tenta novamente.":"O serviço está temporariamente indisponível. Tenta novamente."};
    }
    if(!data||typeof data!=="object"||Array.isArray(data))throw Object.assign(new Error("O serviço devolveu uma resposta inválida. Tenta novamente."),{code:"invalid_service_response"});
    return {response,data};
  }finally{clearTimeout(timer);options.signal?.removeEventListener("abort",abort)}
}
function pendingResearchError(message){return Object.assign(new Error(message),{recoverable:true})}
function marketRequestError(data={}){
  let message=data.message||data.error||"Falha no radar de mercado.";
  let code=data.error||"";
  if(["ai_credits_exhausted","credit_balance_exhausted"].includes(code)||/no credits remaining|credit balance.*exhaust|sem créditos na API/i.test(message)){
    code="ai_credits_exhausted";
    message="A conta de IA está sem créditos na API OpenAI. Adiciona saldo na faturação da API e depois volta a avaliar.";
  }else if(["ai_billing_limit","insufficient_quota","organization_spend_limit_exceeded","project_spend_limit_exceeded","organization_usage_limit_exceeded","usage_limit_exceeded"].includes(code)||/exceeded your current quota|spend limit.*exceeded|limite de utilização da API/i.test(message)){
    code="ai_billing_limit";
    message="A conta de IA atingiu um limite de utilização da API. Verifica o saldo e os limites da conta OpenAI antes de voltar a avaliar.";
  }
  return Object.assign(new Error(message),{code,billing:["ai_credits_exhausted","ai_billing_limit"].includes(code)});
}
function showAssessmentFailure(error,operation){
  const failure=marketRequestError({error:error?.code,message:String(error?.message||error)});
  const raw=failure.message;
  const message=/JSON|Unexpected|position/.test(raw)?"A resposta do serviço ficou inválida. Não foi emitida uma recomendação de compra.":/Load failed|Failed to fetch|NetworkError|network connection/i.test(raw)?"A ligação caiu. A pesquisa fica identificada para evitar duplicações.":raw;
  operation.failed=true;
  clearResearchCheckpoint(operation);
  const panel=q("emptyState");
  panel.classList.remove("hidden");
  panel.querySelector("h2").textContent=failure.code==="ai_credits_exhausted"?"Avaliação indisponível: falta saldo":failure.billing?"Avaliação indisponível: limite da API":"Não consegui concluir esta avaliação";
  panel.querySelector("p").textContent=message+(selectedImages.length?" As fotografias continuam neste ecrã.":"");
  if(q("apiBillingLink"))q("apiBillingLink").hidden=!failure.billing;
  panel.scrollIntoView({behavior:"smooth",block:"center"});
  panel.focus({preventScroll:true});
  return message;
}
function researchCheckpointKey(){return "cap:research-checkpoint:"+(session?.user?.id||"")}
function rememberResearchCheckpoint(operation){
  if(!operation?.analysisId)return;
  try{localStorage.setItem(researchCheckpointKey(),JSON.stringify({analysisId:operation.analysisId,jobId:operation.jobId||null,savedAt:Date.now(),
    requestKey:operation.requestKey,dealSnapshot:operation.dealSnapshot,reevaluation:operation.reevaluation}));}catch{}
}
function clearResearchCheckpoint(operation){
  if(!operation?.analysisId)return;
  try{
    const saved=JSON.parse(localStorage.getItem(researchCheckpointKey())||"null");
    if(saved?.analysisId!==operation.analysisId)return;
    if(saved.jobId&&operation.jobId&&saved.jobId!==operation.jobId)return;
    if(saved.requestKey&&operation.requestKey&&saved.requestKey!==operation.requestKey)return;
    localStorage.removeItem(researchCheckpointKey());
  }catch{}
}
function restoreResearchCheckpoint(){
  if(!session||activeOperation)return;
  try{
    const saved=JSON.parse(localStorage.getItem(researchCheckpointKey())||"null");
    if(saved?.analysisId&&Date.now()-saved.savedAt<24*60*60*1000){
      showPendingResearch(saved,"Tens uma avaliação por recolher. Abre o resultado ou retoma a pesquisa, sem reenviar as fotografias.");
    }
  }catch{}
}
function showMarketProgress(data={}){
  const detail=data.progress||{};
  const op=typeof activeOperation!=="undefined"?activeOperation:null;
  if(op&&Number.isFinite(detail.elapsed_seconds))op.startedAt=Math.min(op.startedAt,Date.now()-detail.elapsed_seconds*1000);
  if(op&&typeof syncLiveStatus==="function")syncLiveStatus(op);
  if(!data.progress)return;
  const v=detail.vehicle||{};
  const vehicle=[v.make,v.model,v.year,v.mileage_km!=null?Number(v.mileage_km).toLocaleString("pt-PT")+" km":null].filter(Boolean).join(" · ");
  const identified=detail.stage!=="identify"&&!!v.make;
  const queued=(detail.status||data.status)==="queued";
  const title=identified?(queued?"A aguardar preços":detail.search_step>0?"A alargar a pesquisa":"A comparar anúncios"):"A identificar a viatura";
  const searches=detail.searches_completed?detail.searches_completed+" consultas concluídas":"";
  progress(title,[vehicle,searches].filter(Boolean).join(" · ")||"A consultar os dados disponíveis.");
}
function waitForMarketPoll(operation){
  return new Promise(resolve=>{
    const finish=()=>{clearTimeout(timer);document.removeEventListener("visibilitychange",visible);window.removeEventListener("online",finish);operation.controller?.signal.removeEventListener("abort",finish);resolve();};
    const visible=()=>{if(!document.hidden)finish();};
    const timer=setTimeout(finish,2200);
    document.addEventListener("visibilitychange",visible);window.addEventListener("online",finish);
    operation.controller?.signal.addEventListener("abort",finish,{once:true});
    if(operation.controller?.signal.aborted)finish();
  });
}
function assessmentInputKey(){
  return JSON.stringify([q("vehicleUrl").value.trim(),q("vehicleMileage").value.trim(),q("vehicleMargin").value.trim(),imageGeneration]);
}
function showPendingResearch(operation,message){
  rememberResearchCheckpoint(operation);
  pendingResearch={input:operation.jobId&&operation.kind?assessmentInputKey():null,jobId:operation.jobId||null,analysisId:operation.analysisId||null,requestKey:operation.requestKey||null};
  if(q("stopPendingBtn"))q("stopPendingBtn").hidden=!pendingResearch.jobId;
  const panel=q("pendingResearch");if(!panel)return;
  panel.classList.remove("hidden");q("pendingResearchText").textContent=message;
}
q("resumeResearchBtn")?.addEventListener("click",()=>resumePendingAnalysis(pendingResearch?.jobId,pendingResearch?.analysisId));
function completedMarketResponse(data){
  return !!data?.subject&&typeof data.subject==="object"&&!Array.isArray(data.subject)
    &&(data.comparables===undefined||Array.isArray(data.comparables));
}
function pendingMarketResponse(data,status){
  return ["starting","queued","in_progress"].includes(data?.status)
    ||status===202&&typeof data?.job_id==="string"&&!!data.job_id.trim();
}
function invalidMarketResponse(){
  return Object.assign(new Error("O serviço devolveu uma resposta incompleta. A pesquisa guardada pode ser retomada."),{code:"invalid_service_response"});
}
async function pollMarketJob(jobId,operation,timeoutMs=90000){
  operation.collecting=true;
  if(typeof syncLiveStatus==="function")syncLiveStatus(operation);
  const startedAt=Date.now();let consecutiveNetworkFailures=0,firstPoll=true;
  while(true){
    assertOperation(operation);
    if(!firstPoll)await waitForMarketPoll(operation);
    assertOperation(operation);
    let poll;
    try{
      poll=await fetchJson("/api/comparador-market?job_id="+encodeURIComponent(jobId)+(firstPoll&&(operation.kind==="resume"||operation.resuming)?"&resume=1":""),{
        method:"GET",headers:{authorization:"Bearer "+session.access_token},signal:operation.controller?.signal
      },20000);
      firstPoll=false;
      if(poll.response.ok){
        const cancelled=poll.data.error==="market_job_cancelled"||poll.data.status==="cancelled";
        if(!cancelled&&!pendingMarketResponse(poll.data,poll.response.status)&&!completedMarketResponse(poll.data))throw invalidMarketResponse();
        consecutiveNetworkFailures=0;
      }
    }catch(error){
      firstPoll=false;
      assertOperation(operation);
      consecutiveNetworkFailures++;
      if(consecutiveNetworkFailures<4)continue;
      throw pendingResearchError(error.code==="invalid_service_response"?"O serviço devolveu respostas incompletas. Podes retomar a pesquisa guardada.":"A ligação oscilou. Podes retomar a pesquisa guardada.");
    }
    assertOperation(operation);
    if(poll.data.error==="market_job_cancelled"||poll.data.status==="cancelled")throw Object.assign(new Error("Avaliação parada."),{cancelled:true});
    if(poll.response.ok&&pendingMarketResponse(poll.data,poll.response.status)){
      showMarketProgress(poll.data);
      // Always collect a completed result after iOS resumes, even past the UI deadline.
      if(Date.now()-startedAt>=timeoutMs)throw pendingResearchError("A pesquisa ficou guardada. Podes recolher o resultado aqui ou no histórico.");
      continue;
    }
    if(!poll.response.ok){
      if(poll.response.status===401)throw pendingResearchError("A sessão expirou. Entra novamente e retoma esta avaliação guardada.");
      const error=marketRequestError(poll.data);
      const terminal=error.billing||["market_job_failed","openai_market_failed","market_start_interrupted"].includes(poll.data.error);
      if(!terminal&&(poll.response.status>=500||[408,429].includes(poll.response.status))){
        if(++consecutiveNetworkFailures<4)continue;
        throw pendingResearchError("Não foi possível consultar o serviço. A pesquisa pode ser retomada.");
      }
      throw error;
    }
    operation.collecting=false;
    if(typeof syncLiveStatus==="function")syncLiveStatus(operation);
    return poll.data;
  }
}
async function runMarketAnalysis(payload,operation){
  assertOperation(operation);
  rememberResearchCheckpoint(operation);
  const requestBody={...payload,dealer_memories:(payload.dealer_memories||[]).filter(r=>r.effect?.mode!=="supervised"),analysis_id:operation.analysisId,request_key:operation.requestKey,deal_snapshot:operation.dealSnapshot};
  let start=null;
  for(let attempt=0;attempt<2;attempt++){
    assertOperation(operation);
    try{
      start=await fetchJson("/api/comparador-market",{
        method:"POST",
        headers:{"content-type":"application/json","authorization":"Bearer "+session.access_token},
        body:JSON.stringify(requestBody),signal:operation.controller?.signal
      },40000);
      if(start.response.ok&&!completedMarketResponse(start.data)&&!(typeof start.data.job_id==="string"&&start.data.job_id.trim()))throw invalidMarketResponse();
      break;
    }catch(error){
      assertOperation(operation);
      if(attempt===1)throw pendingResearchError(error.code==="invalid_service_response"?"O serviço devolveu respostas incompletas. Podes procurar o pedido guardado ao retomar.":"A ligação caiu ao iniciar. Vou procurar o pedido guardado ao retomar.");
      await wait(700);
    }
  }
  assertOperation(operation);
  if(!start.response.ok){
    if(start.response.status===401)throw pendingResearchError("A sessão expirou. Entra novamente para recuperar esta avaliação ou voltar a iniciar com os mesmos dados.");
    const error=marketRequestError(start.data);
    const terminal=error.billing||["market_job_failed","openai_market_failed","market_start_interrupted"].includes(start.data.error);
    if(!terminal&&(start.response.status>=500||[408,429].includes(start.response.status)))throw pendingResearchError(error.message+" Podes procurar o pedido guardado ao retomar.");
    throw error;
  }
  if(completedMarketResponse(start.data))return start.data;
  const jobId=start.data.job_id;
  if(!jobId)throw new Error("O radar iniciou sem identificador persistente.");
  operation.jobId=jobId;rememberResearchCheckpoint(operation);showMarketProgress(start.data);
  const result=await pollMarketJob(jobId,operation);
  q("pendingResearch")?.classList.add("hidden");pendingResearch=null;
  if(start.data.registration_data&&!result.registration_data)result.registration_data=start.data.registration_data;
  return result;
}
async function resumePendingAnalysis(jobId=null,analysisId=null){
  if(!session||activeOperation||(!jobId&&!analysisId))return;
  const owner=session.user.id;
  let checkpoint;
  try{checkpoint=JSON.parse(localStorage.getItem(researchCheckpointKey())||"null");}catch{}
  let query=db.from("cap_jobs").select("id,analysis_id,request_key,status,context,created_at").eq("user_id",owner);
  if(jobId)query=query.eq("id",jobId);
  else if(analysisId){
    query=query.eq("analysis_id",analysisId);
    if(checkpoint?.analysisId===analysisId&&checkpoint.requestKey)query=query.eq("request_key",checkpoint.requestKey);
  }
  let jobs,error;
  try{({data:jobs,error}=await storageRequest(query.order("created_at",{ascending:false}).limit(1)));}
  catch(failure){if(session?.user?.id===owner)toast(failure.message);return;}
  if(session?.user?.id!==owner||activeOperation)return;
  if(error||!jobs?.length){if(jobId||analysisId)toast("Não foi possível recuperar o pedido. Consulta o histórico ou inicia uma nova avaliação.");return;}
  const job=jobs[0];
  const sameRequest=checkpoint?.analysisId===job.analysis_id&&
    (checkpoint.jobId===job.id||!checkpoint.jobId&&!!job.request_key&&checkpoint.requestKey===job.request_key);
  if(job.context?.force_market_refresh&&sameRequest&&checkpoint.reevaluation?.analysisId===job.analysis_id){
    return reevaluateCurrentAssessment({resumeJobId:job.id,context:checkpoint.reevaluation});
  }
  let analysis;
  try{({data:analysis}=await storageRequest(db.from("cap_analyses").select("source_url,source_domain,reader,vehicle").eq("id",job.analysis_id).maybeSingle()));}
  catch(failure){if(session?.user?.id===owner)toast(failure.message);return;}
  if(session?.user?.id!==owner||activeOperation)return;
  if(!analysis)return;
  clearSavedRevisionView();
  const saved=readDealSnapshot(job.context?.deal_snapshot)||readDealSnapshot(sameRequest&&checkpoint.dealSnapshot);
  // Legacy jobs without saved assumptions must not inherit another vehicle's margin or costs.
  DEAL=mergeDeal(saved?.deal||DEFAULT_DEAL);
  auctionLocationOverride=null;
  if(currentAnalysisId!==job.analysis_id)resetSearchInput({announce:false,focus:false});
  q("vehicleMargin").value=saved?.targetMargin==null?"":String(saved.targetMargin);
  const operation=beginOperation("resume",job.analysis_id);
  operation.jobId=job.id;
  operation.requestKey=job.request_key||(sameRequest&&checkpoint.requestKey)||operation.requestKey;
  operation.dealSnapshot=saved;
  rememberResearchCheckpoint(operation);
  currentAnalysisId=job.analysis_id;
  currentVehicle=null;currentResult=null;publishAssessment(null);
  currentMarketData=null;lastAnalysisContext=null;
  q("result").classList.add("hidden");q("emptyState").classList.add("hidden");
  q("mileageReference").classList.add("hidden");hideVehicleFollowup();
  try{
    progress("A retomar a pesquisa…","A pesquisa anterior ficou guardada. Vou continuar do ponto onde parou.");
    const market=await pollMarketJob(job.id,operation);
    assertOperation(operation);
    market.job_id=job.id;
    const subject={...(market.subject||analysis.vehicle||{})};
    const km=saved?.mileageInput??job.context?.mileage_input_km;
    if(Number.isInteger(km)&&km>=0)Object.assign(subject,{mileage_km:km,mileage_estimated:false,mileage_estimate:null});
    market.subject=subject;
    if(saved)market.condition_overrides=saved.conditionOverrides;
    const allRules=await loadMemories().catch(()=>[]);
    assertOperation(operation);
    const memories=relevantMemories(allRules,subject);
    const result=evaluatePurchase({
      subject,comparables:Array.isArray(market.comparables)?market.comparables:[],
      source_url:analysis.source_url,
      current_purchase_price:saved?.currentPrice??(typeof subject.price==="number"&&subject.price>0?subject.price:null),
      tax:{mode:saved?.tax?.mode||(subject.vat_deductible===true?"deductible":"gross"),vat_rate:saved?.tax?.vatRate??saved?.tax?.vat_rate??.23},
      source_context:saved?.sourceContext||sourceContextFor(analysis.source_url,market),
      ...conditionCostContext(market),costs:DEAL.costs,risk_flags:market.risk_flags||[],target_margin:DEAL.target_margin,minimum_margin:DEAL.minimum_margin
    });
    result.market.comment=market.market_comment||"";result.market.dealer_memories=memories;
    if(!saved)result.warnings.push("Pesquisa antiga sem premissas guardadas. Confirma a margem, os custos e a reserva antes de decidir.");
    for(const rule of memories)result.warnings.push("Orientação considerada: "+rule.statement);
    const entry={sourceUrl:analysis.source_url,sourceDomain:analysis.source_domain,registration:market.subject?.registration||job.context?.registration_data?.registration||null,mode:job.context?.input_mode||"url"};
    const reader=analysis.reader||{};
    const url=assessmentSourceUrl(entry);
    const marketPayload={url,mode:entry.mode,registration:entry.registration,description:job.context?.manual_description||assessmentDescription(subject),
      mileage_input_km:km??null,dealer_memories:allRules.slice(0,12),registration_data:market.registration_data||job.context?.registration_data||null,refinement_history:job.context?.refinement_history||[]};
    currentMarketData={market,reader,entry,url,sourceHost:analysis.source_domain||"manual",marketPayload,allRules};
    lastAnalysisContext=currentMarketData;
    restoreAssessmentInput(result,entry);
    const missing=missingVehicleFields(subject,market);
    const blocking=blockingVehicleFields(missing);
    if(blocking.length){
      renderNeedsVehicleInfo(subject,market,reader,currentMarketData.sourceHost,blocking);
      await updateAnalysis({vehicle:subject,reader,risks:market.risk_flags||[],error_message:"A aguardar confirmação da identidade da viatura."},job.analysis_id);
      return;
    }
    renderResult(result,currentMarketData.sourceHost,market.risk_flags||[]);
    q("pendingResearch")?.classList.add("hidden");pendingResearch=null;
    if(missing.length)showVehicleFollowup(subject,missing,{scroll:false});
    await persistCompletedAnalysis(job.analysis_id,result,market,reader,entry,marketPayload,saved?.kind==="reevaluate"?"reevaluation":"resume");
    addMsg("assistant","Retomei e concluí a pesquisa que tinha ficado pendente.");
  }catch(error){
    if(operation.cancelled||activeOperation!==operation)return;
    if(error.cancelled||error.code==="market_job_cancelled"){
      clearResearchCheckpoint(operation);pendingResearch=null;
      operation.resultReady=true;operation.resultState="stopped";toast("Pesquisa parada.");return;
    }
    console.warn("Retoma CAP:",error);
    if(error.recoverable)showPendingResearch(operation,error.message);
    else showAssessmentFailure(error,operation);
  }
  finally{if(activeOperation===operation){stopProgress();finishOperation(operation)}}
}

q("analyzeForm").addEventListener("submit",async ev=>{
  ev.preventDefault();
  if(activeOperation){toast("Já existe uma análise em curso.");return}
  if(preparingImages){toast("Aguarda a preparação das fotografias.");return}
  if(pendingResearch?.input&&!q("pendingResearch").classList.contains("hidden")&&pendingResearch.input===assessmentInputKey()){
    if(!q("resumeResearchBtn").disabled)await resumePendingAnalysis(pendingResearch.jobId,pendingResearch.analysisId);
    return;
  }
  let entry,mileageInput;
  const rawInput=q("vehicleUrl").value.trim();
  if(!rawInput&&!selectedImageData){toast("Escreve uma matrícula, cola um link, dita ou anexa uma fotografia.");return}
  try{
    mileageInput=parseOptionalMileage(q("vehicleMileage").value);
    entry=rawInput?parseVehicleInput(rawInput):{mode:"manual",registration:null,url:null,description:"Fotografia anexada para identificação da viatura.",sourceUrl:"photo:"+Date.now(),sourceDomain:"photo"};
  }
  catch(error){toast(error.message);return}
  if(entry.mode==="url"&&entry.url)q("vehicleUrl").value=entry.url.toString();
  else if(entry.registration)q("vehicleUrl").value=entry.registration;

  clearSavedRevisionView();
  resetDealCosts();
  const operation=beginOperation("analysis");
  operation.dealSnapshot=captureDealSnapshot("analysis",mileageInput);
  const imagesForAnalysis=selectedImages.map(image=>image.data);
  const url=entry.url;
  q("auto1Connection").classList.add("hidden");
  q("result").classList.add("hidden");q("emptyState").classList.add("hidden");
  q("mileageReference").classList.add("hidden");hideVehicleFollowup();
  currentAnalysisId=null;currentVehicle=null;currentResult=null;publishAssessment(null);currentMarketData=null;lastAnalysisContext=null;auctionLocationOverride=null;q("chat").innerHTML="";conversation=[];

  try{
    progress(entry.registration?"A identificar a viatura":"A preparar a avaliação",entry.registration||"A ler os dados enviados.");
    operation.analysisId=await createAnalysis(entry.sourceUrl,entry.sourceDomain);
    assertOperation(operation);
    currentAnalysisId=operation.analysisId;

    let reader;
    if(entry.mode==="manual"){
      reader={ok:true,status:"ok",source_kind:selectedImageData?"photo":"manual",page:{
        title:selectedImageData?(entry.description==="Fotografia anexada para identificação da viatura."?"Fotografia para leitura por IA":entry.description):entry.description,
        description:selectedImageData?"Fotografias fornecidas pelo comerciante; a IA deve ler apenas o que estiver visível.":"Descrição fornecida pelo comerciante; campos omissos não confirmados.",
        text_sample:entry.description,json_ld:[]
      }};
    }else if(url.hostname==="www.auto1.com"&&url.pathname.includes("/app/merchant/car/")){
      const privateReaderAvailable=await checkAuto1();
      assertOperation(operation);
      if(privateReaderAvailable){
        progress("A ler a AUTO1…","A usar a sessão AUTO1 já iniciada no Chrome.");
        try{reader=(await auto1Request("read",url.toString())).reader}
        catch(error){
          console.warn("Leitura privada AUTO1 indisponível:",error);
          reader=selectedImageData?auto1ScreenshotReader(url.toString(),entry.description):auto1LinkReader(url.toString());
        }
      }else reader=selectedImageData?auto1ScreenshotReader(url.toString(),entry.description):auto1LinkReader(url.toString());
      if(reader?.status!=="ok"||!reader.page?.text_sample)throw new Error("Não consegui preparar o link AUTO1 para análise.");
    }else{
      progress("A ler a página pública…","A tentar obter os dados do anúncio.");
      try{
        const {response,data}=await fetchJson("/api/comparador-analyze",{
          method:"POST",
          headers:{"content-type":"application/json","authorization":"Bearer "+session.access_token},
          body:JSON.stringify({url:url.toString()}),signal:operation.controller.signal
        },25000);
        if([401,403].includes(response.status))throw Object.assign(new Error(data.message||"Entra novamente para avaliar a viatura."),{code:"invalid_auth"});
        reader=response.ok?data:{status:"unavailable"};
      }catch(error){
        assertOperation(operation);
        if(error.code==="invalid_auth")throw error;
        // A blocked or slow listing must not discard the photos or prevent the URL fallback.
        reader={status:"unavailable"};
      }
      assertOperation(operation);
      if(reader.status!=="ok"){
        if(selectedImageData){
          reader={ok:true,status:"ok",source_kind:"photo_fallback",page:{
            title:"Fotografia + link",description:"A página não pôde ser lida; a análise usa as fotografias e conserva o link apenas como contexto.",
            text_sample:entry.description||("Source URL: "+url.toString()),json_ld:[],original_url:url.toString()
          }};
        }else{
          reader={ok:true,status:"ok",source_kind:"link_only",page:{
            title:"Link para análise",
            description:"A página não pôde ser lida diretamente. A IA deve usar o URL como pista, pesquisar a web e só confirmar dados suportados por evidência.",
            text_sample:"Source URL: "+url.toString(),
            json_ld:[],
            original_url:url.toString()
          }};
        }
      }
    }

    assertOperation(operation);
    if(reader?.source_kind==="auto1_link_only"&&selectedImages.length===0){
      const message="AUTO1 privada: o link sozinho não expõe a ficha da viatura. É necessária uma captura da oferta ou uma sessão autenticada no computador.";
      await updateAnalysis({
        status:"needs_auth",reader,vehicle:{page_title:reader.page?.title||""},source_snapshot:reader.page||{},
        source_last_seen_at:new Date().toISOString(),source_available:false,error_message:message
      },operation.analysisId);
      renderAuto1NeedsPhotos(reader,url?.toString()||"");
      return;
    }

    await updateAnalysis({
      status:"searching",reader,vehicle:{page_title:reader.page?.title||""},source_snapshot:reader.page||{},
      source_last_seen_at:new Date().toISOString(),source_available:entry.mode==="manual"?null:["photo_fallback","link_only"].includes(reader.source_kind)?false:true
    },operation.analysisId);

    let allRules=[],memoryWarning="";
    try{allRules=await loadMemories()}catch(error){memoryWarning=error.message}
    assertOperation(operation);
    progress(entry.registration?"A consultar a matrícula":"A pesquisar o mercado",entry.registration||"A procurar anúncios profissionais em Portugal.");
    const marketPayload={
      url:url?.toString()||null,description:entry.description,registration:entry.registration||null,mode:entry.mode,mileage_input_km:mileageInput,
      page:reader.page||{},image_data_urls:imagesForAnalysis,dealer_memories:allRules.filter(rule=>rule.effect?.mode!=="supervised").slice(0,200),refinement_history:[]
    };
    let sourceHost=entry.registration?"Matrícula":reader?.source_kind==="authenticated_browser"?url.hostname:imagesForAnalysis.length?"photo":entry.mode==="manual"?"manual":url.hostname;
    lastAnalysisContext={entry,reader,url:url?.toString()||null,sourceHost,marketPayload,allRules};
    const market=await runMarketAnalysis(marketPayload,operation);
    assertOperation(operation);
    if(market.registration_data)marketPayload.registration_data=market.registration_data;
    if(entry.registration&&market.registration_data?.provider==="spottd")sourceHost="spottd";
    else if(entry.registration&&market.registration_data?.provider==="mycarplate")sourceHost="mycarplate";
    else if(entry.registration&&/matricula|regcheck/i.test(String(market.registration_data?.provider||"")))sourceHost="matricula.co.pt";

    const subject=mergeAuto1AuthenticatedFacts(market.subject||{},reader);
    const comparables=Array.isArray(market.comparables)?market.comparables:[];
    currentMarketData={market,reader,entry,sourceHost,marketPayload,allRules};
    lastAnalysisContext=currentMarketData;
    const missing=missingVehicleFields(subject,market);
    const blocking=blockingVehicleFields(missing);
    if(blocking.length){
      renderNeedsVehicleInfo(subject,market,reader,sourceHost,blocking);
      await updateAnalysis({
        vehicle:subject,reader,risks:market.risk_flags||[],
        error_message:"A aguardar confirmação da identidade: "+blocking.map(item=>item.key).join(", ")
      },operation.analysisId);
      return;
    }

    const memories=relevantMemories(allRules,subject);
    progress("A calcular a compra…","A validar evidência, comparáveis, custos e margem.");
    const result=evaluatePurchase({
      subject,comparables,source_url:url?.toString()||null,
      current_purchase_price:typeof subject.price==="number"&&subject.price>0?subject.price:null,
      tax:{mode:subject.vat_deductible===true?"deductible":"gross",vat_rate:.23},
      source_context:sourceContextFor(url?.toString()||null,market),
      ...conditionCostContext(market),costs:DEAL.costs,risk_flags:market.risk_flags||[],target_margin:DEAL.target_margin,minimum_margin:DEAL.minimum_margin
    });
    result.market.comment=market.market_comment||"";
    if(entry.registration)result.warnings.push("A matrícula reforça a identificação, mas preço, quilómetros e versão mantêm a fonte própria e devem ser confirmados.");
    if(entry.mode==="manual"&&!entry.registration)result.warnings.push("Os dados da tua viatura foram fornecidos por ti ou pelas fotografias; a pesquisa não os substitui.");
    if(reader.source_kind==="link_only")result.warnings.push("O portal não permitiu leitura direta. A identificação foi tentada através do próprio link e da pesquisa web; confirma os dados principais antes de comprar.");
    if(memoryWarning)result.warnings.push(memoryWarning);
    result.market.dealer_memories=memories;
    for(const rule of memories)result.warnings.push("Orientação considerada: "+rule.statement);

    currentMarketData={market,reader,entry,sourceHost,marketPayload,allRules};
    lastAnalysisContext=currentMarketData;
    renderResult(result,sourceHost,market.risk_flags||[]);
    if(missing.length)showVehicleFollowup(subject,missing,{scroll:false});
    if(reader.source_kind==="authenticated_browser")q("sourceLabel").textContent="AUTO1 · Sessão autenticada · "+reader.vehicle_code;
    if(reader.source_kind==="auto1_link_only")q("sourceLabel").textContent="AUTO1 · Link · "+(reader.vehicle_code||"");
    if(reader.source_kind==="auto1_screenshot")q("sourceLabel").textContent="AUTO1 · Link + fotografia · "+(reader.vehicle_code||"");

    await persistCompletedAnalysis(operation.analysisId,result,market,reader,entry,marketPayload,"analysis");
    await captureEvaluationFeedback().catch(error=>{q("learningSaveStatus").textContent=error.message;});
    const completion=result.purchase?.eligible
      ?"Análise concluída com evidência profissional suficiente para emitir o teto."
      :result.purchase?.priceScenario
        ?"Sem anúncios independentes: mostro duas simulações pelo preço conhecido. Não são cotações de mercado. Confirma o preço de revenda antes de comprar."
        :result.purchase?.provisionalEligible
          ?"Pesquisa concluída com teto provisório. Confirma os anúncios antes de comprar."
          :"Falta um preço conhecido ou anúncio verificável para apresentar valores monetários.";
    addMsg("assistant",completion);await storeMessage("assistant",completion);
  }catch(err){
    if(operation.cancelled||activeOperation!==operation)return;
    if(err.cancelled||err.code==="market_job_cancelled"){
      clearResearchCheckpoint(operation);
      operation.resultReady=true;operation.resultState="stopped";toast("Pesquisa parada.");return;
    }
    if(err.recoverable){showPendingResearch(operation,err.message);return}
    if(currentResult){toast("A avaliação está disponível. "+String(err?.message||err));return}
    const message=showAssessmentFailure(err,operation);
    await updateAnalysis({status:"failed",error_message:message},operation.analysisId).catch(()=>{});
  }finally{
    if(activeOperation===operation){stopProgress();finishOperation(operation);}
  }
});

function scrollRefineDialog(){
  const box=q("refineDialogMessages");
  if(!box)return;
  requestAnimationFrame(()=>{box.scrollTop=box.scrollHeight});
}
function appendRefineDialogMessage(role,message){
  if(!message)return;
  const box=q("refineDialogMessages");
  if(!box)return;
  const el=document.createElement("div");
  el.className="refine-dialog-message "+(role||"assistant");
  el.textContent=message;
  box.appendChild(el);
  scrollRefineDialog();
}
function showRefineDialog(state,message,tone="loading",reset=false){
  const wasHidden=q("refineDialog").classList.contains("hidden");
  if(wasHidden)lastRefineFocus=document.activeElement;
  q("refineDialogState").textContent=state;
  q("refineDialogState").className="refine-dialog-state"+(tone==="success"?" success":tone==="error"?" error":"");
  const box=q("refineDialogMessages");
  if(reset&&box)box.innerHTML="";
  q("refineDialog").classList.remove("hidden");
  if(wasHidden)q("refineDialogClose")?.focus({preventScroll:true});
  syncConversationViewport();
  if(message)appendRefineDialogMessage(tone==="error"?"error":"assistant",message);
  scrollRefineDialog();
}
function closeRefineDialog(){
  cancelVoiceInput();stopTeachingSpeech();
  q("refineDialog").classList.add("hidden");
  if(lastRefineFocus?.focus)lastRefineFocus.focus();
}
q("refineDialogClose").addEventListener("click",closeRefineDialog);
q("refineDialog").addEventListener("click",ev=>{if(ev.target===q("refineDialog"))closeRefineDialog()});
document.addEventListener("keydown",ev=>{if(ev.key==="Escape"&&!q("refineDialog").classList.contains("hidden"))closeRefineDialog()});

function syncConversationViewport(){
  const viewport=window.visualViewport,dialog=q("refineDialog");
  if(!viewport||!dialog)return;
  dialog.style.top=viewport.offsetTop+"px";
  dialog.style.height=viewport.height+"px";
  dialog.style.bottom="auto";
  dialog.style.setProperty("--conversation-height",Math.max(240,viewport.height-20)+"px");
}
window.visualViewport?.addEventListener("resize",syncConversationViewport);
window.visualViewport?.addEventListener("scroll",syncConversationViewport);
function openTeachingConversation(){
  if(!currentVehicle)return;
  const wasHidden=q("refineDialog").classList.contains("hidden");
  if(wasHidden){
    q("refineDialogMessages").innerHTML="";
    for(const item of conversation)appendRefineDialogMessage(item.role,item.content);
    if(!conversation.length)appendRefineDialogMessage("assistant","Diz-me o que sabes sobre este carro. Podemos conversar sobre procura, preço de revenda e margem.");
  }
  q("teachingVehicle").textContent=[currentVehicle.make,currentVehicle.model,currentVehicle.trim,currentVehicle.year].filter(Boolean).join(" · ");
  showRefineDialog(activeOperation?"A responder…":"Conversa sobre esta viatura","","loading");
}
function showTeachingFeedback(proposal,operation){
  if(!proposal||!["retail_estimate","margin"].includes(proposal.kind)||!Number.isFinite(Number(proposal.value))||Number(proposal.value)<=0)return;
  pendingTeachingFeedback={...proposal,value:Number(proposal.value),owner:operation.owner,analysisId:operation.analysisId};
  const label=proposal.kind==="margin"?"Margem pretendida":"A tua estimativa de revenda";
  q("teachingFeedbackText").textContent=label+": "+fmt(proposal.value)+". Confirmas este valor para a aprendizagem?";
  q("teachingFeedback").hidden=false;
}
function teachingReply(text,state="Resposta da IA",tone="success"){
  lastTeachingReply=text;
  addMsg("assistant",text);
  if(!q("refineDialog").classList.contains("hidden"))showRefineDialog(state,text,tone);
  q("teachingListenBtn").hidden=!window.speechSynthesis;
  speakTeachingReply();
}
async function sendTeachingMessage(raw,{voice=false}={}){
  const text=String(raw||"").trim();
  if(!text)return;
  if(text.length>3000){toast("A mensagem é demasiado longa. Divide-a em duas partes.");return;}
  if(activeOperation||voiceInput&&voiceInput.state!=="idle"){toast("Aguarda a resposta ou termina a gravação.");return;}
  if(!session||!currentVehicle||!currentAnalysisId){toast("Faz primeiro uma avaliação.");return;}
  if(voice)conversationUsesVoice=true;
  const confirmation=text.normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase().replace(/[.!?,]/g,"").trim();
  if(awaitingVehicleDetails&&pendingVehicleIdentity&&!currentHistoryRevision){
    const candidates=pendingVehicleIdentity.candidates;
    if(/^(sim|sim confirmo|confirmo|e esse|e este|e isso|esta certo|correto)$/.test(confirmation)){
      if(candidates.length===1){await confirmVehicleIdentity(candidates[0].vehicle);return;}
      showRefineDialog("Qual é o carro?","Diz-me a marca e o modelo, ou escolhe a identificação correta nos botões.","question");return;
    }
    const normalize=value=>String(value).normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase().replace(/[^a-z0-9]+/g," ").trim();
    const answer=normalize(text).replace(/^(?:sim\s+)?(?:confirmo que\s+)?e\s+(?:(?:um|uma|o|a)\s+)?/,"");
    const matches=candidates.filter(({vehicle})=>{
      const label=identityLabel(vehicle);
      return answer===normalize(label)||(vehicle.registration&&answer===normalize(label+" matrícula "+vehicle.registration));
    });
    // Only an exact identity reply may select a candidate. Extra details can
    // correct its plate, version, year or mileage and must be read by the AI.
    if(matches.length===1){await confirmVehicleIdentity(matches[0].vehicle);return;}
  }
  if(awaitingVehicleDetails&&!currentHistoryRevision){await refineEvaluation(text);return;}
  if(pendingTeachingFeedback&&pendingTeachingFeedback.analysisId===currentAnalysisId&&pendingTeachingFeedback.owner===session?.user?.id
    &&/^(sim|sim confirmo|sim confirma|confirmo|confirmar|podes guardar|guarda|guarda sim|e isso|esta certo)$/.test(confirmation)){
    await confirmTeachingFeedback(text);return;
  }
  const operation=beginOperation("conversation",currentAnalysisId);
  q("teachingInput").value=text;q("refineInput").value=text;
  q("teachingInput").disabled=true;q("refineInput").disabled=true;
  pendingTeachingFeedback=null;q("teachingFeedback").hidden=true;
  stopTeachingSpeech();openTeachingConversation();
  addMsg("user",text);appendRefineDialogMessage("user",text);
  q("refineInlineStatus").textContent="A conversar com a IA…";q("refineInlineStatus").classList.remove("hidden");
  try{
    await storeMessage("user",text,[],operation);assertOperation(operation);
    const data=await requestTeachingReply(text,operation);
    if(data.action==="refine"&&!currentHistoryRevision){
      finishOperation(operation);
      await refineEvaluation(text,{aiData:data,alreadyShown:true});return;
    }
    const row=await saveTeachingMemory(data,text,operation);
    assertOperation(operation);
    let reply=String(data.reply).trim();
    if(data.action==="refine"&&currentHistoryRevision)reply+="\n\nPara refazer os valores deste registo, abre uma nova avaliação.";
    if(row)reply+="\n\nOrientação guardada para este modelo e versão: “"+row.statement+"”";
    showTeachingFeedback(data.feedback_proposal,operation);
    if(pendingTeachingFeedback)reply+="\n\nConfirma o valor apresentado, ou diz-me o valor correto.";
    teachingReply(reply,row?"Orientação guardada":"Resposta da IA");
    await storeMessage("assistant",reply,row?[row]:[],operation);
    assertOperation(operation);
    q("teachingInput").value="";q("refineInput").value="";
    q("refineInlineStatus").textContent=row?"Orientação guardada. Podes continuar a conversa.":"A IA respondeu. Podes continuar a conversa.";
  }catch(error){
    if(activeOperation!==operation||operation.owner!==session?.user?.id)return;
    const message=error.name==="AbortError"?"A resposta demorou demasiado. A tua mensagem continua no campo; podes tentar novamente.":error.message||"Não foi possível concluir a conversa.";
    if(!q("refineDialog").classList.contains("hidden"))showRefineDialog("Não foi possível concluir",message,"error");
    q("refineInlineStatus").textContent=message;
  }finally{
    if(operation.owner===session?.user?.id){q("teachingInput").disabled=false;q("refineInput").disabled=false;}
    finishOperation(operation);
  }
}
async function confirmTeachingFeedback(confirmation="Confirmo o valor apresentado."){
  const proposal=pendingTeachingFeedback;
  if(activeOperation||!proposal||proposal.owner!==session?.user?.id||proposal.analysisId!==currentAnalysisId)return;
  const operation=beginOperation("learning",currentAnalysisId);
  try{
    const saved=await saveSupervisedFeedback(proposal.kind,proposal.value);
    assertOperation(operation);
    pendingTeachingFeedback=null;q("teachingFeedback").hidden=true;
    addMsg("user",confirmation);appendRefineDialogMessage("user",confirmation);
    await storeMessage("user",confirmation,[],operation);
    const reply=(proposal.kind==="margin"?"Margem de ":"Estimativa de revenda de ")+fmt(proposal.value)+". "+feedbackReceipt(saved);
    teachingReply(reply,"Aprendizagem guardada");
    await storeMessage("assistant",reply,[],operation);
    q("teachingInput").value="";q("refineInput").value="";
    q("learningSaveStatus").textContent=reply;
    q("refineInlineStatus").textContent=reply;
  }catch(error){
    if(activeOperation===operation)showRefineDialog("Não foi possível guardar",error.message,"error");
  }finally{finishOperation(operation);}
}
q("teachingFeedbackSave")?.addEventListener("click",()=>confirmTeachingFeedback());
q("teachingFeedbackCancel")?.addEventListener("click",()=>{
  pendingTeachingFeedback=null;q("teachingFeedback").hidden=true;
  q("teachingInput").value="";q("teachingInput").focus();
});
q("teachingUndoBtn")?.addEventListener("click",async()=>{
  const row=lastTeachingMemory;
  if(activeOperation||!row||row.owner!==session?.user?.id||row.analysisId!==currentAnalysisId)return;
  const operation=beginOperation("learning-undo",currentAnalysisId);
  try{
    const {data,error}=await db.from("cap_memory_rules").update({active:false,updated_at:new Date().toISOString()})
      .eq("id",row.id).eq("user_id",row.owner).select("id").single();
    assertOperation(operation);
    if(error||data?.id!==row.id)throw Error("Não foi possível desativar a orientação. Tenta novamente.");
    lastTeachingMemory=null;q("teachingUndoBtn").hidden=true;
    await loadMemories().catch(()=>{});await refreshMemoryCount().catch(()=>{});
    teachingReply("A última orientação desta conversa foi desativada.","Orientação desativada");
  }catch(error){if(activeOperation===operation)showRefineDialog("Não foi possível concluir",error.message,"error");}
  finally{finishOperation(operation);}
});

q("vehicleFollowupForm")?.addEventListener("submit",ev=>{
  ev.preventDefault();
  if(activeOperation){toast("Aguarda a análise que está em curso.");return}
  if(preparingImages){toast("Aguarda a preparação das fotografias.");return}
  const text=q("vehicleFollowupInput")?.value.trim()||"";
  const usedImages=new Set(lastAnalysisContext?.marketPayload?.image_data_urls||[]);
  const hasNewPhotos=selectedImages.some(image=>!usedImages.has(image.data));
  if(!text&&!hasNewPhotos){
    toast("Escreve os dados que souberes ou adiciona outra fotografia.");
    return;
  }
  q("refineInput").value=text||"Analisa também as novas fotografias anexadas e tenta confirmar os dados em falta da viatura.";
  q("refineForm").requestSubmit();
});

async function refineEvaluation(text,{aiData=null,alreadyShown=false,confirmedIdentity=null}={}){
  if(!text)return;
  if(activeOperation){toast("Aguarda a análise que está em curso.");return}
  if(preparingImages){toast("Aguarda a preparação das fotografias.");return}
  if(!session||!lastAnalysisContext||!currentVehicle){toast("Faz primeiro uma análise.");return}

  const wasVehicleFollowup=awaitingVehicleDetails;
  const wasIdentityQuestion=!!pendingVehicleIdentity;
  const operation=beginOperation("refine",currentAnalysisId);
  operation.dealSnapshot=captureDealSnapshot("refine",confirmedIdentity?(lastAnalysisContext.marketPayload?.mileage_input_km??null):null);
  clearIdentityQuestion();
  const button=q("refineBtn"),originalButtonText=button.textContent;
  q("refineInput").disabled=true;button.textContent="A analisar…";
  q("refineInlineStatus").textContent="A IA está a refazer a análise…";q("refineInlineStatus").classList.remove("hidden");
  showRefineDialog("A analisar…","","loading",false);
  if(!alreadyShown)appendRefineDialogMessage("user",text);
  appendRefineDialogMessage("assistant","A testar a tua indicação contra esta viatura e a concorrência profissional.");
  try{
    if(!alreadyShown){addMsg("user",text);await storeMessage("user",text,[],operation);}
    assertOperation(operation);
    const memories=relevantMemories(await loadMemories(),currentVehicle||{});
    assertOperation(operation);
    progress("A refinar com IA…","A testar a tua indicação sem a assumir como facto.");
    const history=[...(lastAnalysisContext.marketPayload?.refinement_history||[]),text].slice(-5);
    const payload={
      ...lastAnalysisContext.marketPayload,
      identity_confirmation_only:!!confirmedIdentity,
      mileage_input_km:confirmedIdentity?(lastAnalysisContext.marketPayload?.mileage_input_km??null):null,
      refinement_history:history,
      previous_subject:currentVehicle||null,
      previous_condition_report:currentMarketData?.market?.condition_report||null,
      previous_auction_context:currentMarketData?.market?.auction_context||null,
      dealer_memories:memories,
      image_data_urls:selectedImages.map(image=>image.data),
      registration_data:lastAnalysisContext.marketPayload?.registration_data||null
    };
    if(confirmedIdentity)payload.user_confirmed_identity=confirmedIdentity;
    else if(wasIdentityQuestion)delete payload.user_confirmed_identity;
    const market=await runMarketAnalysis(payload,operation);
    market.condition_overrides=currentMarketData?.market?.condition_overrides||{};
    assertOperation(operation);
    appendRefineDialogMessage("assistant","Pesquisa atualizada. A recalcular comparáveis, margem e teto…");

    const identityChanged=confirmedIdentity||market.subject?.identity_source==="user_confirmed"
      ||(globalThis.CommercialIdentity&&currentVehicle?.make&&market.subject?.make&&!globalThis.CommercialIdentity.sameModel(currentVehicle,market.subject));
    const subject=identityChanged?{...(market.subject||{})}:{...(currentVehicle||{})};
    if(!identityChanged)for(const [key,value] of Object.entries(market.subject||{})){
      if(value!==null&&value!==undefined&&value!=="")subject[key]=value;
    }
    // A null technical result must clear the range of the previous version.
    subject.ev_range=market.subject?.ev_range||null;
    const entry=lastAnalysisContext.entry,reader=lastAnalysisContext.reader;
    const missing=missingVehicleFields(subject,market);
    const blocking=blockingVehicleFields(missing);
    if(blocking.length){
      const nextPayload={...payload,previous_subject:subject,registration_data:market.registration_data||payload.registration_data||null};
      currentMarketData={market,reader,entry,sourceHost:lastAnalysisContext.sourceHost,marketPayload:nextPayload,allRules:memories};
      lastAnalysisContext=currentMarketData;
      currentVehicle=subject;
      renderNeedsVehicleInfo(subject,market,reader,currentMarketData.sourceHost,blocking);
      await updateAnalysis({
        vehicle:subject,reader,risks:market.risk_flags||[],
        error_message:"A aguardar confirmação da identidade: "+blocking.map(item=>item.key).join(", ")
      },operation.analysisId);
      q("refineInput").value="";
      if(q("vehicleFollowupInput"))q("vehicleFollowupInput").value="";
      toast("Ainda preciso de confirmar a identidade da viatura.");
      return;
    }

    progress("A recalcular a avaliação…","A atualizar mercado, venda e compra recomendada.");
    const result=evaluatePurchase({
      subject,comparables:Array.isArray(market.comparables)?market.comparables:[],source_url:lastAnalysisContext.url||null,
      current_purchase_price:typeof subject.price==="number"&&subject.price>0?subject.price:null,
      tax:{mode:subject.vat_deductible===true?"deductible":"gross",vat_rate:.23},
      source_context:sourceContextFor(lastAnalysisContext.url||null,market),
      ...conditionCostContext(market),costs:DEAL.costs,risk_flags:market.risk_flags||[],target_margin:DEAL.target_margin,minimum_margin:DEAL.minimum_margin
    });
    result.market.comment=market.market_comment||"";result.market.dealer_memories=memories;
    for(const rule of memories)result.warnings.push("Orientação considerada: "+rule.statement);
    appendRefineDialogMessage("assistant","Cálculo atualizado. A preparar a resposta final…");

    const nextPayload={...payload,previous_subject:subject,registration_data:market.registration_data||payload.registration_data||null};
    currentMarketData={market,reader,entry,sourceHost:lastAnalysisContext.sourceHost,marketPayload:nextPayload,allRules:memories};
    lastAnalysisContext=currentMarketData;
    renderResult(result,currentMarketData.sourceHost,market.risk_flags||[]);
    if(missing.length)showVehicleFollowup(subject,missing,{scroll:false});
    await persistCompletedAnalysis(operation.analysisId,result,market,reader,entry,nextPayload,"refinement");

    const refinementAI={learned:false,reply:wasVehicleFollowup?"":String(aiData?.reply||"")};
    q("refineInput").value="";q("teachingInput").value="";
    if(q("vehicleFollowupInput"))q("vehicleFollowupInput").value="";
    const reply=(result.purchase?.eligible
      ?"Análise refeita com evidência suficiente para o teto."
      :result.purchase?.provisionalEligible
        ?"Análise refeita com teto provisório; confirma a evidência antes de fechar a compra."
        :"Análise refeita; ainda não existe base suficiente para calcular um valor de compra.")
      +(refinementAI.learned?" A orientação ficou guardada como hipótese para pesquisas futuras.":"");
    const priceSummary=result.purchase?.effectiveCeiling!=null&&Number.isFinite(Number(result.purchase.effectiveCeiling))?"\n\nValor-alvo de compra: "+fmt(result.purchase.effectiveCeiling)+".":"";
    const visibleReply=(refinementAI.reply?refinementAI.reply+"\n\n":"")+reply+priceSummary;
    addMsg("assistant",visibleReply);await storeMessage("assistant",visibleReply);
    lastTeachingReply=visibleReply;q("teachingListenBtn").hidden=!window.speechSynthesis;
    speakTeachingReply();
    q("saveStatus").textContent="IA ativa";q("refineInlineStatus").textContent="Análise atualizada pela IA.";
    showRefineDialog("Análise atualizada",visibleReply,"success");
    toast(refinementAI.learned?"Análise refeita e orientação guardada.":"Análise refeita.");
  }catch(err){
    if(operation.cancelled||activeOperation!==operation)return;
    const message=marketRequestError({error:err?.code,message:String(err?.message||err)}).message;
    if(err.recoverable){showPendingResearch(operation,message);showRefineDialog("Pesquisa guardada",message,"loading");return}
    showAssessmentFailure(err,operation);
    addMsg("assistant","Não consegui refazer a análise: "+message);await storeMessage("assistant","Não consegui refazer a análise: "+message);
    q("refineInlineStatus").textContent="Não foi possível refazer a análise.";showRefineDialog("Não foi possível concluir",message,"error");
  }finally{
    if(activeOperation===operation){stopProgress();q("refineInput").disabled=false;button.textContent=originalButtonText;finishOperation(operation);}
  }
}

q("refineForm").addEventListener("submit",event=>{
  event.preventDefault();
  const text=q("refineInput").value.trim();
  if(awaitingVehicleDetails){refineEvaluation(text).catch(error=>toast(error.message));return;}
  sendTeachingMessage(text).catch(error=>toast(error.message));
});
q("teachingForm").addEventListener("submit",event=>{
  event.preventDefault();sendTeachingMessage(q("teachingInput").value.trim()).catch(error=>toast(error.message));
});
q("chatForm").addEventListener("submit",event=>{
  event.preventDefault();sendTeachingMessage(q("chatInput").value.trim()).catch(error=>toast(error.message));
});

async function applyAuctionLocationAnswer(vehicleLocation){
  if(activeOperation){toast("Aguarda a análise que está em curso.");return}
  if(!currentMarketData||!currentVehicle||!currentAnalysisId)return;
  auctionLocationOverride=vehicleLocation;
  const operation=beginOperation("auction-location",currentAnalysisId);
  try{
    const market=currentMarketData.market;
    const result=evaluatePurchase({
      subject:currentVehicle,
      comparables:Array.isArray(market.comparables)?market.comparables:[],
      source_url:currentMarketData.marketPayload?.url||null,
      current_purchase_price:typeof currentVehicle.price==="number"&&currentVehicle.price>0?currentVehicle.price:null,
      tax:{mode:currentVehicle.vat_deductible===true?"deductible":"gross",vat_rate:.23},
      source_context:sourceContextFor(currentMarketData.marketPayload?.url||null,market),
      ...conditionCostContext(market),costs:DEAL.costs,
      risk_flags:market.risk_flags||[],
      target_margin:DEAL.target_margin,
      minimum_margin:DEAL.minimum_margin
    });
    result.market.comment=market.market_comment||"";
    result.market.dealer_memories=relevantMemories(await loadMemories().catch(()=>[]),currentVehicle);
    renderResult(result,currentMarketData.sourceHost,market.risk_flags||[]);
    await persistCompletedAnalysis(currentAnalysisId,result,market,currentMarketData.reader,currentMarketData.entry,currentMarketData.marketPayload,"auction_location");
    toast(vehicleLocation==="PT"?"Confirmado: sem custo adicional de importação.":"Confirmado: acrescentados 1 200 € de importação.");
  }catch(error){
    auctionLocationOverride=null;
    toast(error.message);
  }finally{finishOperation(operation)}
}
q("auctionLocationPtBtn")?.addEventListener("click",()=>applyAuctionLocationAnswer("PT"));
q("auctionLocationForeignBtn")?.addEventListener("click",()=>applyAuctionLocationAnswer("foreign"));

function assessmentDescription(subject={}){
  return [subject.make,subject.model,subject.trim,subject.year,
    subject.first_registration?"1.ª matrícula "+subject.first_registration:null,
    subject.mileage_km!=null?subject.mileage_km+" km"+(subject.mileage_estimated?" (estimados)":""):null,
    subject.fuel,subject.power_cv?subject.power_cv+" cv":null,
    subject.price>0?subject.price+" EUR":null].filter(Boolean).join(" · ").slice(0,1500);
}
function assessmentSourceUrl(entry={}){
  try{const url=new URL(entry.sourceUrl);return ["http:","https:"].includes(url.protocol)?url.href:null;}catch{return null;}
}
function restoreAssessmentInput(result,entry={}){
  const subject=result.subject||{};
  const plate=String(subject.registration||"").trim();
  const validPlate=plate&&!/^photo:/i.test(plate)&&plate.length<=16;
  const url=assessmentSourceUrl(entry);
  q("vehicleUrl").value=validPlate?plate:url||assessmentDescription(subject);
  q("vehicleMileage").value=subject.mileage_km!=null&&!subject.mileage_estimated?String(subject.mileage_km):"";
  q("vehicleMargin").value=result.purchase?.marginMode==="manual"?String(result.purchase.targetMargin):"";
  window.dispatchEvent(new CustomEvent("autopro:input-restored",{detail:{mode:validPlate?"plate":url?"link":"voice"}}));
}
function reevaluationContext(){
  // Capture the evaluated inputs, not another vehicle's form values or preferences.
  const snapshot=currentHistoryRevision?currentMarketData.savedSnapshot:null;
  const previous=snapshot?.result||currentResult;
  const market=currentMarketData.market||{};
  const settings=snapshot?(snapshot.deal||{}):DEAL;
  const deal=mergeDeal({...settings,margin_policy_version:1,
    costs:settings.costs||previous.parameters?.costs,
    reconditioning:settings.reconditioning||previous.parameters?.reconditioning_settings,
    minimum_margin:previous.purchase.minimumMargin??settings.minimum_margin,
    risk_reserve:previous.purchase.riskReserve??settings.risk_reserve});
  const targetMargin=previous.purchase.marginMode==="manual"
    ?previous.purchase.targetMargin:previous.purchase.marginMode?null:previous.purchase.targetMargin??deal.target_margin;
  const acquisition=previous.parameters?.acquisition||previous.purchase.acquisition||{};
  const savedSource=previous.parameters?.source_context;
  const sourceContext=savedSource&&Object.keys(savedSource).length?savedSource:{
    is_auction:acquisition.isAuction??null,vehicle_location:acquisition.vehicleLocation||"unknown"};
  const subject=previous.subject;
  const conditionReport=market.condition_report||previous.condition_report||null;
  const conditionOverrides=market.condition_overrides||previous.parameters?.reconditioning_settings?.overrides||{};
  const auctionContext=market.auction_context||sourceContext;
  const entry=currentMarketData.entry||{};
  const payload={mode:"manual",url:null,description:assessmentDescription(subject),registration:subject.registration||null,
    previous_subject:subject,previous_condition_report:conditionReport,previous_auction_context:auctionContext,
    user_confirmed_identity:market.user_confirmed_identity||currentMarketData.marketPayload?.user_confirmed_identity||null,
    registration_data:market.registration_data||currentMarketData.marketPayload?.registration_data||null,
    dealer_memories:currentMarketData.allRules||[],image_data_urls:[],refinement_history:[],force_market_refresh:true};
  return JSON.parse(JSON.stringify({analysisId:currentAnalysisId,subject,deal,targetMargin,sourceContext,conditionReport,conditionOverrides,
    auctionContext,entry,reader:currentMarketData.reader||{},sourceHost:currentMarketData.sourceHost||"manual",payload,
    tax:previous.tax||{mode:subject.vat_deductible===true?"deductible":"gross",vatRate:.23},
    currentPrice:previous.purchase.currentPrice??subject.price??null}));
}
async function reevaluateCurrentAssessment({resumeJobId=null,context=null}={}){
  if(activeOperation){toast("Aguarda a análise que está em curso.");return;}
  if(!session||!context&&(!currentResult||!currentMarketData||!currentVehicle||!currentAnalysisId)){
    toast("Abre ou conclui uma avaliação primeiro.");return;
  }
  const saved=context||reevaluationContext();
  const operation=beginOperation("reevaluate",saved.analysisId);
  operation.dealSnapshot=captureDealSnapshot("reevaluate",saved.subject.mileage_estimated?null:saved.subject.mileage_km??null,saved);
  cancelElectricSpecsResearch({clearAttempts:true});
  if(resumeJobId&&saved.requestKey)operation.requestKey=saved.requestKey;
  saved.requestKey=operation.requestKey;
  operation.reevaluation=saved;
  if(resumeJobId){operation.jobId=resumeJobId;operation.resuming=true;rememberResearchCheckpoint(operation);}
  try{
    progress(resumeJobId?"A retomar a reavaliação…":"A reavaliar com os mesmos dados…",
      "Vou atualizar a pesquisa de mercado e manter a ficha, os quilómetros, a margem e os custos desta avaliação.");
    const market=resumeJobId?await pollMarketJob(resumeJobId,operation):await runMarketAnalysis(saved.payload,operation);
    assertOperation(operation);
    const subject={...saved.subject};
    if(!["national","imported"].includes(subject.origin)&&["national","imported"].includes(market.subject?.origin)){
      subject.origin=market.subject.origin;
      subject.origin_source=market.subject.origin_source;
    }
    market.subject=subject;
    market.condition_report=saved.conditionReport;
    market.condition_overrides=saved.conditionOverrides;
    market.auction_context=saved.auctionContext;
    const allRules=await loadMemories().catch(()=>[]);
    assertOperation(operation);
    const memories=relevantMemories(allRules,subject);
    const sourceUrl=assessmentSourceUrl(saved.entry);
    const result=evaluateBasePurchase({
      subject,analysis_id:saved.analysisId,comparables:Array.isArray(market.comparables)?market.comparables:[],
      source_url:sourceUrl,current_purchase_price:saved.currentPrice,
      tax:{mode:saved.tax.mode,vat_rate:saved.tax.vatRate??saved.tax.vat_rate??.23},
      source_context:saved.sourceContext,condition_report:saved.conditionReport,
      reconditioning_settings:{...saved.deal.reconditioning,overrides:saved.conditionOverrides},
      costs:saved.deal.costs,risk_reserve:saved.deal.risk_reserve,
      risk_flags:market.risk_flags||[],target_margin:saved.targetMargin,minimum_margin:saved.deal.minimum_margin,
      learning_rules:learningOwner===session?.user?.id?learningRulesCache:[]
    });
    result.market.comment=market.market_comment||"";
    result.market.dealer_memories=memories;
    for(const rule of memories)result.warnings.push("Orientação considerada: "+rule.statement);
    // The old result and saved revision remain intact until the new calculation succeeds.
    DEAL=saved.deal;
    clearSavedRevisionView();
    currentAnalysisId=saved.analysisId;
    const nextPayload={...saved.payload,url:sourceUrl,force_market_refresh:false,previous_subject:subject,
      registration_data:market.registration_data||saved.payload.registration_data||null};
    currentMarketData={market,reader:saved.reader,entry:saved.entry,sourceHost:saved.sourceHost,marketPayload:nextPayload,allRules};
    lastAnalysisContext=currentMarketData;
    setOperationBusy(true);
    restoreAssessmentInput(result,saved.entry);
    renderResult(result,saved.sourceHost,market.risk_flags||[]);
    q("pendingResearch")?.classList.add("hidden");pendingResearch=null;
    const persisted=await persistCompletedAnalysis(saved.analysisId,result,market,saved.reader,saved.entry,nextPayload,"reevaluation");
    toast(persisted?"Reavaliação concluída. A avaliação anterior continua no histórico.":"Reavaliação concluída. O histórico continua por guardar.");
  }catch(error){
    if(operation.cancelled||activeOperation!==operation)return;
    if(error.recoverable)showPendingResearch(operation,error.message);
    else showAssessmentFailure(error,operation);
  }finally{
    if(activeOperation===operation){stopProgress();finishOperation(operation);}
  }
}
q("reevaluateBtn")?.addEventListener("click",()=>reevaluateCurrentAssessment());

async function refreshMarketSnapshot(){
  if(activeOperation){toast("Aguarda a análise que está em curso.");return}
  if(!currentMarketData||!currentVehicle||!currentAnalysisId){toast("Faz primeiro uma avaliação.");return}
  const operation=beginOperation("market-refresh",currentAnalysisId);
  operation.dealSnapshot=captureDealSnapshot("market-refresh",currentVehicle.mileage_estimated?null:currentVehicle.mileage_km??null);
  try{
    progress("A atualizar o mercado…","A identidade da viatura fica fixa; vou apenas renovar os comparáveis.");
    const payload={
      ...currentMarketData.marketPayload,
      previous_subject:currentVehicle,
      previous_condition_report:currentMarketData?.market?.condition_report||null,
      previous_auction_context:currentMarketData?.market?.auction_context||null,
      registration_data:currentMarketData.market?.registration_data||currentMarketData.marketPayload?.registration_data||null,
      refinement_history:[],
      force_market_refresh:true
    };
    const market=await runMarketAnalysis(payload,operation);
    market.condition_overrides=currentMarketData?.market?.condition_overrides||{};
    assertOperation(operation);
    const subject={...currentVehicle,ev_range:market.subject?.ev_range||null};
    const memories=relevantMemories(await loadMemories().catch(()=>[]),subject);
    assertOperation(operation);
    const result=evaluatePurchase({
      subject,comparables:Array.isArray(market.comparables)?market.comparables:[],
      source_url:currentMarketData.marketPayload?.url||null,
      current_purchase_price:typeof subject.price==="number"&&subject.price>0?subject.price:null,
      tax:{mode:subject.vat_deductible===true?"deductible":"gross",vat_rate:.23},
      source_context:sourceContextFor(currentMarketData.marketPayload?.url||null,market),
      ...conditionCostContext(market),costs:DEAL.costs,risk_flags:market.risk_flags||[],target_margin:DEAL.target_margin,minimum_margin:DEAL.minimum_margin
    });
    result.market.comment=market.market_comment||"";
    result.market.dealer_memories=memories;
    for(const rule of memories)result.warnings.push("Orientação considerada: "+rule.statement);
    const nextPayload={...payload,force_market_refresh:false,previous_subject:subject,registration_data:market.registration_data||payload.registration_data||null};
    currentMarketData={...currentMarketData,market,marketPayload:nextPayload,allRules:memories};
    lastAnalysisContext=currentMarketData;
    renderResult(result,currentMarketData.sourceHost,market.risk_flags||[]);
    await persistCompletedAnalysis(currentAnalysisId,result,market,currentMarketData.reader,currentMarketData.entry,nextPayload,"market_refresh");
    toast(Number(result.market?.comparablesUsed)>0?"Amostra de mercado atualizada.":"Pesquisa concluída sem anúncios utilizáveis.");
  }catch(error){
    if(operation.cancelled||activeOperation!==operation)return;
    if(error.recoverable)showPendingResearch(operation,error.message);
    else showAssessmentFailure(error,operation);
  }finally{
    if(activeOperation===operation){stopProgress();finishOperation(operation);}
  }
}
q("refreshMarketBtn")?.addEventListener("click",()=>refreshMarketSnapshot());

q("assumptionsForm")?.addEventListener("submit",async ev=>{
  ev.preventDefault();
  if(activeOperation){toast("Aguarda a análise que está em curso.");return}
  const operation=beginOperation("recalculate",currentAnalysisId);
  try{
    DEAL=dealFromForm();
    await saveDealPreferences();
    syncDealForm();
    if(currentMarketData&&currentVehicle&&currentAnalysisId){
      const market=currentMarketData.market;
      const result=evaluatePurchase({
        subject:currentVehicle,comparables:Array.isArray(market.comparables)?market.comparables:[],
        source_url:currentMarketData.marketPayload?.url||null,
        current_purchase_price:typeof currentVehicle.price==="number"&&currentVehicle.price>0?currentVehicle.price:null,
        tax:{mode:currentVehicle.vat_deductible===true?"deductible":"gross",vat_rate:.23},
        source_context:sourceContextFor(currentMarketData.marketPayload?.url||null,market),
        ...conditionCostContext(market),costs:DEAL.costs,risk_flags:market.risk_flags||[],target_margin:DEAL.target_margin,minimum_margin:DEAL.minimum_margin
      });
      result.market.comment=market.market_comment||"";
      result.market.dealer_memories=relevantMemories(await loadMemories().catch(()=>[]),currentVehicle);
      renderResult(result,currentMarketData.sourceHost,market.risk_flags||[]);
      await persistCompletedAnalysis(currentAnalysisId,result,market,currentMarketData.reader,currentMarketData.entry,currentMarketData.marketPayload,"assumptions");
    }
    toast("Premissas guardadas e análise recalculada.");
  }catch(error){toast(error.message)}
  finally{finishOperation(operation)}
});

db.auth.onAuthStateChange((_event,data)=>{
  if(session?.user?.id!==data?.user?.id){
    cancelElectricSpecsResearch({clearAttempts:true});
    if(activeOperation){
      if(activeOperation.isAssessment&&!activeOperation.resultReady)rememberResearchCheckpoint(activeOperation);
      activeOperation.controller?.abort();activeOperation=null;setOperationBusy(false);
    }
    stopProgress();pendingResearch=null;q("pendingResearch")?.classList.add("hidden");
    cancelImagePreparation();imageGeneration++;
    learningRulesCache=[];learningOwner=null;
  }
  session=data;
  if(!data)showAuth();
});
// BFCache restoration is a reopen; ordinary tab/phone backgrounding is not.
window.addEventListener("pageshow",event=>{
  if(event.persisted&&!activeOperation){
    resetAnalysisView({announce:false,focus:false,scroll:false});
    closeHistory();
  }
});
boot();


