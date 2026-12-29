import type { Metadata } from 'next';
import { createClient } from '@/utils/supabase/server'
import { selectWithOfferColumns } from '@/utils/courses/offer'
import { createSupabaseAdmin } from '@/utils/supabase/admin'
import { getCurrentUser } from '@/utils/supabase/get-user'
import { safeJsonLd } from '@/utils/jsonld'
import { notFound } from 'next/navigation'
import CourseDetailView from '@/components/CourseDetailView'
import CoursePreviewShell from '@/components/CoursePreviewShell'

const BASE_URL = process.env.NEXT_PUBLIC_BASE_URL ?? 'https://luisysarabachatango.com'

export async function generateMetadata(
  props: { params: Promise<{ courseId: string }> }
): Promise<Metadata> {
  const { courseId } = await props.params;
  const supabase = await createClient();
  const { data: course } = await supabase
    .from('courses')
    .select('title, description, image_url')
    .eq('id', courseId)
    .single();

  if (!course) return { title: 'Curso' };

  return {
    title: course.title,
    description: course.description ?? `Curso de Bachatango: ${course.title}. Aprende con Luis y Sara.`,
    openGraph: {
      title: `${course.title} | Luis y Sara Bachatango`,
      description: course.description ?? `Curso de Bachatango: ${course.title}.`,
      url: `/courses/${courseId}`,
      images: course.image_url ? [{ url: course.image_url, alt: course.title }] : [],
    },
    alternates: { canonical: `/courses/${courseId}` },
  };
}

type CourseDetailRow = {
  id: string;
  title: string;
  description: string | null;
  image_url: string | null;
  course_type: 'membership' | 'complete' | null;
  is_published: boolean;
  year: number | null;
  month: number | null;
  category: string | null;
  price_eur: number | null;
  compare_at_price_eur?: number | null;
  spots_left?: number | null;
};

