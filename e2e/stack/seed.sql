-- Datos inventados. El id del primer curso es el que vende la landing
-- (utils/courses/landing-course.ts): sin él, /curso-bachatango da 404.
insert into public.courses (id, title, description, is_published, course_type, price_eur, category, year, month, image_url) values
  ('f89a576f-4a77-40f7-93e9-23e6c820ee92', 'Curso de prueba', 'Curso inventado para las pruebas.', true, 'complete', 119, 'bachatango', 2026, 1, '/logo.png');

insert into public.lessons (id, course_id, title, description, "order", is_free, mux_status, mux_asset_id, mux_playback_id) values
  ('00000000-0000-4000-8000-000000000001', 'f89a576f-4a77-40f7-93e9-23e6c820ee92', 'Lección gratis', 'x', 1, true,  'ready', 'e2e-asset-1', 'e2e-playback-1'),
  ('00000000-0000-4000-8000-000000000002', 'f89a576f-4a77-40f7-93e9-23e6c820ee92', 'Lección de pago', 'x', 2, false, 'ready', 'e2e-asset-2', 'e2e-playback-2'),
  ('00000000-0000-4000-8000-000000000003', 'f89a576f-4a77-40f7-93e9-23e6c820ee92', 'Lección sin vídeo', 'x', 3, false, 'pending_upload', null, null);
