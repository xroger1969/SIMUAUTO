const test=require('node:test');
const assert=require('node:assert/strict');
const {generateKeyPair,SignJWT,jwtVerify}=require('jose');
const {createBridge,verificarEletriGO,projectData}=require('../api/eletrigo-spottd-bridge');
const issuer='https://oidc.vercel.com/xroger1969s-projects',audience='https://vercel.com/xroger1969s-projects';
const subject='owner:xroger1969s-projects:project:eletrigo-preview:environment:production';
const claims={owner:'xroger1969s-projects',owner_id:'team_gPJcQVuKibmU0w7ZUYl3T8mq',project:'eletrigo-preview',project_id:'prj_2CgkZyDNRFOpK7ao2PaSZ9HDrV4F',environment:'production'};
test('signed identity: only exact production project is trusted',async()=>{
 const {privateKey,publicKey}=await generateKeyPair('RS256');
 const other=await generateKeyPair('RS256');
 const opts={keysets:new Map([[issuer,publicKey]])};
 const token=async(p={},sub=subject,key=privateKey,expiration='5m')=>new SignJWT({...claims,...p}).setProtectedHeader({alg:'RS256'}).setIssuer(issuer).setAudience(audience).setSubject(sub).setIssuedAt().setExpirationTime(expiration).sign(key);
 assert.equal(await verificarEletriGO(await token(),opts),true);
 for(const p of [{environment:'preview'},{owner_id:'wrong'},{project_id:'wrong'},{project:'other'},{owner:'other'}])await assert.rejects(verificarEletriGO(await token(p),opts));
 await assert.rejects(verificarEletriGO(await token({},subject,other.privateKey),opts));
 await assert.rejects(verificarEletriGO(await token({},subject,privateKey,'-1m'),opts));
 await assert.rejects(verificarEletriGO(await token({},'wrong'),opts));
});
const env={VERCEL_ENV:'production',ELETRIGO_SPOTTD_BRIDGE_ENABLED:'1',SPOTTD_API_KEY:'fake-only',SPOTTD_API_BASE_URL:'https://prediction.infocarro.pt'};
function request(handler,{method='POST',auth='Bearer signed',body={plate:'AA-00-AA'}}={}){
 const res={headers:{},setHeader(k,v){this.headers[k]=v;},status(n){this.code=n;return this;},json(v){this.data=v;return this;}};
 return handler({method,headers:{authorization:auth,'content-type':'application/json'},body},res).then(()=>res);
}
test('disabled, anonymous, invalid or health requests never call the paid provider',async()=>{
 let calls=0;const options={env,authenticate:async token=>token==='signed',fetchImpl:async()=>{calls++;throw Error();}};
 const h=createBridge(options);
 assert.equal((await request(h,{auth:''})).code,401);
 assert.equal((await request(h,{auth:'Bearer wrong'})).code,403);
 assert.equal((await request(h,{body:{plate:'bad'}})).code,400);
 assert.equal((await request(h,{body:{health:true}})).data.available,true);
 assert.equal((await request(createBridge({...options,env:{...env,ELETRIGO_SPOTTD_BRIDGE_ENABLED:'0'}}))).code,503);
 assert.equal((await request(createBridge({...options,env:{...env,VERCEL_ENV:'preview'}}))).code,503);
 assert.equal(calls,0);
});
test('one request, fixed destination and strictly projected data',async()=>{
 let calls=0;
 const h=createBridge({env,authenticate:async()=>true,fetchImpl:async(url,opts)=>{
  calls++;assert.equal(url,'https://prediction.infocarro.pt/api/v1/registrations/AA-00-AA');
  assert.equal(opts.redirect,'error');assert.equal(opts.headers['X-API-Key'],'fake-only');assert.equal(opts.headers.authorization,undefined);
  return {status:200,ok:true,text:async()=>JSON.stringify({data:{license_plate:'AA-00-AA',make:'Renault',model:'ZOE',fuel:'ELETRICIDADE',engine_power:80,year_built:2021,vin:'PRIVATE',owner:'PRIVATE'}})};
 }});
 const r=await request(h);assert.equal(r.code,200);assert.equal(r.data.data.engine_power,80);
 assert.doesNotMatch(JSON.stringify(r.data),/PRIVATE|fake-only/);assert.equal(calls,1);
 assert.throws(()=>projectData({data:{license_plate:'ZZ-00-ZZ',make:'Renault',model:'ZOE'}},'AA00AA'));
});