export default async function CourseDetailPage(props: { params: Promise<{ courseId: string }> }) {
  const params = await props.params;
  const supabase = await createClient()

  // Public-facing data — fetched before auth check so Googlebot sees it.
  const { data: course, error: courseError } = await selectWithOfferColumns<CourseDetailRow>((offerColumns) =>
    supabase
      .from('courses')
      .select(`id, title, description, image_url, course_type, is_published, year, month, category, ${offerColumns}`)
      .eq('id', params.courseId)
      .eq('is_published', true)
      .single(),
  );

  if (courseError || !course) notFound();

  const courseJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'Course',
    name: course.title,
    description: course.description ?? `Curso de Bachatango con Luis y Sara.`,
    url: `${BASE_URL}/courses/${course.id}`,
    provider: {
      '@type': 'Organization',
      name: 'Luis y Sara Bachatango',
      url: BASE_URL,
    },
    ...(course.image_url ? { image: course.image_url } : {}),
  }

  const courseBreadcrumb = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Inicio', item: BASE_URL },
      { '@type': 'ListItem', position: 2, name: 'Cursos', item: `${BASE_URL}/courses` },
      { '@type': 'ListItem', position: 3, name: course.title, item: `${BASE_URL}/courses/${course.id}` },
    ],
  }

  // Public preview path: anonymous users get the shell + CTA to login.
  const user = await getCurrentUser()
  if (!user) {
    return (
      <>
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: safeJsonLd(courseJsonLd) }}
        />
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: safeJsonLd(courseBreadcrumb) }}
        />
        <CoursePreviewShell course={course} />
      </>
    );
  }

  // Authenticated path: full existing logic.
  const [
    { data: lessons, error: lessonsError },
    { data: profile },
    { count: lessonCount },
  ] = await Promise.all([
    supabase.from('lessons')
      .select('id, title, order, release_date, parent_lesson_id, is_published')
      .eq('course_id', params.courseId)
      .order('order', { ascending: true }),
    supabase.from('profiles').select('role, full_name').eq('id', user.id).single(),
    // Cuántas lecciones tiene el curso DE VERDAD. La consulta de arriba pasa por
    // la RLS del paywall, que a quien no ha comprado le deja solo las gratuitas
    // — y el héroe llegaba a anunciar «0 LECCIONES» encima del botón de comprar,
    // mientras /curso-bachatango mostraba el número correcto del mismo curso
    // porque su temario se lee con el service role (utils/courses/curriculum.ts).
    // Solo sale un número: ningún dato de lección cruza este límite.
    createSupabaseAdmin()
      .from('lessons')
      .select('id', { count: 'exact', head: true })
      .eq('course_id', params.courseId)
      .eq('is_published', true),
  ])

  if (lessonsError) console.error('Error fetching lessons:', lessonsError)

  const isAdmin = profile?.role === 'admin'
  const lessonIds = lessons?.map(l => l.id) ?? []

  // Los cursos `complete` no llevan mes/año. Hasta ahora el tipo inferido los
  // dejaba pasar y JS los coaccionaba a 0; se mantiene ese mismo rango (un mes
  // de 1899, que no cubre ninguna suscripción) ahora de forma explícita: el
  // acceso a un `complete` se decide por compra, no por estas fechas.
  const courseYear = course.year ?? 0
  const courseMonth = course.month ?? 0
  const courseFirstDay = new Date(courseYear, courseMonth - 1, 1).toISOString()
  const courseLastDay = new Date(courseYear, courseMonth, 0, 23, 59, 59).toISOString()

  // Batch 2: access checks and progress — run in parallel now that we have course dates and lesson IDs.
  const [
    { data: coursePurchase },
    { data: coveringSubscription },
    progressResult,
    { data: completion },
  ] = await Promise.all([
    supabase.from('course_purchases')
      .select('id')
      .eq('user_id', user.id)
      .eq('course_id', params.courseId)
      .is('refunded_at', null)
      .maybeSingle(),
    supabase.from('subscriptions')
      .select('id')
      .eq('user_id', user.id)
      .in('status', ['active', 'trialing'])
      .lte('current_period_start', courseLastDay)
      .gte('current_period_end', courseFirstDay)
      .maybeSingle(),
    lessonIds.length > 0
      ? supabase.from('lesson_progress')
          .select('lesson_id')
          .eq('user_id', user.id)
          .in('lesson_id', lessonIds)
          .eq('is_completed', true)
      : Promise.resolve({ data: [] }),
    // Certificado ya emitido: el botón del héroe enlaza al documento en vez de
    // volver a pedir el nombre. RLS deja ver solo la fila propia.
    supabase.from('course_completions')
      .select('certificate_code')
      .eq('user_id', user.id)
      .eq('course_id', params.courseId)
      .maybeSingle(),
  ])

  const hasAccess = isAdmin || !!coursePurchase || !!coveringSubscription

  const completedLessonIds = (progressResult.data ?? []).map(p => p.lesson_id)

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: safeJsonLd(courseJsonLd) }}
      />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: safeJsonLd(courseBreadcrumb) }}
      />
      <CourseDetailView
        course={{
          id: course.id,
          title: course.title,
          description: course.description ?? null,
          image_url: course.image_url ?? null,
          month: course.month ?? null,
          year: course.year ?? null,
          course_type: course.course_type ?? 'complete',
          category: course.category ?? null,
          price_eur: course.price_eur ?? null,
          compare_at_price_eur: course.compare_at_price_eur ?? null,
          spots_left: course.spots_left ?? null,
        }}
        lessons={lessons ?? []}
        lessonCount={lessonCount ?? (lessons?.length ?? 0)}
        hasAccess={hasAccess}
        isAdmin={isAdmin}
        completedLessonIds={completedLessonIds}
        certificateIssued={!!completion}
        fullName={profile?.full_name ?? ''}
      />
    </>
  )
}
