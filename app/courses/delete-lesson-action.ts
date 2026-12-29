'use server'

import { revalidatePath, revalidateTag } from 'next/cache'
import { createClient } from '@/utils/supabase/server'
import { requireAdmin } from '@/utils/auth/require-admin'
import { deleteAsset, discardUpload } from '@/utils/mux/lesson-video'
import { EXTRA_FREE_LESSON_IDS } from '@/utils/courses/extra-free-lessons'

/**
 * Borra una lección y su vídeo de Mux. La base de datos arrastra el progreso,
 * los comentarios, la tarea y sus entregas (ON DELETE CASCADE).
 */
export async function deleteLesson(lessonId: string, courseId: string): Promise<{ error: string } | { redirectTo: string }> {
  await requireAdmin()
  const supabase = await createClient()

  const { data: lesson } = await supabase
    .from('lessons')
    .select('id, mux_asset_id, mux_upload_id, courses(is_published)')
    .eq('id', lessonId)
    .eq('course_id', courseId)
    .maybeSingle()
  if (!lesson) return { error: 'La lección ya no existe. Recarga la página.' }

  if ((EXTRA_FREE_LESSON_IDS as readonly string[]).includes(lessonId)) {
    return { error: 'Esta lección es una de las dos que se mandan por correo a quien pide las clases gratis: borrarla rompería esos correos.' }
  }

  // Al borrar la principal, sus partes quedarían sueltas en el índice del curso.
  const { count: children, error: childrenError } = await supabase
    .from('lessons')
    .select('id', { count: 'exact', head: true })
    .eq('parent_lesson_id', lessonId)
  if (childrenError) return { error: 'No se pudo comprobar la lección. Inténtalo de nuevo.' }
  if (children) return { error: 'Esta lección tiene otras dentro. Bórralas o muévelas antes.' }

  const { data: deleted, error } = await supabase
    .from('lessons')
    .delete()
    .eq('id', lessonId)
    .eq('course_id', courseId)
    .select('mux_asset_id, mux_upload_id')
    .maybeSingle()
  if (error) {
    console.error('Delete lesson error:', error)
    return { error: 'No se pudo borrar la lección. Inténtalo de nuevo.' }
  }
  if (!deleted) return { error: 'La lección ya no existe. Recarga la página.' }

  // Mux al final: si fallara antes el borrado, la lección se quedaría sin vídeo.
  if (deleted.mux_upload_id) await discardUpload(deleted.mux_upload_id, deleted.mux_asset_id)
  if (deleted.mux_asset_id) await deleteAsset(deleted.mux_asset_id)

  revalidatePath(`/courses/${courseId}`)
  revalidateTag(`course:${courseId}:lessons`, 'max')
  revalidateTag('landing-curriculum', { expire: 0 })
  revalidateTag('landing-free-lesson', { expire: 0 })

  // La ficha de un curso oculto da 404 también al admin.
  const course = lesson.courses as { is_published?: boolean } | { is_published?: boolean }[] | null
  const isPublished = (Array.isArray(course) ? course[0] : course)?.is_published
  return { redirectTo: isPublished ? `/courses/${courseId}` : '/admin/cursos' }
}
