-- Nihal AI analytics + admin access
create table if not exists public.analytics_events (
  id bigint generated always as identity primary key,
  event_type text not null,
  visitor_id text not null,
  session_id text not null,
  page_path text,
  platform text,
  created_at timestamptz not null default now(),
  metadata jsonb not null default '{}'::jsonb
);
create index if not exists analytics_events_created_at_idx on public.analytics_events (created_at desc);
create index if not exists analytics_events_event_type_idx on public.analytics_events (event_type);
create index if not exists analytics_events_visitor_id_idx on public.analytics_events (visitor_id);
alter table public.analytics_events enable row level security;
drop policy if exists "public can record analytics events" on public.analytics_events;
create policy "public can record analytics events"
on public.analytics_events for insert to anon, authenticated
with check (
  length(visitor_id) between 8 and 100
  and length(session_id) between 8 and 100
  and length(event_type) between 1 and 50
);
drop policy if exists "Nihal AI owner can read analytics" on public.analytics_events;
create policy "Nihal AI owner can read analytics"
on public.analytics_events for select to authenticated
using (lower(coalesce(auth.jwt() ->> 'email','')) = 'officialnihal003@gmail.com');
grant insert on public.analytics_events to anon, authenticated;
grant select on public.analytics_events to authenticated;
grant usage, select on sequence public.analytics_events_id_seq to anon, authenticated;
