-- Customers and products for the admin (first step towards proformas and invoices).
-- Every admin can read; owner and sales can add, change and delete; accounting can only read.

create or replace function public.touch_updated_at() returns trigger language plpgsql as $$
begin new.updated_at = now(); return new; end $$;

create table if not exists public.customers (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 120),
  contact_name text not null default '' check (char_length(contact_name) <= 120),
  email text not null default '' check (char_length(email) <= 254),
  phone text not null default '' check (char_length(phone) <= 40),
  address text not null default '' check (char_length(address) <= 300),
  city text not null default '' check (char_length(city) <= 80),
  country text not null default '' check (char_length(country) <= 80),
  tax_id text not null default '' check (char_length(tax_id) <= 60),
  notes text not null default '' check (char_length(notes) <= 2000),
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.products (
  id uuid primary key default gen_random_uuid(),
  sku text not null default '' check (char_length(sku) <= 60),
  name text not null check (char_length(name) between 1 and 160),
  description text not null default '' check (char_length(description) <= 1000),
  unit text not null default 'pcs' check (char_length(unit) between 1 and 20),
  price_usd numeric(12,2) check (price_usd is null or price_usd >= 0),
  price_htg numeric(14,2) check (price_htg is null or price_htg >= 0),
  active boolean not null default true,
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists products_sku_key on public.products (lower(sku)) where sku <> '';

drop trigger if exists customers_touch on public.customers;
create trigger customers_touch before update on public.customers for each row execute function public.touch_updated_at();
drop trigger if exists products_touch on public.products;
create trigger products_touch before update on public.products for each row execute function public.touch_updated_at();

alter table public.customers enable row level security;
alter table public.products enable row level security;

do $$
declare t text;
begin
  foreach t in array array['customers','products'] loop
    execute format('drop policy if exists "admins read" on public.%I', t);
    execute format('drop policy if exists "sales write" on public.%I', t);
    execute format('create policy "admins read" on public.%I for select to authenticated using (public.is_admin())', t);
    execute format($p$create policy "sales write" on public.%I for all to authenticated
      using ((select public.my_role()) in ('owner','sales'))
      with check ((select public.my_role()) in ('owner','sales'))$p$, t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to authenticated, service_role', t);
  end loop;
end $$;
