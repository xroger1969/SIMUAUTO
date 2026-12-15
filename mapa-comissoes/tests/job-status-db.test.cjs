const test=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const {PGlite}=require('./db-runtime/node_modules/@electric-sql/pglite');

const migration=readFileSync(join(__dirname,'../database/20261215_cap_job_status.sql'),'utf8');
const owner='11111111-1111-4111-8111-111111111111';
const other='22222222-2222-4222-8222-222222222222';
const setup=`
  create role anon nologin;
  create role authenticated nologin;
  create role service_role nologin;
  create schema auth;
  create function auth.uid() returns uuid language sql stable as $$
    select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid;
  $$;
  grant usage on schema auth,public to authenticated;
  create table public.cap_analyses(
    id uuid primary key default gen_random_uuid(),user_id uuid not null default auth.uid(),
    status text not null default 'queued' constraint cap_analyses_status_check
      check (status in ('queued','reading','searching','valuing','done','failed','needs_auth')),
    market jsonb not null default '{}',purchase jsonb not null default '{}',snapshot jsonb not null default '{}',
    error_message text,updated_at timestamptz not null default now()
  );
  create table public.cap_jobs(
    id uuid primary key default gen_random_uuid(),user_id uuid not null default auth.uid(),
    analysis_id uuid not null references public.cap_analyses(id),status text not null default 'starting',
    context jsonb not null default '{}',result jsonb,error_message text,created_at timestamptz not null default now()
  );
  create table public.cap_revisions(
    id uuid primary key default gen_random_uuid(),user_id uuid not null default auth.uid(),
    analysis_id uuid not null references public.cap_analyses(id),snapshot jsonb not null
  );
  alter table public.cap_analyses enable row level security;
  create policy cap_analyses_own_rows on public.cap_analyses for all to authenticated
    using (user_id=(select auth.uid())) with check (user_id=(select auth.uid()));
  ${['cap_jobs','cap_revisions'].map(table=>`
    alter table public.${table} enable row level security;
    create policy ${table}_owner on public.${table} for all to authenticated
      using (user_id=(select auth.uid())) with check (
        user_id=(select auth.uid()) and exists (
          select 1 from public.cap_analyses a where a.id=analysis_id and a.user_id=(select auth.uid())
        )
      );`).join('')}
  grant select,insert,update on public.cap_jobs,public.cap_analyses to authenticated;
  grant select,insert on public.cap_revisions to authenticated;
`;

test('job migration closes only new terminal jobs for unsaved, owned assessments',async t=>{
  const db=new PGlite();
  t.after(()=>db.close());
  await db.exec(setup);
  const one=async(sql,args=[])=>(await db.query(sql,args)).rows[0];
  const signIn=async user=>db.exec(`set role authenticated; select set_config('request.jwt.claim.sub','${user}',false);`);
  const make=async(status='searching')=>(await one('insert into public.cap_analyses(status) values ($1) returning id',[status])).id;
  const job=async(id,status='queued',age=0,context={},result=null)=>(await one(`
    insert into public.cap_jobs(analysis_id,status,created_at,context,result)
    values ($1,$2,'2026-12-15 10:00:00+00'::timestamptz-$3::interval,$4,$5) returning id`,
    [id,status,age+' seconds',context,result])).id;
  const close=(id,status='cancelled')=>one(`
    update public.cap_jobs set status=$2,error_message='private provider message' where id=$1 returning status`,[id,status]);
  const read=id=>one('select * from public.cap_analyses where id=$1',[id]);
  await signIn(owner);
  const historical=await make(),stopped=await job(historical,'cancelled');
  const before=await read(historical);
  await db.exec('reset role;');
  await db.exec(migration);
  await db.exec(migration);
  const attrs=await one(`select prosecdef,proconfig,
    has_function_privilege('authenticated',oid,'execute') as callable
    from pg_proc where oid='public.cap_sync_terminal_job()'::regprocedure`);
  assert.equal(attrs.prosecdef,false);
  assert.deepEqual(attrs.proconfig,['search_path=""']);
  assert.equal(attrs.callable,false);
  await signIn(owner);
  assert.deepEqual(await read(historical),before);
  await close(stopped);
  assert.deepEqual(await read(historical),before);
  await assert.rejects(make('invented'),/cap_analyses_status_check/);

  await t.test('active to terminal changes are atomic, idempotent and do not copy private error details',async()=>{
    for(const [from,to] of [['queued','cancelled'],['in_progress','failed'],['starting','cancelled']]){
      const a=await make(),j=await job(a,from);
      await db.exec('begin;');
      await close(j,to);
      assert.equal((await read(a)).status,to);
      await db.exec('rollback;');
      assert.equal((await read(a)).status,'searching');
      await close(j,to);
      const ended=await read(a);
      assert.equal(ended.status,to);
      assert.doesNotMatch(ended.error_message,/private provider/);
      await close(j,to);
      assert.deepEqual(await read(a),ended);
    }
    const a=await make('reading');
    await job(a,'cancelled');
    assert.equal((await read(a)).status,'cancelled');
    const b=await make('valuing');
    await close(await job(b),'completed');
    assert.equal((await read(b)).status,'valuing');
  });

  await t.test('late, tied or competing requests cannot end a different search',async()=>{
    for(const [status,age] of [['completed',-1],['failed',-1],['queued',1],['in_progress',1],['starting',1],['completed',0]]){
      const a=await make(),j=await job(a);
      await job(a,status,age);
      await close(j);
      assert.equal((await read(a)).status,'searching',status+' / '+age);
    }
    const a=await make(),older=await job(a,'queued',10),latest=await job(a);
    await close(older,'failed');
    assert.equal((await read(a)).status,'searching');
    await close(latest);
    assert.equal((await read(a)).status,'cancelled');
  });

  await t.test('prior results, revisions, refreshes and non-pending assessments are preserved',async()=>{
    for(const status of ['done','failed','needs_auth','cancelled']){
      const a=await make(status),before=await read(a);
      await close(await job(a));
      assert.deepEqual(await read(a),before);
    }
    for(const field of ['purchase','market','snapshot']){
      const a=await make();
      await db.query(`update public.cap_analyses set ${field}='{"amount":12400}' where id=$1`,[a]);
      const before=await read(a);
      await close(await job(a),'failed');
      assert.deepEqual(await read(a),before);
    }
    const a=await make(),b=await make(),c=await make(),d=await make();
    await db.query("insert into public.cap_revisions(analysis_id,snapshot) values ($1,'{}')",[a]);
    await close(await job(a));
    await close(await job(b,'queued',0,{force_market_refresh:true}),'failed');
    await job(c,'completed',10,{}, {subject:{model:'500'}});
    await close(await job(c));
    await close(await job(d,'in_progress',0,{}, {subject:{}}));
    for(const id of [a,b,c,d])assert.equal((await read(id)).status,'searching');
  });

  await t.test('owner policies remain in force in the trigger',async()=>{
    const a=await make(),j=await job(a);
    await signIn(other);
    assert.equal(await close(j),undefined);
    assert.equal(await read(a),undefined);
    await assert.rejects(job(a,'failed'),/row-level security/);
    await signIn(owner);
    assert.equal((await read(a)).status,'searching');
  });
});
