-- Parte de producción que "supabase db dump" NO incluye: el trigger sobre
-- auth.users, los buckets y las policies de storage. Copiado de pg_policies y
-- pg_trigger de producción el 2026-12-29. Solo para el entorno de pruebas local.

create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values
  ('course-content', 'course-content', false, null, null),
  ('thumbnails', 'thumbnails', true, null, null),
  ('submissions', 'submissions', false, 52428800, array['image/*','video/*','audio/*','application/pdf']),
  ('mux-track-sources', 'mux-track-sources', true, null, null);

create policy "Admins can upload course content" on storage.objects for insert to public
  with check (bucket_id = 'course-content' and (exists (select 1 from public.profiles where profiles.id = auth.uid() and profiles.role = 'admin'::public.app_role)));
create policy "Admins can update course content" on storage.objects for update to public
  using (bucket_id = 'course-content' and (exists (select 1 from public.profiles where profiles.id = auth.uid() and profiles.role = 'admin'::public.app_role)));
create policy "Admins can delete course content" on storage.objects for delete to public
  using (bucket_id = 'course-content' and (exists (select 1 from public.profiles where profiles.id = auth.uid() and profiles.role = 'admin'::public.app_role)));
create policy "Admins can view course content directly" on storage.objects for select to public
  using (bucket_id = 'course-content' and (exists (select 1 from public.profiles where profiles.id = auth.uid() and profiles.role = 'admin'::public.app_role)));
create policy "Anyone can view thumbnails" on storage.objects for select to public
  using (bucket_id = 'thumbnails');
create policy "Admins can upload thumbnails" on storage.objects for insert to public
  with check (bucket_id = 'thumbnails' and (exists (select 1 from public.profiles where profiles.id = auth.uid() and profiles.role = 'admin'::public.app_role)));
create policy "Admins can update thumbnails" on storage.objects for update to public
  using (bucket_id = 'thumbnails' and (exists (select 1 from public.profiles where profiles.id = auth.uid() and profiles.role = 'admin'::public.app_role)));
create policy "Admins can delete thumbnails" on storage.objects for delete to public
  using (bucket_id = 'thumbnails' and (exists (select 1 from public.profiles where profiles.id = auth.uid() and profiles.role = 'admin'::public.app_role)));
create policy "Users can upload own submissions" on storage.objects for insert to public
  with check (bucket_id = 'submissions' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "Users can read own submissions" on storage.objects for select to public
  using (bucket_id = 'submissions' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "Admins can read all submissions" on storage.objects for select to public
  using (bucket_id = 'submissions' and (exists (select 1 from public.profiles where profiles.id = auth.uid() and profiles.role = 'admin'::public.app_role)));
create policy "Admins insert mux-track-sources" on storage.objects for insert to authenticated
  with check (bucket_id = 'mux-track-sources' and (exists (select 1 from public.profiles where profiles.id = auth.uid() and profiles.role = 'admin'::public.app_role)));
create policy "Admins delete mux-track-sources" on storage.objects for delete to authenticated
  using (bucket_id = 'mux-track-sources' and (exists (select 1 from public.profiles where profiles.id = auth.uid() and profiles.role = 'admin'::public.app_role)));
create policy "Public read mux-track-sources" on storage.objects for select to public
  using (bucket_id = 'mux-track-sources');
