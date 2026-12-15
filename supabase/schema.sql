-- Run this once in Supabase Dashboard → SQL Editor.
-- Each signed-in user can read/write only their own Nihal AI chats.
create table if not exists public.user_chats (
  user_id uuid not null references auth.users(id) on delete cascade,
  chat_id text not null,
  title text not null default 'New chat',
  project text not null default '',
  updated_at timestamptz not null default now(),
  messages jsonb not null default '[]'::jsonb,
  primary key (user_id, chat_id)
);

alter table public.user_chats enable row level security;

drop policy if exists "Users can read their own chats" on public.user_chats;
create policy "Users can read their own chats"
  on public.user_chats for select
  to authenticated
  using (auth.uid() = user_id);

drop policy if exists "Users can insert their own chats" on public.user_chats;
create policy "Users can insert their own chats"
  on public.user_chats for insert
  to authenticated
  with check (auth.uid() = user_id);

drop policy if exists "Users can update their own chats" on public.user_chats;
create policy "Users can update their own chats"
  on public.user_chats for update
  to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists "Users can delete their own chats" on public.user_chats;
create policy "Users can delete their own chats"
  on public.user_chats for delete
  to authenticated
  using (auth.uid() = user_id);

create index if not exists user_chats_updated_at_idx
  on public.user_chats (user_id, updated_at desc);
