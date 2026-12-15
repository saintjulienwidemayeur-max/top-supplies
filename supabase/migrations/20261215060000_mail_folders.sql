-- Mail like a real mailbox: starred, trash, Cc, signatures per mailbox and server-side drafts.

alter table public.emails
  add column if not exists starred boolean not null default false,
  add column if not exists trashed boolean not null default false,
  add column if not exists cc_list text not null default '' check (char_length(cc_list) <= 2000);

grant update (is_read, archived, starred, trashed) on public.emails to authenticated;
grant delete on public.emails to authenticated;
drop policy if exists "admins can delete trashed emails" on public.emails;
create policy "admins can delete trashed emails" on public.emails for delete to authenticated
  using (public.is_admin() and trashed);
create index if not exists emails_folder_idx on public.emails (trashed, archived, received_at desc);

alter table public.mailboxes add column if not exists signature text not null default '' check (char_length(signature) <= 1000);

create table if not exists public.email_drafts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  mailbox_id uuid references public.mailboxes(id) on delete set null,
  thread_key text,
  to_email text not null default '' check (char_length(to_email) <= 500),
  cc text not null default '' check (char_length(cc) <= 500),
  bcc text not null default '' check (char_length(bcc) <= 500),
  subject text not null default '' check (char_length(subject) <= 300),
  body text not null default '' check (char_length(body) <= 20000),
  updated_at timestamptz not null default now()
);
create index if not exists email_drafts_user_idx on public.email_drafts (user_id, updated_at desc);
alter table public.email_drafts enable row level security;
drop policy if exists "own drafts" on public.email_drafts;
create policy "own drafts" on public.email_drafts for all to authenticated
  using (user_id = (select auth.uid()) and public.is_admin())
  with check (user_id = (select auth.uid()) and public.is_admin());
revoke all on public.email_drafts from anon, authenticated;
grant select, insert, update, delete on public.email_drafts to authenticated, service_role;
