const test=require("node:test");
const assert=require("node:assert/strict");
const {corroboratePrices}=require("../lib/price-evidence");
const sv="https://www.standvirtual.com/carros/anuncio/fiat-500-IDtest.html";
const pp="https://www.piscapisca.pt/carros/usados/fiat-500/abc12";
const olx="https://www.olx.pt/d/anuncio/fiat-500-IDtest.html";
function ad(url=sv,fields={}){
  return {url,price:12990,country:"PT",seller_type:"professional",price_basis:"gross",availability:"available",
    evidence:{verified:true,source_url_verified:true},...fields};
}
const offer=fields=>({"@type":"Offer",price:"12990.00",priceCurrency:"EUR",availability:"https://schema.org/InStock",...fields});
const car=fields=>({"@type":"Car",offers:offer(fields)});
const script=data=>'<script type="application/ld+json">'+JSON.stringify(data)+'</script>';
function response(url,html){
  return {url,ok:true,status:200,headers:new Headers({"content-type":"text/html; charset=utf-8"}),text:async()=>html};
}

test("preços em euros de anúncios individuais, sem redirecionamentos nem parâmetros",async()=>{
  const urls=[sv,pp,olx];
  const inputs=urls.map(s=>ad(s.replace("www.","")+"?utm_source=feed#abc"));
  const original=structuredClone(inputs),calls=[];
  const data=[car(),{"@graph":[{"@type":"WebPage",mainEntity:car()}]},[{"@type":"Product",offers:[offer({price:12990})]}]];
  const output=await corroboratePrices(inputs,{fetchImpl:async(url,settings)=>{
    calls.push({url,settings});return response(url,script(data[urls.indexOf(url)]));
  }});
  assert.deepEqual(inputs,original);
  assert.deepEqual(calls.map(c=>c.url),urls);
  for(const call of calls){
    assert.equal(call.settings.maxRedirects,0);
    assert.ok(call.settings.timeout>0&&call.settings.timeout<=3000);
    assert.ok(call.settings.maxBytes<=1500000);
  }
  for(const c of output){
    assert.equal(c.evidence.price_verified,true);assert.equal(c.evidence.price_check,"match");
    assert.equal(c.evidence.price_observed_eur,12990);
    assert.ok(Date.parse(c.evidence.price_checked_at));
  }
});

test("um endereço é lido uma vez e cada preço a pronto é conferido em separado",async()=>{
  const rows=[ad(sv,{price:11900}),ad(sv,{price_conditioned:true,cash_price:12990,price:11900}),
    ad(sv,{price_conditioned:true,cash_price:null})];
  let calls=0;
  const output=await corroboratePrices(rows,{fetchImpl:async url=>{calls++;return response(url,script(car()));}});
  assert.equal(calls,1);
  assert.deepEqual(output.map(c=>c.evidence.price_check),["conflict","match","unchecked"]);
  assert.equal(output[0].evidence.price_observed_eur,12990);
  assert.equal(output[0].evidence.price_verified,false);
  assert.equal(output[0].price,11900);
});

test("o leitor ignora domínios, rotas e fontes sem confirmação",async()=>{
  const rows=[sv.replace("www.","stock."),sv.replace(".com",".com.example"),sv.replace("https:","http:"),
    sv.replace("www.","x:y@www."),sv.replace("com/","com:8888/"),"https://www.olx.pt/login",
    pp.replace("carros/usados","login"),sv.replace("fiat","%2fother")].map(s=>ad(s));
  rows.push(ad(sv,{evidence:{source_url_verified:false,price_verified:true,price_observed_eur:12990}}),
    ad(sv,{country:"foreign"}),ad(sv,{availability:"sold"}),ad(sv,{seller_type:"private"}),ad(sv,{price_basis:"unknown"}));
  let calls=0;
  const output=await corroboratePrices(rows,{fetchImpl:async()=>{calls++;throw Error("unexpected");}});
  assert.equal(calls,0);
  for(const c of output){
    assert.equal(c.evidence.price_check,"unchecked");assert.equal(c.evidence.price_verified,false);
    assert.equal(c.evidence.price_observed_eur,undefined);
  }
});

test("não valida preços alternativos, vendas indisponíveis nem links de outras ofertas",async()=>{
  const cases=[
    ["<p>12990 €</p>"+script({"@type":"ItemList",itemListElement:[car()]}),"unavailable"],
    [script({...car(),url:olx}),"unavailable"],[script(car({url:olx})),"unavailable"],
    [script(car({priceCurrency:"USD"})),"unavailable"],[script(car({price:"12.990"})),"unavailable"],
    [script(car({priceSpecification:{price:15000}})),"unavailable"],
    [script(car({availability:"https://schema.org/SoldOut"})),"conflict"],
    [script(car({price:9900}))+script(car()),"conflict"],
    [script(car({price:12990.01})),"conflict"],
    [script(car({priceValidUntil:"2000-01-01"})),"unavailable"],
    [script(car({valueAddedTaxIncluded:false})),"unavailable"]
  ];
  for(const [html,state] of cases){
    const [row]=await corroboratePrices([ad()],{fetchImpl:async url=>response(url,html)});
    assert.equal(row.evidence.price_verified,false);assert.equal(row.evidence.price_check,state,html);
  }
});

test("bloqueio, redirecionamento, erro de rede e excesso de tamanho deixam o preço por confirmar",async()=>{
  const html=script(car());
  for(const fetchImpl of [async()=>{throw Error("offline");},async()=>response(pp,html),
    async()=>({...response(sv,html),status:302}),async()=>({...response(sv,html),status:403}),
    async()=>response(sv,html+" ".repeat(1500001))]){
    const [row]=await corroboratePrices([ad()],{fetchImpl});
    assert.equal(row.evidence.price_check,"unavailable");assert.equal(row.evidence.price_verified,false);
  }
});
test("limita a seis páginas, três pedidos paralelos e um prazo comum",async()=>{
  let calls=0,n=0,max=0;
  const rows=Array.from({length:10},(_,i)=>ad(sv.replace("IDtest","ID"+i)));
  const result=await corroboratePrices(rows,{fetchImpl:async url=>{
    calls++;max=Math.max(max,++n);await new Promise(r=>setImmediate(r));n--;
    return response(url,script(car()));
  }});
  assert.equal(calls,6);assert.ok(max<=3);
  assert.equal(result.filter(c=>c.evidence.price_verified).length,6);
  assert.equal(result.filter(c=>c.evidence.price_check==="unchecked").length,4);
  const gates=[];
  const [timed]=await corroboratePrices([ad()],{timeoutMs:15,fetchImpl:url=>new Promise(r=>gates.push(()=>r(response(url,script(car())))))});
  assert.equal(timed.evidence.price_check,"unavailable");
  for(const release of gates)release();
  await new Promise(r=>setImmediate(r));
  assert.equal(timed.evidence.price_verified,false);
});

test("preço principal Open Graph exige URL do anúncio, EUR e acordo com JSON-LD",async()=>{
  const details='<meta content="12990.00" property="product:price:amount"><meta property="product:price:currency" content="EUR">';
  const html='<head><meta property="og:url" content="'+sv+'">'+details+'</head>';
  for(const [doc,state] of [[details,"unavailable"],[html,"match"],[html+script(car()),"match"],
    [html+script(car({price:13500})),"conflict"],[html.replace(sv,olx),"conflict"],
    [html.replace("EUR","GBP"),"unavailable"]]){
    const [row]=await corroboratePrices([ad()],{fetchImpl:async url=>response(url,doc)});
    assert.equal(row.evidence.price_check,state,doc);
  }
});
