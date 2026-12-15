-- Proformas: documents sent to customers before an order. Writing goes through functions
-- (numbering, validation and the lines are saved together); admins can only read the tables directly.

create table if not exists public.company_settings (
  id int primary key default 1 check (id = 1),
  legal_name text not null default '' check (char_length(legal_name) <= 160),
  address text not null default '' check (char_length(address) <= 300),
  email text not null default '' check (char_length(email) <= 254),
  phone text not null default '' check (char_length(phone) <= 40),
  website text not null default '' check (char_length(website) <= 120),
  tax_id text not null default '' check (char_length(tax_id) <= 60),
  payment_info text not null default '' check (char_length(payment_info) <= 1000),
  default_terms text not null default '' check (char_length(default_terms) <= 2000),
  validity_days int not null default 30 check (validity_days between 1 and 365),
  updated_at timestamptz not null default now()
);
insert into public.company_settings (id, legal_name, address, email, default_terms)
values (1, 'TOP Supplies & Infrastructures LLC', '810 NW 72nd Street, Miami, FL 33150', 'info.topsupplies@gmail.com',
        'Prices are in the currency shown. This proforma is not a tax invoice. Delivery times are estimates and start when the order and payment are confirmed.')
on conflict (id) do nothing;

create table if not exists public.proforma_counters (
  year int primary key,
  last int not null default 0
);

