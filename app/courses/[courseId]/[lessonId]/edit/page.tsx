import { createClient } from '@/utils/supabase/server'
import { notFound, redirect } from 'next/navigation'
import LessonForm from '@/components/LessonForm'
import VideoUploadWidget from '@/components/VideoUploadWidget'
import MuxTracksManager from '@/components/MuxTracksManager'
import AssignmentManager from '@/components/AssignmentManager'
import PublishLessonButton from '@/components/PublishLessonButton'
import DeleteLessonButton from '@/components/DeleteLessonButton'
import { createSupabaseAdmin } from '@/utils/supabase/admin'
import { listMuxTracks } from '@/utils/mux/tracks'
import { updateLesson } from '@/app/courses/actions'
import AdminShell, { AdminPanel } from '../../../_components/AdminShell'

export default async function EditLessonPage(props: {
  params: Promise<{ courseId: string; lessonId: string }>
}) {
  const params = await props.params
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).single()
  if (profile?.role !== 'admin') redirect(`/courses/${params.courseId}`)

  const [{ data: lesson }, { data: topLevelLessons }, { data: assignment }] = await Promise.all([
    supabase
      .from('lessons')
      .select('id, title, description, "order", thumbnail_url, duration, is_free, is_published, mux_asset_id, mux_playback_id, mux_status, mux_upload_id, parent_lesson_id, updated_at')
      .eq('id', params.lessonId)
      .eq('course_id', params.courseId)
      .single(),
    supabase
      .from('lessons')
      .select('id, title, "order"')
      .eq('course_id', params.courseId)
      .is('parent_lesson_id', null)
      .neq('id', params.lessonId)
      .order('order', { ascending: true }),
    supabase
      .from('assignments')
      .select('id, title, description')
      .eq('lesson_id', params.lessonId)
      .maybeSingle(),
  ])

  if (!lesson) notFound()

  // Lo que se perdería al borrar la lección, para decirlo antes. Con el service
  // role (la página ya exige admin): el progreso ajeno no se ve con la sesión.
  const admin = createSupabaseAdmin()
  const [progress, comments, submissions, children] = await Promise.all([
    admin.from('lesson_progress').select('user_id', { count: 'exact', head: true })
      .eq('lesson_id', lesson.id).eq('is_completed', true),
    admin.from('comments').select('id', { count: 'exact', head: true }).eq('lesson_id', lesson.id),
    admin.from('submissions').select('id, assignments!inner(lesson_id)', { count: 'exact', head: true })
      .eq('assignments.lesson_id', lesson.id),
    admin.from('lessons').select('id', { count: 'exact', head: true }).eq('parent_lesson_id', lesson.id),
  ])
  const hasTracks = lesson.mux_status === 'ready' && !!lesson.mux_asset_id

  const tracks = lesson.mux_asset_id ? await listMuxTracks(lesson.mux_asset_id) : []
  const muxStatus = (lesson.mux_status ?? 'pending_upload') as
    | 'pending_upload'
    | 'preparing'
    | 'ready'
    | 'errored'

  const statusLabel: Record<typeof muxStatus, string> = {
    pending_upload: 'SIN VÍDEO',
    preparing: 'PROCESANDO',
    ready: 'LISTO',
    errored: 'ERROR',
  }

  return (
    <AdminShell
      chapter="ADMIN · LECCIÓN"
      eyebrow="EDITAR · LECCIÓN"
      title={`Editar ${lesson.title ?? 'Lección'}`}
      intro="Edita los datos, sube o reemplaza el vídeo, gestiona pistas y tareas asociadas. Cada bloque se guarda de forma independiente."
      back={{ href: `/courses/${params.courseId}/${params.lessonId}`, label: 'Volver a la lección' }}
      meta={[
        { label: lesson.is_published ? 'PUBLICADA' : 'BORRADOR' },
        { icon: 'file', label: `Vídeo: ${statusLabel[muxStatus]}` },
        { label: lesson.is_free ? 'GRATUITA' : 'PREMIUM' },
      ]}
    >
      <AdminPanel
        number="01"
        title="Visibilidad"
        subtitle="Quién ve esta lección ahora mismo."
      >
        <PublishLessonButton
          lessonId={lesson.id}
          courseId={params.courseId}
          isPublished={lesson.is_published}
          hasVideo={muxStatus === 'ready'}
        />
      </AdminPanel>

      <AdminPanel
        number="02"
        title="Información de la lección"
        subtitle="Título, descripción, posición en el índice y jerarquía."
      >
        <LessonForm
          courseId={params.courseId}
          initialData={lesson}
          availableParents={topLevelLessons ?? []}
          action={updateLesson}
        />
      </AdminPanel>

      <AdminPanel
        number="03"
        title="Vídeo de la lección"
        subtitle="Sube el archivo a Mux. El vídeo se procesa en segundo plano y el reproductor se activa cuando esté listo."
      >
        <VideoUploadWidget
          lessonId={lesson.id}
          currentStatus={muxStatus}
          currentPlaybackId={lesson.mux_playback_id}
          hasPendingUpload={!!lesson.mux_upload_id}
        />
      </AdminPanel>

      {hasTracks && (
        <AdminPanel
          number="04"
          title="Subtítulos y pistas"
          subtitle="Añade pistas de subtítulos generadas o subidas. Los alumnos podrán activarlas desde el reproductor."
        >
          <MuxTracksManager lessonId={lesson.id} tracks={tracks} />
        </AdminPanel>
      )}

      <AdminPanel
        number={hasTracks ? '05' : '04'}
        title="Tarea asociada"
        subtitle="Crea una tarea opcional para que los alumnos entreguen práctica al terminar esta lección."
      >
        <AssignmentManager
          lessonId={params.lessonId}
          courseId={params.courseId}
          assignment={assignment ?? null}
        />
      </AdminPanel>

      <AdminPanel
        number={hasTracks ? '06' : '05'}
        title="Borrar la lección"
        subtitle="Se borra para siempre, con su vídeo. No se puede deshacer."
      >
        <DeleteLessonButton
          lessonId={lesson.id}
          courseId={params.courseId}
          title={lesson.title}
          isFree={!!lesson.is_free}
          counts={{
            completed: progress.count ?? null,
            comments: comments.count ?? null,
            submissions: submissions.count ?? null,
            children: children.count ?? null,
          }}
        />
      </AdminPanel>
    </AdminShell>
  )
}
