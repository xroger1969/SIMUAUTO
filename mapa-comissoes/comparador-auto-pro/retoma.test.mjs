/*
 * Comparador Auto Pro · Teste de regressão da margem ao retomar.
 * O cliente, o parser e o motor são os do repositório. O DOM, Supabase e
 * mercado são simulados. Todos os valores são fictícios. Não há rede.
 * Espera-se que o teto e a decisão de uma pesquisa retomada coincidam
 * com os obtidos sem interrupção para os mesmos dados de partida.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath,pathToFileURL } from 'node:url';
import { setImmediate as tick } from 'node:timers/promises';

const root = resolve(fileURLToPath(new URL(".",import.meta.url)));
const app = [resolve(root, 'mapa-comissoes/comparador-auto-pro'),
  resolve(root, 'comparador-auto-pro'), root]
  .find(path => existsSync(resolve(path, 'app-v2.js')));
assert.ok(app, 'Indica a raiz do projeto na variável SIMUAUTO_ROOT.');

// Interface mínima. Os eventos submit e click usam o código original.
function element() {
  const classes = new Set();
  const handlers = {};
  return {
    value: '', innerHTML: '', textContent: '', dataset: {}, children: [], handlers,
    get firstElementChild() { return element(); },
    style: { setProperty() {} },
    addEventListener(key, fn) { handlers[key] = fn; },
    removeEventListener() {}, focus() {}, scrollIntoView() {}, append() {},
    appendChild() {}, replaceChildren() {}, setAttribute() {}, removeAttribute() {},
    closest: () => null, querySelector: element, querySelectorAll: () => [],
    classList: {
      add(...items) { items.forEach(item => classes.add(item)); },
      remove(...items) { items.forEach(item => classes.delete(item)); },
      contains: key => classes.has(key),
      toggle(key, on) { if (on) classes.add(key); else classes.delete(key); }
    }
  };
}
const storage = () => {
  const values = new Map();
  return {
    setItem(key, value) { values.set(key, String(value)); },
    getItem: key => values.get(key) ?? null,
    removeItem(key) { values.delete(key); }
  };
};
const fields = {};
const el = id => (fields[id] ??= element());
globalThis.window = globalThis;
globalThis.document = Object.assign(element(), {
  getElementById: el, createElement: element, createTextNode: value => value
});
globalThis.localStorage = storage();
globalThis.sessionStorage = storage();
globalThis.addEventListener = globalThis.dispatchEvent = globalThis.removeEventListener = () => {};

// Só uma pesquisa em curso em cada ensaio. A memória não contém regras.
let run;
const db = {
  auth: {
    onAuthStateChange() {},
    async getSession() {
      return { data: { session: { user: {id:'simulado'}, access_token:'local' } } };
    }
  },
  schema: () => ({rpc: async () => ({data:{role:'admin', active:true}})}),
  from(table) {
    const query = new Proxy({}, {
      get(_, key) {
        if (key !== 'then') return () => query;
        return callback => {
          const data = table === 'cap_memory_rules' ? []
            : table === 'cap_jobs' ? [{id:run.job,analysis_id:run.id,context:{input_mode:'manual'}}]
            : table === 'cap_preferences' ? null
            : {id:run.id,source_url:'plate:AA00AA',source_domain:'matricula.co.pt'};
          return callback({data, count:0});
        };
      }
    });
    return query;
  },
  async rpc() { return {error:null}; }
};
globalThis.supabase = {createClient: () => db};
const vehicle = {make:'Fiat', model:'500', trim:'Hybrid', year:2022, fuel:'hybrid',
  engine_cc:1000, power_cv:70, mileage_km:37000};
const market = {
  subject: {...vehicle, registration:'AA-00-AA', price:21500},
  comparables: [-1,0,1].map(i => ({
    ...vehicle, mileage_km:37000 + i*5000, price:25000 + i*900,
    url:'https://example.test/viatura/' + i, seller_type:'professional',
    country:'PT', price_basis:'gross', availability:'available',
    evidence:{verified:true, source_url_verified:true,price_verified:true,price_check:"match", observed_at:new Date().toISOString()}
  }))
};

globalThis.fetch = async (url, options) => {
  assert.ok(url.startsWith('/api/comparador-market'), 'Só se admite a API local simulada.');
  if (options.method === 'POST') {
    run.posts.push(JSON.parse(options.body));
    return Response.json({status:'queued', job_id:run.job}, {status:202});
  }
  run.polls++;
  if (run.interrupted && run.polls === 1) {
    return Response.json({error:'unauthorized'}, {status:401});
  }
  return Response.json({...market, job_id:run.job});
};
for (const file of ['commercial-identity.js', 'electric-range.js', 'app-v2.js']) {
  await import(pathToFileURL(resolve(app, file)).href);
}
await tick();

let serial = 0;
async function assess(marginOnResume = null) {
  serial++;
  run = {id:'analysis-'+serial, job:'job-'+serial, posts:[], polls:0,
    interrupted:marginOnResume !== null};
  el('clearAssessmentBtn').handlers.click({announce:false,focus:false,scroll:false});
  el('vehicleUrl').value='aa00aa';
  el('vehicleMileage').value='37000';
  el('vehicleMargin').value='4100';
  await el('analyzeForm').handlers.submit({preventDefault(){}});
  assert.equal(run.posts[0].registration, 'AA-00-AA');
  assert.equal(run.posts[0].mileage_input_km, 37000);
  if (run.interrupted) {
    assert.equal(el('pendingResearch').classList.contains('hidden'),false);
    assert.equal(globalThis.AutoProAssessment,null);
    // Representa o campo vazio após reabrir, ou o preenchimento de outro valor.
    el('vehicleMargin').value = marginOnResume;
    await el('resumeResearchBtn').handlers.click();
  }
  assert.equal(run.posts.length, 1, 'Retomar não deve iniciar uma segunda pesquisa.');
  assert.equal(run.polls, run.interrupted ? 2 : 1);
  const assessment=globalThis.AutoProAssessment;
  assert.ok(assessment?.purchase?.eligible, 'A amostra simulada deve suportar uma decisão.');
  return {
    revenda:assessment.market.saleLikely, margem:assessment.purchase.targetMargin,
    teto:assessment.purchase.effectiveCeiling, sinal:el('purchaseSignal').textContent
  };
}

let baseline;
test('Controlo sem interrupção e margem de 4 100 €', async () => {
  baseline = await assess();
  assert.equal(baseline.margem, 4100);
  assert.equal(baseline.teto, baseline.revenda - 4100);
  assert.equal(baseline.sinal, 'Risco');
});
for (const [description, value] of [
  ['campo original mantido','4100'], ['campo vazio',''], ['campo alterado para 1 900 €','1900']
]) {
  test('Retoma deve manter os parâmetros originais · '+description, async () => {
    const result = await assess(value);
    assert.deepEqual(result,baseline);
  });
}