create table if not exists public.proformas (
  id uuid primary key default gen_random_uuid(),
  number text not null unique,
  status text not null default 'draft' check (status in ('draft','sent','accepted','declined')),
  customer_id uuid references public.customers(id) on delete set null,
  customer_name text not null check (char_length(customer_name) between 1 and 120),
  customer_contact text not null default '' check (char_length(customer_contact) <= 120),
  customer_email text not null default '' check (char_length(customer_email) <= 254),
  customer_address text not null default '' check (char_length(customer_address) <= 400),
  currency text not null default 'USD' check (currency in ('USD','HTG')),
  issue_date date not null default current_date,
  valid_until date,
  discount numeric(14,2) not null default 0 check (discount >= 0),
  tax_percent numeric(5,2) not null default 0 check (tax_percent between 0 and 100),
  shipping numeric(14,2) not null default 0 check (shipping >= 0),
  notes text not null default '' check (char_length(notes) <= 2000),
  terms text not null default '' check (char_length(terms) <= 2000),
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.proforma_items (
  id uuid primary key default gen_random_uuid(),
  proforma_id uuid not null references public.proformas(id) on delete cascade,
  position int not null,
  product_id uuid references public.products(id) on delete set null,
  description text not null check (char_length(description) between 1 and 300),
  unit text not null default 'pcs' check (char_length(unit) between 1 and 20),
  qty numeric(12,3) not null check (qty > 0),
  unit_price numeric(14,2) not null check (unit_price >= 0)
);
create index if not exists proforma_items_proforma_idx on public.proforma_items (proforma_id, position);
create index if not exists proformas_issue_idx on public.proformas (issue_date desc);

alter table public.company_settings enable row level security;
alter table public.proforma_counters enable row level security;
alter table public.proformas enable row level security;
alter table public.proforma_items enable row level security;

drop policy if exists "admins read" on public.company_settings;
drop policy if exists "owner write" on public.company_settings;
create policy "admins read" on public.company_settings for select to authenticated using (public.is_admin());
create policy "owner write" on public.company_settings for update to authenticated
  using ((select public.my_role()) = 'owner') with check ((select public.my_role()) = 'owner');

drop policy if exists "admins read" on public.proformas;
create policy "admins read" on public.proformas for select to authenticated using (public.is_admin());
drop policy if exists "admins read" on public.proforma_items;
create policy "admins read" on public.proforma_items for select to authenticated using (public.is_admin());

revoke all on public.company_settings, public.proforma_counters, public.proformas, public.proforma_items from anon, authenticated;
grant select on public.company_settings, public.proformas, public.proforma_items to authenticated;
grant update on public.company_settings to authenticated;
grant select, insert, update, delete on public.company_settings, public.proforma_counters, public.proformas, public.proforma_items to service_role;

drop trigger if exists proformas_touch on public.proformas;
create trigger proformas_touch before update on public.proformas for each row execute function public.touch_updated_at();
drop trigger if exists company_settings_touch on public.company_settings;
create trigger company_settings_touch before update on public.company_settings for each row execute function public.touch_updated_at();

create or replace function public.save_proforma(p jsonb) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_id uuid;
  v_number text;
  v_year int;
  v_seq int;
  v_name text;
  v_cur text;
  v_issue date;
  v_valid date;
  v_discount numeric;
  v_tax numeric;
  v_ship numeric;
  v_subtotal numeric := 0;
  v_status text;
  it jsonb;
  v_pos int := 0;
  v_desc text;
  v_qty numeric;
  v_price numeric;
  v_unit text;
  v_product uuid;
  v_customer uuid;
begin
  if coalesce(public.my_role(), '') not in ('owner', 'sales') then
    raise exception 'You are not allowed to change proformas' using errcode = '42501';
  end if;
  if p is null or jsonb_typeof(p) <> 'object' then raise exception 'Invalid request'; end if;

  v_name := btrim(coalesce(p->>'customer_name', ''));
  if v_name = '' then raise exception 'Choose a customer or type a name'; end if;
  if char_length(v_name) > 120 then raise exception 'The customer name is too long'; end if;

  v_cur := coalesce(p->>'currency', 'USD');
  if v_cur not in ('USD', 'HTG') then raise exception 'The currency must be USD or HTG'; end if;

  begin
    v_issue := coalesce(nullif(p->>'issue_date', '')::date, current_date);
    v_valid := nullif(p->>'valid_until', '')::date;
  exception when others then raise exception 'Invalid date'; end;
  if v_valid is not null and v_valid < v_issue then raise exception 'The validity date is before the issue date'; end if;

  begin
    v_discount := coalesce(nullif(p->>'discount', '')::numeric, 0);
    v_tax := coalesce(nullif(p->>'tax_percent', '')::numeric, 0);
    v_ship := coalesce(nullif(p->>'shipping', '')::numeric, 0);
  exception when others then raise exception 'Invalid amount'; end;
  if v_discount < 0 or v_ship < 0 or v_discount > 1e11 or v_ship > 1e11 then raise exception 'Discount and shipping must be 0 or more'; end if;
  if v_tax < 0 or v_tax > 100 then raise exception 'Tax must be between 0 and 100'; end if;

  if jsonb_typeof(p->'items') <> 'array' or jsonb_array_length(p->'items') < 1 then raise exception 'Add at least one line'; end if;
  if jsonb_array_length(p->'items') > 200 then raise exception 'Too many lines (max 200)'; end if;

  begin
    v_customer := nullif(p->>'customer_id', '')::uuid;
  exception when others then raise exception 'Unknown customer'; end;

  -- validate lines and total first, so nothing is written on a bad request
  for it in select * from jsonb_array_elements(p->'items') loop
    if jsonb_typeof(it) <> 'object' or jsonb_typeof(it->'qty') <> 'number' or jsonb_typeof(it->'unit_price') <> 'number' then
      raise exception 'Every line needs a description, a quantity and a price';
    end if;
    v_desc := btrim(coalesce(it->>'description', ''));
    v_qty := (it->>'qty')::numeric;
    v_price := (it->>'unit_price')::numeric;
    if v_desc = '' or char_length(v_desc) > 300 then raise exception 'Every line needs a description (300 characters at most)'; end if;
    if v_qty <= 0 or v_qty > 1e9 then raise exception 'Quantities must be more than 0'; end if;
    if v_price < 0 or v_price > 1e11 then raise exception 'Prices must be 0 or more'; end if;
    v_subtotal := v_subtotal + round(v_qty * v_price, 2);
  end loop;
  if v_discount > v_subtotal then raise exception 'The discount is more than the subtotal'; end if;

  if nullif(p->>'id', '') is not null then
    begin v_id := (p->>'id')::uuid; exception when others then raise exception 'Unknown proforma'; end;
    select status into v_status from public.proformas where id = v_id for update;
    if not found then raise exception 'Proforma not found'; end if;
    if v_status = 'accepted' then raise exception 'An accepted proforma is locked. Duplicate it to make changes.'; end if;
    update public.proformas set
      customer_id = v_customer, customer_name = v_name,
      customer_contact = left(btrim(coalesce(p->>'customer_contact', '')), 120),
      customer_email = left(btrim(coalesce(p->>'customer_email', '')), 254),
      customer_address = left(btrim(coalesce(p->>'customer_address', '')), 400),
      currency = v_cur, issue_date = v_issue, valid_until = v_valid,
      discount = v_discount, tax_percent = v_tax, shipping = v_ship,
      notes = left(coalesce(p->>'notes', ''), 2000), terms = left(coalesce(p->>'terms', ''), 2000)
    where id = v_id;
    delete from public.proforma_items where proforma_id = v_id;
  else
    v_year := extract(year from v_issue)::int;
    insert into public.proforma_counters (year, last) values (v_year, 1)
      on conflict (year) do update set last = public.proforma_counters.last + 1
      returning last into v_seq;
    v_number := 'PF-' || v_year || '-' || lpad(v_seq::text, 4, '0');
    insert into public.proformas (number, customer_id, customer_name, customer_contact, customer_email, customer_address,
        currency, issue_date, valid_until, discount, tax_percent, shipping, notes, terms)
      values (v_number, v_customer, v_name,
        left(btrim(coalesce(p->>'customer_contact', '')), 120),
        left(btrim(coalesce(p->>'customer_email', '')), 254),
        left(btrim(coalesce(p->>'customer_address', '')), 400),
        v_cur, v_issue, v_valid, v_discount, v_tax, v_ship,
        left(coalesce(p->>'notes', ''), 2000), left(coalesce(p->>'terms', ''), 2000))
      returning id into v_id;
  end if;

  for it in select * from jsonb_array_elements(p->'items') loop
    v_pos := v_pos + 1;
    v_unit := left(coalesce(nullif(btrim(it->>'unit'), ''), 'pcs'), 20);
    begin v_product := nullif(it->>'product_id', '')::uuid; exception when others then v_product := null; end;
    insert into public.proforma_items (proforma_id, position, product_id, description, unit, qty, unit_price)
      values (v_id, v_pos, v_product, btrim(it->>'description'), v_unit, (it->>'qty')::numeric, (it->>'unit_price')::numeric);
  end loop;
  return v_id;
end $$;

create or replace function public.set_proforma_status(p_id uuid, p_status text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if coalesce(public.my_role(), '') not in ('owner', 'sales') then
    raise exception 'You are not allowed to change proformas' using errcode = '42501';
  end if;
  if p_status not in ('draft', 'sent', 'accepted', 'declined') then raise exception 'Invalid status'; end if;
  update public.proformas set status = p_status where id = p_id;
  if not found then raise exception 'Proforma not found'; end if;
end $$;

create or replace function public.delete_proforma(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare v_status text;
begin
  if coalesce(public.my_role(), '') not in ('owner', 'sales') then
    raise exception 'You are not allowed to change proformas' using errcode = '42501';
  end if;
  select status into v_status from public.proformas where id = p_id for update;
  if not found then raise exception 'Proforma not found'; end if;
  if v_status <> 'draft' then raise exception 'Only a draft can be deleted'; end if;
  delete from public.proformas where id = p_id;
end $$;

revoke all on function public.save_proforma(jsonb), public.set_proforma_status(uuid, text), public.delete_proforma(uuid) from public, anon;
grant execute on function public.save_proforma(jsonb), public.set_proforma_status(uuid, text), public.delete_proforma(uuid) to authenticated;
