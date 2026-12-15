const test=require("node:test");
const assert=require("node:assert/strict");
const {readFileSync}=require("node:fs");
const {join}=require("node:path");
const {JSDOM}=require("./db-runtime/node_modules/jsdom");
const root=join(__dirname,"../comparador-auto-pro");
const app=readFileSync(join(root,"app-v2.js"),"utf8");
const html=readFileSync(join(root,"index.html"),"utf8");
const original={purchase:{marginMode:"automatic",targetMargin:3500},market:{saleBaseline:18000,saleLikely:18000,learning:{
  confirmedSales:0,retailSamples:0,tradeSamples:0,marginSamples:0,bidSamples:0
}}};
function session(){
  const dom=new JSDOM(html,{runScripts:"outside-only"}),w=dom.window;
  w.eval(`
    const session={user:{id:"owner"}}, q=id=>document.getElementById(id);
    const fmt=n=>n+" €";
    let lastLearningRecord=null,learningRulesCache=[],learningOwner="owner",currentAnalysisId="a";
    ${app.slice(app.indexOf("function learningBreakdown("),app.indexOf("async function saveSupervisedFeedback("))}
    globalThis.ui={q,render:renderLearning,receipt:feedbackReceipt,set:(id,rules)=>{currentAnalysisId=id;learningRulesCache=rules;}};
  `);
  return {...w.ui,close:()=>w.close()};
}
test("a revisão mostra o ajuste efetivo da revenda e distingue estimativas de vendas",()=>{
  const ui=session(),result=structuredClone(original);
  try{
    result.market.saleLikely=17500;
    Object.assign(result.market.learning,{saleAdjustmentPct:-.04,retailSamples:3,confirmedSales:1,tradeSamples:2,bidSamples:1});
    const unchanged=structuredClone(result);
    ui.render(result);
    const text=ui.q("learningSummary").textContent;
    assert.match(text,/1 venda concluída e 2 estimativas/);
    assert.match(text,/−500 €/);
    assert.match(text,/2 compras ou adjudicações válidas · falta 1/);
    assert.match(text,/1 licitação apenas para consulta/);
    assert.deepEqual(result,unchanged);
    result.market.saleLikely=18000;
    ui.render(result);
    assert.match(ui.q("learningSummary").textContent,/Revenda sem ajuste/);
    assert.match(ui.q("learningCaption").textContent,/Sem ajuste aprendido/);
  }finally{ui.close();}
});
test("uma revisão sem dados de aprendizagem não assume zero exemplos nem uma margem automática",()=>{
  const ui=session();
  try{
    ui.render({market:{},purchase:{targetMargin:4000}});
    const text=ui.q("learningSummary").textContent;
    assert.match(text,/não inclui o detalhe/);
    assert.doesNotMatch(text,/automática|faltam/);
    assert.equal(ui.q("learningCaption").textContent,"");
  }finally{ui.close();}
});
test("a compra sem despesas confirmadas explica como completar o registo e a mudança de viatura limpa o formulário",()=>{
  const ui=session();
  try{
    const row={id:"saved",analysis_id:"a",scope:{fuel:"diesel",mileage_km:37000,year:2022},
      effect:{kind:"purchase",mode:"supervised",value:15000,baseline_sale:21000,price_basis:"gross",fees_confirmed:false}};
    ui.set("a",[row]);ui.q("learningKind").value="purchase";ui.render(original);
    assert.match(ui.receipt(row),/Confirma o preço bruto/);
    assert.equal(ui.q("learningFeesLabel").style.display,"");
    assert.equal(ui.q("learningValue").value,"15000");
    assert.equal(ui.q("learningUndoBtn").hidden,false);
    ui.set("b",[row]);ui.render(original);
    assert.equal(ui.q("learningValue").value,"");
    assert.equal(ui.q("learningUndoBtn").hidden,true);
    ui.q("learningKind").value="retail_sale";ui.render(original);
    assert.equal(ui.q("learningFeesLabel").style.display,"none");
    row.scope.mileage_estimated=true;
    assert.match(ui.receipt(row),/quilómetros reais/);
  }finally{ui.close();}
});
