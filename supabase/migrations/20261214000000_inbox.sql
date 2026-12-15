-- Admin inbox: emails received through Brevo (inbound) and replies sent through Brevo.
-- Run once in the Supabase SQL editor (or apply as a migration).

-- Who may open the admin inbox. Rows are added by hand, see supabase/README.md.
create table if not exists public.admins (
  user_id uuid primary key references auth.users (id) on delete cascade,
  created_at timestamptz not null default now()
);

create table if not exists public.emails (
  id uuid primary key default gen_random_uuid(),
  direction text not null check (direction in ('in', 'out')),
  thread_key text not null,                 -- groups one conversation
  message_id text,                          -- RFC Message-ID without < >
  in_reply_to text,
  brevo_uuid text,                          -- id Brevo gives an inbound email (duplicate guard)
  from_name text,
  from_email text not null,
  reply_to text,                            -- where a reply should go, if different from from_email
  to_email text not null default '',
  subject text not null default '',
  subject_norm text not null default '',    -- subject without Re:/Fwd:, lower case
  body_text text not null default '',
  body_html text,
  has_html boolean generated always as (body_html is not null) stored,
  snippet text generated always as (left(regexp_replace(body_text, '\s+', ' ', 'g'), 200)) stored,
  attachments jsonb not null default '[]'::jsonb,
  spam_score numeric,
  is_read boolean not null default false,
  archived boolean not null default false,
  received_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

create unique index if not exists emails_brevo_uuid_key on public.emails (brevo_uuid) where brevo_uuid is not null;
create unique index if not exists emails_message_id_key on public.emails (direction, message_id) where message_id is not null;
create index if not exists emails_received_at_idx on public.emails (received_at desc);
create index if not exists emails_thread_idx on public.emails (thread_key, received_at);
create index if not exists emails_subject_idx on public.emails (subject_norm, received_at desc);

-- Row Level Security: only the people listed in public.admins can read the inbox.
alter table public.admins enable row level security;
alter table public.emails enable row level security;

create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from public.admins where user_id = (select auth.uid()))
$$;

revoke all on function public.is_admin() from public, anon;
grant execute on function public.is_admin() to authenticated;

drop policy if exists "admins can read emails" on public.emails;
create policy "admins can read emails" on public.emails
  for select to authenticated using (public.is_admin());

drop policy if exists "admins can update emails" on public.emails;
create policy "admins can update emails" on public.emails
  for update to authenticated using (public.is_admin()) with check (public.is_admin());

-- Visitors and signed-in users get nothing by default. Admins may read, and change only read/archived.
-- New emails are written by the Edge Functions with the secret key, which bypasses these rules.
revoke all on public.emails from anon, authenticated;
revoke all on public.admins from anon, authenticated;
grant select on public.emails to authenticated;
grant update (is_read, archived) on public.emails to authenticated;
