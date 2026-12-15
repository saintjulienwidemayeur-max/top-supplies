-- Billing: invoices and payments. Writing goes through functions; admins only read the tables directly.
-- Roles: owner and accounting do everything (payments, void); sales can create/issue invoices but not take payments.

alter table public.company_settings
  add column if not exists invoice_due_days int not null default 15 check (invoice_due_days between 0 and 365),
  add column if not exists invoice_terms text not null default '' check (char_length(invoice_terms) <= 2000);

create table if not exists public.invoice_counters (year int primary key, last int not null default 0);

create table if not exists public.invoices (
  id uuid primary key default gen_random_uuid(),
  number text not null unique,
  status text not null default 'draft' check (status in ('draft','issued','void')),
  proforma_id uuid references public.proformas(id) on delete set null,
  customer_id uuid references public.customers(id) on delete set null,
  customer_name text not null check (char_length(customer_name) between 1 and 120),
  customer_contact text not null default '' check (char_length(customer_contact) <= 120),
  customer_email text not null default '' check (char_length(customer_email) <= 254),
  customer_address text not null default '' check (char_length(customer_address) <= 400),
  currency text not null default 'USD' check (currency in ('USD','HTG')),
  issue_date date not null default current_date,
  due_date date,
  discount numeric(14,2) not null default 0 check (discount >= 0),
  tax_percent numeric(5,2) not null default 0 check (tax_percent between 0 and 100),
  shipping numeric(14,2) not null default 0 check (shipping >= 0),
  subtotal numeric(14,2) not null default 0,
  total numeric(14,2) not null default 0,
  notes text not null default '' check (char_length(notes) <= 2000),
  terms text not null default '' check (char_length(terms) <= 2000),
  issued_at timestamptz,
  voided_at timestamptz,
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.invoice_items (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null references public.invoices(id) on delete cascade,
  position int not null,
  product_id uuid references public.products(id) on delete set null,
  description text not null check (char_length(description) between 1 and 300),
  unit text not null default 'pcs' check (char_length(unit) between 1 and 20),
  qty numeric(12,3) not null check (qty > 0),
  unit_price numeric(14,2) not null check (unit_price >= 0)
);
create index if not exists invoice_items_invoice_idx on public.invoice_items (invoice_id, position);
create index if not exists invoices_issue_idx on public.invoices (issue_date desc);
create index if not exists invoices_proforma_idx on public.invoices (proforma_id);

create table if not exists public.payments (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null references public.invoices(id) on delete restrict,
  amount numeric(14,2) not null check (amount > 0),
  paid_on date not null default current_date,
  method text not null default 'other' check (method in ('cash','bank_transfer','wire','check','card','moncash','natcash','other')),
  reference text not null default '' check (char_length(reference) <= 120),
  note text not null default '' check (char_length(note) <= 500),
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now()
);
create index if not exists payments_invoice_idx on public.payments (invoice_id, paid_on);

alter table public.invoice_counters enable row level security;
alter table public.invoices enable row level security;
alter table public.invoice_items enable row level security;
alter table public.payments enable row level security;
do $$
declare t text;
begin
  foreach t in array array['invoices','invoice_items','payments'] loop
    execute format('drop policy if exists "admins read" on public.%I', t);
    execute format('create policy "admins read" on public.%I for select to authenticated using (public.is_admin())', t);
  end loop;
end $$;
revoke all on public.invoice_counters, public.invoices, public.invoice_items, public.payments from anon, authenticated;
grant select on public.invoices, public.invoice_items, public.payments to authenticated;
grant select, insert, update, delete on public.invoice_counters, public.invoices, public.invoice_items, public.payments to service_role;

drop trigger if exists invoices_touch on public.invoices;
create trigger invoices_touch before update on public.invoices for each row execute function public.touch_updated_at();

create or replace function public._billing_role() returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(public.my_role(), '') in ('owner', 'sales', 'accounting')
$$;
revoke all on function public._billing_role() from public, anon, authenticated;

create or replace function public.save_invoice(p jsonb) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_id uuid; v_number text; v_year int; v_seq int; v_name text; v_cur text;
  v_issue date; v_due date; v_discount numeric; v_tax numeric; v_ship numeric;
  v_subtotal numeric := 0; v_net numeric; v_total numeric; v_status text;
  it jsonb; v_pos int := 0; v_desc text; v_qty numeric; v_price numeric; v_unit text;
  v_product uuid; v_customer uuid; v_proforma uuid;
begin
  if not public._billing_role() then raise exception 'You are not allowed to change invoices' using errcode = '42501'; end if;
  if p is null or jsonb_typeof(p) <> 'object' then raise exception 'Invalid request'; end if;
  v_name := btrim(coalesce(p->>'customer_name', ''));
  if v_name = '' then raise exception 'Choose a customer or type a name'; end if;
  if char_length(v_name) > 120 then raise exception 'The customer name is too long'; end if;
  v_cur := coalesce(p->>'currency', 'USD');
  if v_cur not in ('USD', 'HTG') then raise exception 'The currency must be USD or HTG'; end if;
  begin
    v_issue := coalesce(nullif(p->>'issue_date', '')::date, current_date);
    v_due := nullif(p->>'due_date', '')::date;
  exception when others then raise exception 'Invalid date'; end;
  if v_due is not null and v_due < v_issue then raise exception 'The due date is before the issue date'; end if;
  begin
    v_discount := coalesce(nullif(p->>'discount', '')::numeric, 0);
    v_tax := coalesce(nullif(p->>'tax_percent', '')::numeric, 0);
    v_ship := coalesce(nullif(p->>'shipping', '')::numeric, 0);
  exception when others then raise exception 'Invalid amount'; end;
  if v_discount < 0 or v_ship < 0 or v_discount > 1e11 or v_ship > 1e11 then raise exception 'Discount and shipping must be 0 or more'; end if;
  if v_tax < 0 or v_tax > 100 then raise exception 'Tax must be between 0 and 100'; end if;
  if jsonb_typeof(p->'items') <> 'array' or jsonb_array_length(p->'items') < 1 then raise exception 'Add at least one line'; end if;
  if jsonb_array_length(p->'items') > 200 then raise exception 'Too many lines (max 200)'; end if;
  begin v_customer := nullif(p->>'customer_id', '')::uuid; exception when others then raise exception 'Unknown customer'; end;
  begin v_proforma := nullif(p->>'proforma_id', '')::uuid; exception when others then raise exception 'Unknown proforma'; end;
  if v_proforma is not null and not exists (select 1 from public.proformas where id = v_proforma) then v_proforma := null; end if;

  for it in select * from jsonb_array_elements(p->'items') loop
    if jsonb_typeof(it) <> 'object' or jsonb_typeof(it->'qty') <> 'number' or jsonb_typeof(it->'unit_price') <> 'number' then
      raise exception 'Every line needs a description, a quantity and a price';
    end if;
    v_desc := btrim(coalesce(it->>'description', ''));
    v_qty := (it->>'qty')::numeric; v_price := (it->>'unit_price')::numeric;
    if v_desc = '' or char_length(v_desc) > 300 then raise exception 'Every line needs a description (300 characters at most)'; end if;
    if v_qty <= 0 or v_qty > 1e9 then raise exception 'Quantities must be more than 0'; end if;
    if v_price < 0 or v_price > 1e11 then raise exception 'Prices must be 0 or more'; end if;
    v_subtotal := v_subtotal + round(v_qty * v_price, 2);
  end loop;
  if v_discount > v_subtotal then raise exception 'The discount is more than the subtotal'; end if;
  v_net := v_subtotal - v_discount;
  v_total := v_net + round(v_net * v_tax / 100, 2) + v_ship;
  if v_total >= 1e12 then raise exception 'The total is too large'; end if;

  if nullif(p->>'id', '') is not null then
    begin v_id := (p->>'id')::uuid; exception when others then raise exception 'Unknown invoice'; end;
    select status into v_status from public.invoices where id = v_id for update;
    if not found then raise exception 'Invoice not found'; end if;
    if v_status <> 'draft' then raise exception 'Only a draft invoice can be changed'; end if;
    update public.invoices set
      customer_id = v_customer, customer_name = v_name,
      customer_contact = left(btrim(coalesce(p->>'customer_contact', '')), 120),
      customer_email = left(btrim(coalesce(p->>'customer_email', '')), 254),
      customer_address = left(btrim(coalesce(p->>'customer_address', '')), 400),
      currency = v_cur, issue_date = v_issue, due_date = v_due,
      discount = v_discount, tax_percent = v_tax, shipping = v_ship, subtotal = v_subtotal, total = v_total,
      notes = left(coalesce(p->>'notes', ''), 2000), terms = left(coalesce(p->>'terms', ''), 2000)
    where id = v_id;
    delete from public.invoice_items where invoice_id = v_id;
  else
    v_year := extract(year from v_issue)::int;
    insert into public.invoice_counters (year, last) values (v_year, 1)
      on conflict (year) do update set last = public.invoice_counters.last + 1 returning last into v_seq;
    v_number := 'INV-' || v_year || '-' || lpad(v_seq::text, 4, '0');
    insert into public.invoices (number, proforma_id, customer_id, customer_name, customer_contact, customer_email, customer_address,
        currency, issue_date, due_date, discount, tax_percent, shipping, subtotal, total, notes, terms)
      values (v_number, v_proforma, v_customer, v_name,
        left(btrim(coalesce(p->>'customer_contact', '')), 120), left(btrim(coalesce(p->>'customer_email', '')), 254),
        left(btrim(coalesce(p->>'customer_address', '')), 400),
        v_cur, v_issue, v_due, v_discount, v_tax, v_ship, v_subtotal, v_total,
        left(coalesce(p->>'notes', ''), 2000), left(coalesce(p->>'terms', ''), 2000))
      returning id into v_id;
  end if;

  for it in select * from jsonb_array_elements(p->'items') loop
    v_pos := v_pos + 1;
    v_unit := left(coalesce(nullif(btrim(it->>'unit'), ''), 'pcs'), 20);
    begin v_product := nullif(it->>'product_id', '')::uuid; exception when others then v_product := null; end;
    insert into public.invoice_items (invoice_id, position, product_id, description, unit, qty, unit_price)
      values (v_id, v_pos, v_product, btrim(it->>'description'), v_unit, (it->>'qty')::numeric, (it->>'unit_price')::numeric);
  end loop;
  return v_id;
end $$;

create or replace function public.issue_invoice(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public._billing_role() then raise exception 'You are not allowed to change invoices' using errcode = '42501'; end if;
  update public.invoices set status = 'issued', issued_at = now() where id = p_id and status = 'draft';
  if not found then raise exception 'Only a draft invoice can be issued'; end if;
end $$;

create or replace function public.void_invoice(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare v_status text;
begin
  if coalesce(public.my_role(), '') not in ('owner', 'accounting') then raise exception 'Only the owner or accounting can void an invoice' using errcode = '42501'; end if;
  select status into v_status from public.invoices where id = p_id for update;
  if not found then raise exception 'Invoice not found'; end if;
  if v_status <> 'issued' then raise exception 'Only an issued invoice can be voided'; end if;
  if exists (select 1 from public.payments where invoice_id = p_id) then raise exception 'Delete the payments first, then void the invoice'; end if;
  update public.invoices set status = 'void', voided_at = now() where id = p_id;
end $$;

create or replace function public.delete_invoice(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare v_status text;
begin
  if not public._billing_role() then raise exception 'You are not allowed to change invoices' using errcode = '42501'; end if;
  select status into v_status from public.invoices where id = p_id for update;
  if not found then raise exception 'Invoice not found'; end if;
  if v_status <> 'draft' then raise exception 'Only a draft can be deleted. Void an issued invoice instead.'; end if;
  delete from public.invoices where id = p_id;
end $$;

create or replace function public.record_payment(p jsonb) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_inv uuid; v_amount numeric; v_paid_on date; v_method text; v_status text; v_total numeric; v_cur text;
  v_balance numeric; v_id uuid;
begin
  if coalesce(public.my_role(), '') not in ('owner', 'accounting') then raise exception 'Only the owner or accounting can record payments' using errcode = '42501'; end if;
  if p is null or jsonb_typeof(p) <> 'object' then raise exception 'Invalid request'; end if;
  begin v_inv := (p->>'invoice_id')::uuid; exception when others then raise exception 'Unknown invoice'; end;
  if jsonb_typeof(p->'amount') <> 'number' then raise exception 'Enter the amount paid'; end if;
  v_amount := round((p->>'amount')::numeric, 2);
  if v_amount <= 0 then raise exception 'The amount must be more than 0'; end if;
  begin v_paid_on := coalesce(nullif(p->>'paid_on', '')::date, current_date); exception when others then raise exception 'Invalid date'; end;
  v_method := coalesce(nullif(p->>'method', ''), 'other');
  if v_method not in ('cash','bank_transfer','wire','check','card','moncash','natcash','other') then raise exception 'Invalid payment method'; end if;
  select status, total, currency into v_status, v_total, v_cur from public.invoices where id = v_inv for update;
  if not found then raise exception 'Invoice not found'; end if;
  if v_status <> 'issued' then raise exception 'Payments can only be recorded on an issued invoice'; end if;
  v_balance := v_total - coalesce((select sum(amount) from public.payments where invoice_id = v_inv), 0);
  if v_amount > v_balance then raise exception 'The payment is more than the balance (% %)', v_balance, v_cur; end if;
  insert into public.payments (invoice_id, amount, paid_on, method, reference, note)
    values (v_inv, v_amount, v_paid_on, v_method, left(btrim(coalesce(p->>'reference', '')), 120), left(btrim(coalesce(p->>'note', '')), 500))
    returning id into v_id;
  return v_id;
end $$;

create or replace function public.delete_payment(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare v_inv uuid; v_status text;
begin
  if coalesce(public.my_role(), '') not in ('owner', 'accounting') then raise exception 'Only the owner or accounting can delete payments' using errcode = '42501'; end if;
  select invoice_id into v_inv from public.payments where id = p_id;
  if not found then raise exception 'Payment not found'; end if;
  select status into v_status from public.invoices where id = v_inv for update;
  if v_status = 'void' then raise exception 'This invoice is void'; end if;
  delete from public.payments where id = p_id;
end $$;

create or replace function public.convert_proforma_to_invoice(p_id uuid) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  pf public.proformas; v_id uuid; v_year int; v_seq int; v_sub numeric; v_net numeric; v_days int; v_terms text;
begin
  if not public._billing_role() then raise exception 'You are not allowed to change invoices' using errcode = '42501'; end if;
  select * into pf from public.proformas where id = p_id for update;
  if not found then raise exception 'Proforma not found'; end if;
  if pf.status = 'declined' then raise exception 'A declined proforma cannot be invoiced'; end if;
  select id into v_id from public.invoices where proforma_id = p_id and status <> 'void' order by created_at limit 1;
  if v_id is not null then return v_id; end if;
  select coalesce(sum(round(qty * unit_price, 2)), 0) into v_sub from public.proforma_items where proforma_id = p_id;
  v_net := v_sub - pf.discount;
  select invoice_due_days, invoice_terms into v_days, v_terms from public.company_settings where id = 1;
  v_year := extract(year from current_date)::int;
  insert into public.invoice_counters (year, last) values (v_year, 1)
    on conflict (year) do update set last = public.invoice_counters.last + 1 returning last into v_seq;
  insert into public.invoices (number, proforma_id, customer_id, customer_name, customer_contact, customer_email, customer_address,
      currency, issue_date, due_date, discount, tax_percent, shipping, subtotal, total, notes, terms)
    values ('INV-' || v_year || '-' || lpad(v_seq::text, 4, '0'), p_id, pf.customer_id, pf.customer_name, pf.customer_contact, pf.customer_email, pf.customer_address,
      pf.currency, current_date, current_date + coalesce(v_days, 15), pf.discount, pf.tax_percent, pf.shipping, v_sub,
      v_net + round(v_net * pf.tax_percent / 100, 2) + pf.shipping, pf.notes, coalesce(nullif(v_terms, ''), pf.terms))
    returning id into v_id;
  insert into public.invoice_items (invoice_id, position, product_id, description, unit, qty, unit_price)
    select v_id, position, product_id, description, unit, qty, unit_price from public.proforma_items where proforma_id = p_id;
  update public.proformas set status = 'accepted' where id = p_id;
  return v_id;
end $$;

revoke all on function public.save_invoice(jsonb), public.issue_invoice(uuid), public.void_invoice(uuid), public.delete_invoice(uuid),
  public.record_payment(jsonb), public.delete_payment(uuid), public.convert_proforma_to_invoice(uuid) from public, anon;
grant execute on function public.save_invoice(jsonb), public.issue_invoice(uuid), public.void_invoice(uuid), public.delete_invoice(uuid),
  public.record_payment(jsonb), public.delete_payment(uuid), public.convert_proforma_to_invoice(uuid) to authenticated;
