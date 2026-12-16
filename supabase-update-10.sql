-- Paper Trail update 10: email sync done by the server (instant, like Spiro) (Dec 16)
-- Paste into Supabase → SQL Editor → New query, and click Run. Safe to run more than once.
-- No secret to paste: it reuses the one already in the morning journey schedule (update 5). If that schedule isn't set
-- up, it says so and does nothing.
-- Deploy the "mail-sync" function first (see README → Email sync).

-- 1. finding the contacts an email was to or from, by address (capital letters and spaces don't matter)
create index if not exists records_contact_email_idx  on public.records (lower(trim(data->>'email')))  where col = 'contacts';
create index if not exists records_contact_email2_idx on public.records (lower(trim(data->>'email2'))) where col = 'contacts';
create or replace function public.pt_contacts_by_emails(p text[])
returns table (id text, company_id text, email text, email2 text)
language sql stable as $$
  select r.id, r.data->>'companyId', lower(trim(r.data->>'email')), lower(trim(r.data->>'email2'))
  from public.records r
  where r.col = 'contacts' and (lower(trim(r.data->>'email')) = any(p) or lower(trim(r.data->>'email2')) = any(p));
$$;
revoke all on function public.pt_contacts_by_emails(text[]) from public, anon, authenticated;

-- 2. the 5-minute backup check (Microsoft's instant pings do most of the work; this catches anything they miss and
--    keeps the pings renewed)
do $$
declare v_secret text;
begin
  select substring(command from 'x-cron-secret''\s*,\s*''([^'']+)''') into v_secret from cron.job where jobname = 'paper-trail-journeys';
  if v_secret is null or v_secret = 'PASTE-YOUR-SECRET' then
    raise exception 'The morning journey schedule (update 5) isn''t set up, so there''s no secret to reuse. Run supabase-update-5.sql first.';
  end if;
  perform cron.unschedule(jobid) from cron.job where jobname = 'paper-trail-mail';
  perform cron.schedule('paper-trail-mail', '*/5 * * * *', format($f$
    select net.http_post(
      url := 'https://jmaauvlwrxvebtmxrtzc.supabase.co/functions/v1/mail-sync',
      headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', %L),
      body := '{}'::jsonb,
      timeout_milliseconds := 150000
    );
  $f$, v_secret));
end $$;

select 'Update 10 installed: email sync now runs on the server' as result;
-- To turn it off again:  select cron.unschedule('paper-trail-mail');
