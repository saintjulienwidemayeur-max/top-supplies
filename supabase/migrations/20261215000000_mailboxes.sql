-- Mailboxes: public addresses such as contact@ and sales@ that mail is received at and sent from.
-- Created from the admin through the manage-mailbox function (which also registers the sender in Brevo).

create table if not exists public.mailboxes (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 60),
  address text not null unique check (address = lower(address)),
  inbound_local text not null unique check (inbound_local = lower(inbound_local)),
  brevo_sender_id bigint,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

alter table public.mailboxes enable row level security;

drop policy if exists "admins read mailboxes" on public.mailboxes;
create policy "admins read mailboxes" on public.mailboxes
  for select to authenticated using (public.is_admin());

revoke all on public.mailboxes from anon, authenticated;
grant select on public.mailboxes to authenticated;

alter table public.emails add column if not exists mailbox_id uuid references public.mailboxes(id) on delete set null;
create index if not exists emails_mailbox_received_idx on public.emails (mailbox_id, received_at desc);

insert into public.mailboxes (name, address, inbound_local, brevo_sender_id) values
  ('Contact', 'contact@topsuppliesonline.com', 'contact', 2),
  ('Sales', 'sales@topsuppliesonline.com', 'sales', 3)
on conflict (address) do nothing;
