-- Our Cinema — daily server check for new episodes and seasons. Run after notifications.sql. Safe to run more than once.
-- Once a day the database calls the "series-watch" edge function (supabase/functions/series-watch, JWT verification off —
-- it checks hook_secret like "notify"). It refreshes series data from TMDB and sends both of you a phone notification
-- when a series in «Переглянуті» or «Дивимось» gets a new episode or season, and when an unwatched title that wasn't
-- out yet is released (TMDB release date / first episode) — not to whoever voted «Ні» on it.

alter table public.films
  add column if not exists seen_e  smallint,  -- last aired episode (of season seen_s) when the series was marked watched
  add column if not exists alert_s smallint,  -- last aired episode the daily check has already announced (or counted as known)
  add column if not exists alert_e smallint,
  add column if not exists release_note text check (release_note in ('pending', 'done'));  -- pending = not out when checked

create extension if not exists pg_cron;
create extension if not exists pg_net;

create or replace function public.series_watch_run()
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare secret text;
begin
  select value into secret from public.app_secrets where key = 'hook_secret';
  if secret is null then return null; end if;
  return net.http_post(
    url := 'https://yzkqhbueyqrtttjkvrhw.supabase.co/functions/v1/series-watch',
    body := '{}'::jsonb,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-hook-secret', secret),
    timeout_milliseconds := 120000);
end;
$$;
revoke all on function public.series_watch_run() from public, anon, authenticated;

-- 17:00 UTC = 18:00 in Warsaw in winter, 19:00 in summer.
select cron.schedule('series-watch', '0 17 * * *', 'select public.series_watch_run()');
