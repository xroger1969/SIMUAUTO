// Isolated server-to-server route. Never return the Spottd key or the OIDC token.
const {createRemoteJWKSet,jwtVerify,decodeJwt}=require('jose');
const {normalizeRegistration,displayRegistration,parseSpottdData,spottdEndpoint}=require('../lib/registration');
const team='xroger1969s-projects',teamId='team_gPJcQVuKibmU0w7ZUYl3T8mq';
const project='eletrigo-preview',projectId='prj_2CgkZyDNRFOpK7ao2PaSZ9HDrV4F';
const audience='https://vercel.com/'+team,subject='owner:'+team+':project:'+project+':environment:production';
const issuers=['https://oidc.vercel.com/'+team,'https://oidc.vercel.com'];
const keys=new Map(issuers.map(issuer=>[issuer,createRemoteJWKSet(new URL(issuer+'/.well-known/jwks'),{timeoutDuration:3000})]));
const origin='https://prediction.infocarro.pt';
const fail=(status,message)=>Object.assign(new Error(message),{status});

async function verificarEletriGO(token,{verify=jwtVerify,decode=decodeJwt,keysets=keys}={}){
 if(typeof token!=='string'||token.length>8192||!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token))throw fail(401,'Acesso reservado.');
 const issuer=decode(token)?.iss;
 if(!issuers.includes(issuer))throw fail(401,'Acesso reservado.');
 const {payload:p}=await verify(token,keysets.get(issuer),{issuer,audience,subject,algorithms:['RS256'],requiredClaims:['exp','iat','iss','aud','sub'],clockTolerance:5});
 if(p.iss!==issuer||p.aud!==audience||p.sub!==subject||p.owner!==team||p.owner_id!==teamId||p.project!==project||p.project_id!==projectId||p.environment!=='production')throw fail(403,'Acesso reservado.');
 return true;
}
function safeText(value,max=100){
 if(typeof value!=='string')return null;
 const s=value.trim().normalize('NFC');
 return s&&s.length<=max&&!/[<>\p{Cc}@]|:\/\/|\b(?:\d[ .-]?){9,}\b/u.test(s)?s:null;
}
function number(v,min,max,integer=false){return typeof v==='number'&&Number.isFinite(v)&&v>=min&&v<=max&&(!integer||Number.isInteger(v))?v:null;}
function technicalText(value){
 const text=safeText(value,80);
 return text&&!/^(?:\?|[-–—]+|0|n\/?a|unknown|null|undefined|desconhecid[oa]|indispon[ií]vel|por confirmar)$/i.test(text)?text:null;
}
function technicalNumber(raw,parsed,min,max,integer=false){
 const value=typeof raw==='string'&&/^\d+(?:[.,]\d+)?$/.test(raw.trim())?Number(raw.trim().replace(',','.')):raw;
 // Reject numbers obtained by stripping unexpected text or rounding an integer field.
 return value===parsed?number(value,min,max,integer):null;
}
function registrationMonth(value){
 if(typeof value!=='string')return null;
 const monthFirst=/^(0[1-9]|1[0-2])\/(\d{4})$/.exec(value);
 if(monthFirst&&monthFirst[2]!=='0000')return monthFirst[2]+'-'+monthFirst[1];
 const match=/^(\d{4})-(0[1-9]|1[0-2])(?:-(0[1-9]|[12]\d|3[01]))?$/.exec(value);
 if(!match||match[1]==='0000')return null;
 const day=match[3];
 if(day&&new Date(value+'T00:00:00Z').getUTCDate()!==Number(day))return null;
 return value.slice(0,7);
}
function projectData(payload,plate){
 const data=payload?.data;
 if(data?.license_plate&&normalizeRegistration(data.license_plate)!==plate)throw fail(502,'Resposta incompatível.');
 const p=parseSpottdData(payload,plate);
 const make=safeText(p.make,60),model=safeText(p.model);
 if(!make||!model)throw fail(502,'Resposta incompleta.');
 return {data:{
  license_plate:displayRegistration(plate),
  make,
  model,
  commercial_model:safeText(p.commercial_model),
  version:safeText(p.trim),
  year_built:number(p.year,1950,new Date().getFullYear()+1,true),
  registration_date:registrationMonth(p.registration_date_pt),
  fuel:safeText(p.fuel,80),
  engine_power:number(p.power_kw,0.01,2000),
  engine_displacement:number(p.engine_cc,1,20000,true),
  origin:p.origin==='national'?'national':p.origin==='imported'?'imported':null,
  colour:technicalText(p.color),
  seats:technicalNumber(data.seats,p.seats,1,29,true),
  body_type:technicalText(p.body_type),
  weight:technicalNumber(data.weight,p.weight_kg,1,100000,true),
  co2:technicalNumber(data.co2,p.co2_g_km,0,2000)
 }};
}
async function bodyOf(req){
 if(!/^application\/json(?:\s*;|$)/i.test(req.headers?.['content-type']||''))throw fail(415,'Pedido inválido.');
 if(Number(req.headers?.['content-length']||0)>256)throw fail(413,'Pedido demasiado grande.');
 let body=req.body;
 if(body===undefined&&typeof req[Symbol.asyncIterator]==='function'){
  const chunks=[];let n=0;
  for await(const part of req){const bytes=Buffer.from(part);n+=bytes.length;if(n>256)throw fail(413,'Pedido demasiado grande.');chunks.push(bytes);}
  body=Buffer.concat(chunks).toString('utf8');
 }
 if(Buffer.isBuffer(body))body=body.toString('utf8');
 if(typeof body==='string'){if(Buffer.byteLength(body)>256)throw fail(413,'Pedido demasiado grande.');try{body=JSON.parse(body);}catch{throw fail(400,'Pedido inválido.');}}
 if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length!==1)throw fail(400,'Pedido inválido.');
 if(body.health===true)return {health:true};
 if(typeof body.plate!=='string'||body.plate.length>24||!/^[A-Za-z0-9 .-]+$/.test(body.plate))throw fail(400,'Matrícula inválida.');
 const plate=normalizeRegistration(body.plate);
 if(!plate)throw fail(400,'Matrícula inválida.');
 return {plate};
}
function createBridge({env=process.env,authenticate=verificarEletriGO,fetchImpl=fetch}={}){
 return async function(req,res){
  res.setHeader('Cache-Control','private, no-store');res.setHeader('Vercel-CDN-Cache-Control','no-store');res.setHeader('X-Robots-Tag','noindex');res.setHeader('X-Content-Type-Options','nosniff');
  const reply=(status,data)=>res.status(status).json(data);
  if(req.method!=='POST'){res.setHeader('Allow','POST');return reply(405,{error:'Método não permitido.'});}
  try{
   const auth=req.headers?.authorization;
   if(typeof auth!=='string'||!auth.startsWith('Bearer '))return reply(401,{error:'Acesso reservado.'});
   try{if(await authenticate(auth.slice(7))!==true)throw Error();}catch{return reply(403,{error:'Acesso reservado.'});}
   if(env.VERCEL_ENV!=='production'||env.ELETRIGO_SPOTTD_BRIDGE_ENABLED!=='1'||typeof env.SPOTTD_API_KEY!=='string'||!env.SPOTTD_API_KEY.trim())return reply(503,{error:'Consulta indisponível.'});
   const configured=new URL(env.SPOTTD_API_BASE_URL||origin);
   if(configured.origin!==origin||configured.pathname!=='/'||configured.username||configured.password||configured.search||configured.hash)return reply(503,{error:'Consulta indisponível.'});
   const input=await bodyOf(req);
   if(input.health)return reply(200,{available:true});
   const response=await fetchImpl(spottdEndpoint(origin,input.plate),{
    method:'GET',headers:{accept:'application/json','X-API-Key':env.SPOTTD_API_KEY.trim()},redirect:'error',signal:AbortSignal.timeout(12000)
   });
   if(response.status===404)return reply(404,{error:'Matrícula não encontrada.'});
   if(!response.ok)return reply(503,{error:'Consulta indisponível.'});
   const raw=await response.text();
   if(raw.length>64000)return reply(502,{error:'Resposta inválida.'});
   return reply(200,projectData(JSON.parse(raw),input.plate));
  }catch(e){return reply([400,413,415].includes(e?.status)?e.status:503,{error:'Não foi possível concluir a consulta.'});}
 };
}
module.exports=createBridge();
module.exports.createBridge=createBridge;
module.exports.verificarEletriGO=verificarEletriGO;
module.exports.projectData=projectData;
