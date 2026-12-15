-- Only new terminal transitions can close a pending assessment.
-- Existing jobs and assessments are intentionally left untouched.
begin;
set local lock_timeout = '5s';

alter table public.cap_analyses
  drop constraint if exists cap_analyses_status_check,
  add constraint cap_analyses_status_check check (
    status in ('queued','reading','searching','valuing','done','failed','needs_auth','cancelled')
  );

create or replace function public.cap_sync_terminal_job()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and old.status not in ('starting','queued','in_progress') then
    return new;
  end if;
  if new.result is not null or new.context->>'force_market_refresh' = 'true' then
    return new;
  end if;

  -- Serialize against cap_save_analysis before checking for saved revisions.
  perform 1 from public.cap_analyses a
  where a.id = new.analysis_id and a.user_id = new.user_id
    and a.status in ('queued','reading','searching','valuing')
    and a.market = '{}'::jsonb and a.purchase = '{}'::jsonb and a.snapshot = '{}'::jsonb
  for update;
  if not found then return new; end if;

  update public.cap_analyses a
  set status = new.status, updated_at = pg_catalog.clock_timestamp(),
      error_message = case new.status when 'cancelled' then 'Avaliação parada.'
                       else 'A pesquisa terminou sem resultado.' end
  where a.id = new.analysis_id and a.user_id = new.user_id
    and not exists (
      select 1 from public.cap_revisions r
      where r.analysis_id = a.id and r.user_id = a.user_id
    )
    and not exists (
      select 1 from public.cap_jobs j
      where j.analysis_id = a.id and j.user_id = a.user_id and j.id <> new.id
        -- A tie cannot establish which request was the last one.
        and (j.created_at >= new.created_at or j.result is not null
             or j.status not in ('completed','cancelled','failed'))
    );
  return new;
end;
$$;

revoke all on function public.cap_sync_terminal_job() from public, anon, authenticated, service_role;
drop trigger if exists cap_job_terminal_status on public.cap_jobs;
create trigger cap_job_terminal_status
after insert or update of status on public.cap_jobs
for each row when (new.status in ('cancelled','failed'))
execute function public.cap_sync_terminal_job();

commit;
