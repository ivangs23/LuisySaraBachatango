'use server'

import { revalidatePath, revalidateTag } from 'next/cache'
import { createClient } from '@/utils/supabase/server'
import { requireAdmin } from '@/utils/auth/require-admin'
import { EXTRA_FREE_LESSON_IDS } from '@/utils/courses/extra-free-lessons'

/**
 * Publica una lección o la devuelve a borrador. Quien esconde los borradores es
 * la RLS (supabase/2026_12_lesson_drafts.sql).
 *
 * Una lección publicada nunca cuelga de un borrador: el alumno la vería suelta
 * al final del índice.
 */
export async function setLessonPublished(
  lessonId: string,
  courseId: string,
  publish: boolean,
): Promise<{ error: string } | { ok: true }> {
  await requireAdmin()
  const supabase = await createClient()

  const { data: lesson, error: readError } = await supabase
    .from('lessons')
    .select('id, parent_lesson_id, release_date')
    .eq('id', lessonId)
    .eq('course_id', courseId)
    .maybeSingle()
  if (readError) return { error: 'No se pudo leer la lección. Inténtalo de nuevo.' }
  if (!lesson) return { error: 'La lección ya no existe. Recarga la página.' }

  if (publish && lesson.parent_lesson_id) {
    const { data: parent, error } = await supabase
      .from('lessons')
      .select('is_published')
      .eq('id', lesson.parent_lesson_id)
      .maybeSingle()
    if (error || !parent) return { error: 'No se pudo comprobar la lección principal. Inténtalo de nuevo.' }
    if (!parent.is_published) return { error: 'La lección principal de esta todavía es un borrador. Publícala antes.' }
  }

  if (!publish) {
    if ((EXTRA_FREE_LESSON_IDS as readonly string[]).includes(lessonId)) {
      return { error: 'Esta lección es una de las dos que se mandan por correo a quien pide las clases gratis, así que tiene que seguir publicada.' }
    }
    const { count, error } = await supabase
      .from('lessons')
      .select('id', { count: 'exact', head: true })
      .eq('parent_lesson_id', lessonId)
      .eq('is_published', true)
    if (error) return { error: 'No se pudo comprobar la lección. Inténtalo de nuevo.' }
    if (count) return { error: 'Esta lección tiene otras publicadas dentro. Pásalas antes a borrador.' }
  }

  // La fecha es la de la primera publicación: volver a publicar no la cambia,
  // o la lección se anunciaría otra vez como nueva.
  const update: Record<string, unknown> = { is_published: publish }
  if (publish && !lesson.release_date) update.release_date = new Date().toISOString()

  const { data: updated, error } = await supabase
    .from('lessons')
    .update(update)
    .eq('id', lessonId)
    .eq('course_id', courseId)
    .select('id')
    .maybeSingle()
  if (error) {
    console.error('Publish lesson error:', error)
    return { error: 'No se pudo guardar el cambio. Inténtalo de nuevo.' }
  }
  if (!updated) return { error: 'La lección ya no existe. Recarga la página.' }

  revalidatePath(`/courses/${courseId}`)
  revalidatePath(`/courses/${courseId}/${lessonId}/edit`)
  // Sin esperas: un borrador no puede seguir anunciado desde una caché.
  revalidateTag(`course:${courseId}:lessons`, { expire: 0 })
  revalidateTag('landing-curriculum', { expire: 0 })
  revalidateTag('landing-free-lesson', { expire: 0 })
  return { ok: true }
}
