-- Service role needs table privileges (the inbox functions write with it).
grant select, insert, update, delete on public.emails to service_role;
grant select, insert, update, delete on public.admins to service_role;
grant select, insert, update, delete on public.mailboxes to service_role;

-- Roles for the people who use the admin: owner (everything, manages the team), sales, accounting.
alter table public.admins
  add column if not exists role text not null default 'sales' check (role in ('owner','sales','accounting')),
  add column if not exists name text not null default '',
  add column if not exists email text not null default '';

update public.admins a set role = 'owner', email = coalesce(u.email, a.email)
from auth.users u where u.id = a.user_id;

create or replace function public.my_role() returns text
language sql stable security definer set search_path = public as $$
  select role from public.admins where user_id = auth.uid()
$$;
revoke all on function public.my_role() from public, anon;
grant execute on function public.my_role() to authenticated;
