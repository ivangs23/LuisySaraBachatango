-- ============================================================================
-- Lecciones en borrador.
--
-- `lessons.is_published = false` esconde la lección a todo el mundo menos a los
-- administradores. Todas las lecciones que ya existen quedan publicadas.
--
-- Las dos policies son RESTRICTIVE: se suman con AND a las que ya hay, así que
-- las policies del acceso de pago no se tocan ni se reescriben, y estas solo
-- pueden quitar acceso, nunca darlo.
--
-- Los comentarios de un borrador quedan cubiertos sin tocarlos: su policy
-- comprueba la lección con un `exists (select … from lessons)`, que pasa por la
-- RLS de `lessons`. La de `assignments` no lo hace para quien compró el curso,
-- y por eso lleva la suya.
--
-- Depende de public.is_admin(). Aditivo y re-aplicable.
-- APLICAR ANTES DE DESPLEGAR: el código pide la columna.
-- ============================================================================

begin;

alter table public.lessons
  add column if not exists is_published boolean not null default true;

comment on column public.lessons.is_published is
  'false = borrador: solo lo ven los administradores (policy restrictiva "Lessons SELECT: drafts are admin only.").';

drop policy if exists "Lessons SELECT: drafts are admin only." on public.lessons;
create policy "Lessons SELECT: drafts are admin only." on public.lessons
  as restrictive for select
  using (is_published or public.is_admin());

drop policy if exists "Assignments SELECT: drafts are admin only." on public.assignments;
create policy "Assignments SELECT: drafts are admin only." on public.assignments
  as restrictive for select
  using (
    public.is_admin()
    or exists (select 1 from public.lessons l where l.id = assignments.lesson_id and l.is_published)
  );

commit;

-- PostgREST guarda el esquema en memoria: que se entere de la columna.
notify pgrst, 'reload schema';

-- ============================================================================
-- VALIDACIÓN — ejecutar después:
--
--   select count(*) from public.lessons where not is_published;   -> 0
--   select policyname, permissive from pg_policies
--    where policyname like '%drafts are admin only.';             -> 2 RESTRICTIVE
--
-- VUELTA ATRÁS (con el código anterior ya desplegado):
--   drop policy "Lessons SELECT: drafts are admin only." on public.lessons;
--   drop policy "Assignments SELECT: drafts are admin only." on public.assignments;
--   alter table public.lessons drop column is_published;
-- ============================================================================
