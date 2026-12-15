-- Product photos: a public bucket (anyone can see a photo by its link), only owner and sales can upload or delete.
alter table public.products add column if not exists image_path text not null default '' check (char_length(image_path) <= 200);

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('product-images', 'product-images', true, 2097152, array['image/jpeg','image/png','image/webp'])
on conflict (id) do update set public = true, file_size_limit = 2097152, allowed_mime_types = array['image/jpeg','image/png','image/webp'];

drop policy if exists "sales upload product images" on storage.objects;
drop policy if exists "sales change product images" on storage.objects;
drop policy if exists "sales delete product images" on storage.objects;
create policy "sales upload product images" on storage.objects for insert to authenticated
  with check (bucket_id = 'product-images' and (select public.my_role()) in ('owner','sales'));
create policy "sales change product images" on storage.objects for update to authenticated
  using (bucket_id = 'product-images' and (select public.my_role()) in ('owner','sales'))
  with check (bucket_id = 'product-images' and (select public.my_role()) in ('owner','sales'));
create policy "sales delete product images" on storage.objects for delete to authenticated
  using (bucket_id = 'product-images' and (select public.my_role()) in ('owner','sales'));
