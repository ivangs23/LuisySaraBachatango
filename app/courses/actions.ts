'use server'

import { createClient } from '@/utils/supabase/server'
import { createSupabaseAdmin } from '@/utils/supabase/admin'
import { revalidatePath, revalidateTag } from 'next/cache'
import { redirect } from 'next/navigation'
import { requireAdmin } from '@/utils/auth/require-admin'
import { hasCourseAccess } from '@/utils/auth/course-access'
import { sanitizeUrl } from '@/utils/sanitize'
import { notify } from '@/utils/notifications/server'

export async function createLesson(formData: FormData) {
  await requireAdmin()
  const supabase = await createClient()

  const courseId = formData.get('courseId') as string
  const title = formData.get('title') as string
  const description = formData.get('description') as string
  const order = parseInt(formData.get('order') as string)
  if (isNaN(order) || order < 1) return { error: 'El orden de la lección debe ser un número positivo' }
  if (!title?.trim() || title.length > 200) return { error: 'invalid_title' }
  if (description && description.length > 5000) return { error: 'description_too_long' }

  const thumbnailUrl = formData.get('thumbnailUrl') as string
  const durationRaw = formData.get('duration') ? parseInt(formData.get('duration') as string) : null
  const duration = durationRaw !== null && isNaN(durationRaw) ? null : durationRaw
  const isFree = formData.get('isFree') === 'on'
  const parentLessonId = (formData.get('parentLessonId') as string | null) || null

  const { data: inserted, error } = await supabase
    .from('lessons')
    .insert({
      course_id: courseId,
      title,
      description,
      "order": order,
      // Nace en borrador; la fecha la pone setLessonPublished al publicarla.
      is_published: false,
      release_date: null,
      thumbnail_url: thumbnailUrl || null,
      duration,
      is_free: isFree,
      parent_lesson_id: parentLessonId,
      mux_status: 'pending_upload',
    })
    .select('id')
    .single()

  if (error) {
    console.error('Create lesson error:', error)
    return { error: error.message }
  }

  revalidatePath(`/courses/${courseId}`)
  revalidateTag(`course:${courseId}:lessons`, 'max')
  // La landing anuncia el temario y la clase gratis desde una caché de 5
  // minutos; sin esto un módulo nuevo tardaría en aparecer en la página
  // que vende.
  revalidateTag('landing-curriculum', 'max')
  revalidateTag('landing-free-lesson', 'max')
  redirect(`/courses/${courseId}/${inserted.id}/edit`)
}

export async function updateLesson(formData: FormData) {
  await requireAdmin()
  const supabase = await createClient()

  const lessonId = formData.get('lessonId') as string
  const courseId = formData.get('courseId') as string
  const title = formData.get('title') as string
  const description = formData.get('description') as string
  const order = parseInt(formData.get('order') as string)
  if (isNaN(order) || order < 1) return { error: 'El orden de la lección debe ser un número positivo' }
  if (!title?.trim() || title.length > 200) return { error: 'invalid_title' }
  if (description && description.length > 5000) return { error: 'description_too_long' }
  const thumbnailUrl = formData.get('thumbnailUrl') as string
  const durationRaw = formData.get('duration') ? parseInt(formData.get('duration') as string) : null
  const duration = durationRaw !== null && isNaN(durationRaw) ? null : durationRaw
  const isFree = formData.get('isFree') === 'on'
  const parentLessonId = (formData.get('parentLessonId') as string | null) || null
  const expectedUpdatedAt = formData.get('expectedUpdatedAt') as string | null

  // Una lección publicada no puede colgar de un borrador (ver setLessonPublished).
  if (parentLessonId) {
    const { data: pair, error: pairError } = await supabase
      .from('lessons')
      .select('id, is_published')
      .in('id', [lessonId, parentLessonId])
    if (pairError) return { error: 'No se pudo comprobar la lección padre. Inténtalo de nuevo.' }
    const published = (id: string) => pair?.find((l) => l.id === id)?.is_published
    if (published(lessonId) && published(parentLessonId) === false) {
      return { error: 'La lección padre es un borrador. Publícala antes, o pasa esta a borrador.' }
    }
  }

  const update: Record<string, unknown> = {
    title,
    description,
    "order": order,
    duration,
    is_free: isFree,
    parent_lesson_id: parentLessonId,
    updated_at: new Date().toISOString(),
  }
  if (thumbnailUrl) update.thumbnail_url = thumbnailUrl

  let query = supabase
    .from('lessons')
    .update(update)
    .eq('id', lessonId)

  if (expectedUpdatedAt) {
    query = query.eq('updated_at', expectedUpdatedAt)
  }

  const { data, error } = await query.select('id').maybeSingle()

  if (error) {
    console.error('Update lesson error:', error)
    return { error: error.message }
  }

  if (expectedUpdatedAt && !data) {
    return { error: 'concurrent_update' }
  }

  revalidatePath(`/courses/${courseId}`)
  revalidatePath(`/courses/${courseId}/${lessonId}/edit`)
  revalidateTag(`course:${courseId}:lessons`, 'max')
  // La landing anuncia el temario y la clase gratis desde una caché de 5
  // minutos; sin esto un módulo nuevo tardaría en aparecer en la página
  // que vende.
  revalidateTag('landing-curriculum', 'max')
  revalidateTag('landing-free-lesson', 'max')
}

async function uploadCourseImage(supabase: Awaited<ReturnType<typeof createClient>>, imageFile: File): Promise<{ url: string } | { error: string }> {
  const ALLOWED_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif']
  const MAX_SIZE = 5 * 1024 * 1024 // 5MB

  if (!ALLOWED_TYPES.includes(imageFile.type)) {
    return { error: 'Tipo de archivo no permitido. Solo se aceptan imágenes (JPG, PNG, WebP, GIF).' }
  }
  if (imageFile.size > MAX_SIZE) {
    return { error: 'El archivo es demasiado grande. El tamaño máximo es 5MB.' }
  }

  const fileExt = imageFile.name.split('.').pop()
  const fileName = `${crypto.randomUUID()}.${fileExt}`
  const filePath = `course-covers/${fileName}`

  const { error: uploadError } = await supabase.storage
    .from('thumbnails')
    .upload(filePath, imageFile, {
      // El nombre lleva un UUID, así que el objeto es inmutable: nunca se
      // sobrescribe, se sube uno nuevo. Sin esto Supabase servía la portada
      // con `cache-control: no-cache` y se volvía a descargar en cada visita.
      cacheControl: '31536000',
    })

  if (uploadError) return { error: uploadError.message }

  const { data: { publicUrl } } = supabase.storage.from('thumbnails').getPublicUrl(filePath)
  return { url: publicUrl }
}

export async function createCourse(formData: FormData) {
  await requireAdmin()
  const supabase = await createClient()

  const courseType = (formData.get('courseType') as string) || 'membership'
  const title = formData.get('title') as string
  const description = formData.get('description') as string
  const isPublished = formData.get('isPublished') === 'on'
  const imageFile = formData.get('image') as File
  const priceEurRaw = formData.get('priceEur') as string
  const compareAtPriceEurRaw = formData.get('compareAtPriceEur') as string
  const spotsLeftRaw = formData.get('spotsLeft') as string
  const category = (formData.get('category') as string) || null

  const yearRaw = formData.get('year') as string
  const monthRaw = formData.get('month') as string
  const year = yearRaw ? parseInt(yearRaw) : null
  const month = monthRaw ? parseInt(monthRaw) : null
  const priceEur = priceEurRaw ? parseInt(priceEurRaw) : null
  // Oferta: ambos opcionales. `compare_at_price_eur` sólo se pinta si supera al
  // precio real (lo filtra buildOffer), y `spots_left` es un número manual.
  const compareAtPriceEur = compareAtPriceEurRaw ? parseInt(compareAtPriceEurRaw) : null
  const spotsLeft = spotsLeftRaw ? parseInt(spotsLeftRaw) : null

  if (!title?.trim() || title.length > 200) return { error: 'invalid_title' }
  if (description && description.length > 5000) return { error: 'description_too_long' }
  if (priceEur !== null && (priceEur < 0 || priceEur > 9999)) return { error: 'invalid_price' }
  if (compareAtPriceEur !== null && (Number.isNaN(compareAtPriceEur) || compareAtPriceEur < 0 || compareAtPriceEur > 9999)) return { error: 'invalid_compare_at_price' }
  if (spotsLeft !== null && (Number.isNaN(spotsLeft) || spotsLeft < 0 || spotsLeft > 9999)) return { error: 'invalid_spots_left' }
  if (year !== null && (year < 2020 || year > 2100)) return { error: 'invalid_year' }
  if (month !== null && (month < 1 || month > 12)) return { error: 'invalid_month' }

  let imageUrl = ''
  if (imageFile && imageFile.size > 0) {
    const result = await uploadCourseImage(supabase, imageFile)
    if ('error' in result) return { error: result.error }
    imageUrl = result.url
  }

  const { error } = await supabase.from('courses').insert({
    title,
    description,
    year,
    month,
    is_published: isPublished,
    image_url: imageUrl,
    course_type: courseType,
    category,
    price_eur: priceEur,
    compare_at_price_eur: compareAtPriceEur,
    spots_left: spotsLeft,
  })

  if (error) {
    console.error('Create course error:', error)
    return { error: error.message }
  }

  revalidatePath('/courses')
  redirect('/courses')
}

export async function updateCourse(formData: FormData) {
  await requireAdmin()
  const supabase = await createClient()

  const courseId = formData.get('courseId') as string
  const courseType = (formData.get('courseType') as string) || 'membership'
  const title = formData.get('title') as string
  const description = formData.get('description') as string
  const isPublished = formData.get('isPublished') === 'on'
  const imageFile = formData.get('image') as File
  const imageUrlProp = (formData.get('imageUrl') as string) || ''
  const priceEurRaw = formData.get('priceEur') as string
  const compareAtPriceEurRaw = formData.get('compareAtPriceEur') as string
  const spotsLeftRaw = formData.get('spotsLeft') as string
  const category = (formData.get('category') as string) || null

  const yearRaw = formData.get('year') as string
  const monthRaw = formData.get('month') as string
  const year = yearRaw ? parseInt(yearRaw) : null
  const month = monthRaw ? parseInt(monthRaw) : null
  const priceEur = priceEurRaw ? parseInt(priceEurRaw) : null
  // Oferta: ambos opcionales. `compare_at_price_eur` sólo se pinta si supera al
  // precio real (lo filtra buildOffer), y `spots_left` es un número manual.
  const compareAtPriceEur = compareAtPriceEurRaw ? parseInt(compareAtPriceEurRaw) : null
  const spotsLeft = spotsLeftRaw ? parseInt(spotsLeftRaw) : null

  if (!title?.trim() || title.length > 200) return { error: 'invalid_title' }
  if (description && description.length > 5000) return { error: 'description_too_long' }
  if (priceEur !== null && (priceEur < 0 || priceEur > 9999)) return { error: 'invalid_price' }
  if (compareAtPriceEur !== null && (Number.isNaN(compareAtPriceEur) || compareAtPriceEur < 0 || compareAtPriceEur > 9999)) return { error: 'invalid_compare_at_price' }
  if (spotsLeft !== null && (Number.isNaN(spotsLeft) || spotsLeft < 0 || spotsLeft > 9999)) return { error: 'invalid_spots_left' }
  if (year !== null && (year < 2020 || year > 2100)) return { error: 'invalid_year' }
  if (month !== null && (month < 1 || month > 12)) return { error: 'invalid_month' }

  let imageUrl = imageUrlProp
  if (imageFile && imageFile.size > 0) {
    const result = await uploadCourseImage(supabase, imageFile)
    if ('error' in result) return { error: result.error }
    imageUrl = result.url
  }

  const { error } = await supabase
    .from('courses')
    .update({
      title,
      description,
      year,
      month,
      is_published: isPublished,
      image_url: imageUrl,
      course_type: courseType,
      category,
      price_eur: priceEur,
    compare_at_price_eur: compareAtPriceEur,
    spots_left: spotsLeft,
    })
    .eq('id', courseId)

  if (error) {
    console.error('Update course error:', error)
    return { error: error.message }
  }

  revalidatePath('/courses')
  revalidatePath(`/courses/${courseId}`)
  // El precio anunciado sale de una caché de 5 minutos; el que cobra Stripe,
  // de una lectura fresca. Sin esta línea los dos pueden separarse.
  revalidateTag('landing-course', 'max')
  redirect(`/courses/${courseId}`)
}

// ─── Assignment actions ──────────────────────────────────────────────��─────

export async function createAssignment(lessonId: string, courseId: string, title: string, description: string) {
  await requireAdmin()
  if (!title?.trim() || title.length > 200) return { error: 'invalid_title' }
  if (description && description.length > 5000) return { error: 'description_too_long' }
  const supabase = await createClient()

  // Verify the lesson actually belongs to this course
  const { data: lesson } = await supabase
    .from('lessons')
    .select('id')
    .eq('id', lessonId)
    .eq('course_id', courseId)
    .maybeSingle()

  if (!lesson) throw new Error('Lesson not found in this course')

  const { error } = await supabase
    .from('assignments')
    .insert({ lesson_id: lessonId, course_id: courseId, title, description })

  if (error) {
    console.error('Error creating assignment:', error)
    return { error: error.message }
  }

  revalidatePath(`/courses/${courseId}/${lessonId}`)
  revalidatePath(`/courses/${courseId}/${lessonId}/edit`)
}

export async function updateAssignment(assignmentId: string, title: string, description: string, courseId: string, lessonId: string) {
  await requireAdmin()
  if (!title?.trim() || title.length > 200) return { error: 'invalid_title' }
  if (description && description.length > 5000) return { error: 'description_too_long' }
  const supabase = await createClient()

  // Ownership: confirm assignment belongs to lessonId.
  const { data: assignment } = await supabase
    .from('assignments')
    .select('lesson_id')
    .eq('id', assignmentId)
    .single()

  if (!assignment) return { error: 'assignment_not_found' }
  if (assignment.lesson_id !== lessonId) return { error: 'assignment_mismatch' }

  const { error } = await supabase
    .from('assignments')
    .update({ title, description })
    .eq('id', assignmentId)

  if (error) {
    console.error('Error updating assignment:', error)
    return { error: error.message }
  }

  revalidatePath(`/courses/${courseId}/${lessonId}`)
  revalidatePath(`/courses/${courseId}/${lessonId}/edit`)
}

export async function deleteAssignment(assignmentId: string, courseId: string, lessonId: string) {
  await requireAdmin()
  const supabase = await createClient()

  // Ownership: confirm assignment belongs to lessonId.
  const { data: assignment } = await supabase
    .from('assignments')
    .select('lesson_id')
    .eq('id', assignmentId)
    .single()

  if (!assignment) return { error: 'assignment_not_found' }
  if (assignment.lesson_id !== lessonId) return { error: 'assignment_mismatch' }

  const { error } = await supabase.from('assignments').delete().eq('id', assignmentId)

  if (error) {
    console.error('Error deleting assignment:', error)
    return { error: error.message }
  }

  revalidatePath(`/courses/${courseId}/${lessonId}`)
  revalidatePath(`/courses/${courseId}/${lessonId}/edit`)
}

// ─── Submission actions ────────────────────────────────────────────────────

export async function submitAssignment(assignmentId: string, textContent: string, fileUrl: string | null) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  // Resolve assignment → lesson → course and verify access.
  const { data: assignment } = await supabase
    .from('assignments')
    .select('lesson_id, lessons(course_id)')
    .eq('id', assignmentId)
    .single()

  const courseId = (assignment?.lessons as { course_id?: string } | null)?.course_id
  if (!courseId) {
    return { error: 'assignment_not_found' }
  }

  if (!(await hasCourseAccess(user.id, courseId))) {
    return { error: 'forbidden' }
  }

  // fileUrl is member-supplied and later rendered as an <a href> on the admin
  // submissions page — reject anything that isn't a safe https URL to prevent a
  // stored javascript:-scheme XSS that would execute as the reviewing admin.
  let safeFileUrl: string | null = null
  if (fileUrl != null && fileUrl !== '') {
    safeFileUrl = sanitizeUrl(fileUrl)
    if (!safeFileUrl) return { error: 'invalid_file' }
  }

  // onConflict es imprescindible: sin él, PostgREST resuelve el upsert contra
  // la PK (id, ausente del payload) y una re-entrega chocaría con el
  // UNIQUE(assignment_id, user_id) devolviendo 23505 en vez de actualizar.
  const { error } = await supabase
    .from('submissions')
    .upsert({
      assignment_id: assignmentId,
      user_id: user.id,
      text_content: textContent || null,
      file_url: safeFileUrl,
      status: 'pending',
      updated_at: new Date().toISOString(),
    }, { onConflict: 'assignment_id,user_id' })

  if (error) {
    console.error('Error submitting assignment:', error)
    return { error: error.message }
  }

  return { success: true }
}

export async function gradeSubmission(
  submissionId: string,
  grade: string,
  feedback: string,
  courseId: string,
  lessonId: string,
  submittedUserId: string,
) {
  const admin = await requireAdmin()
  const supabase = await createClient()
  const adminSupabase = createSupabaseAdmin()

  // Verify submission belongs to the claimed courseId via:
  // submissions.assignment_id → assignments.lesson_id → lessons.course_id
  const { data: ownership } = await supabase
    .from('submissions')
    .select('assignments(lessons(course_id))')
    .eq('id', submissionId)
    .single()

  if (!ownership) {
    return { error: 'submission_not_found' }
  }

  const submissionCourseId =
    (ownership.assignments as { lessons?: { course_id?: string } } | null)
      ?.lessons?.course_id

  if (submissionCourseId !== courseId) {
    return { error: 'submission_mismatch' }
  }

  // Grade/feedback are written via the service-role client: the submissions
  // UPDATE grant to `authenticated` no longer covers these columns (see
  // supabase/2026_07_submissions_grade_lockdown.sql). Authorization is still
  // enforced in-app via requireAdmin() + the ownership check above.
  const { error } = await adminSupabase
    .from('submissions')
    .update({ grade, feedback, status: 'reviewed', updated_at: new Date().toISOString() })
    .eq('id', submissionId)

  if (error) {
    console.error('Error grading submission:', error)
    return { error: error.message }
  }

  // Avisar al alumno.
  //
  // Antes esto era un `upsert` con `onConflict: 'user_id,type,entity_type,entity_id'`,
  // y nunca funcionó: el único índice único sobre esas columnas es PARCIAL
  // (`notifications_dedupe_key ... WHERE entity_type IS NOT NULL AND entity_id
  // IS NOT NULL`), y Postgres no puede inferir un índice parcial desde una lista
  // de columnas pelada. Lanza 42P10 al planificar, en la PRIMERA corrección,
  // antes de que exista ningún conflicto. El resultado se descartaba, así que la
  // interfaz decía «alumno notificado» y no se había notificado a nadie nunca.
  //
  // `notify()` va por la RPC `upsert_notification`, que repite el predicado del
  // índice, registra los fallos y deja el título a NotificationBell — que lo
  // traduce, en vez del castellano fijo que recibían los alumnos de fr/de/it/ja.
  await notify({
    recipientId: submittedUserId,
    actorId: admin.id,
    type: 'assignment_graded',
    entityType: 'submission',
    entityId: submissionId,
    link: `/courses/${courseId}/${lessonId}`,
  })

  revalidatePath(`/courses/${courseId}/${lessonId}/submissions`)
}

// ─── Assignment file upload ────────────────────────────────────────────────

const ALLOWED_SUBMISSION_TYPES = [
  'image/jpeg', 'image/png', 'image/webp', 'image/gif',
  'application/pdf',
  'video/mp4', 'video/webm',
]
const MAX_SUBMISSION_SIZE = 50 * 1024 * 1024 // 50 MB

export async function uploadAssignmentFile(
  assignmentId: string,
  file: File,
): Promise<{ fileUrl?: string; error?: string }> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'auth' }

  if (!ALLOWED_SUBMISSION_TYPES.includes(file.type)) {
    return { error: 'unsupported_type' }
  }
  if (file.size > MAX_SUBMISSION_SIZE) {
    return { error: 'too_large' }
  }

  // Verify access via assignment → lesson → course chain.
  const { data: assignment } = await supabase
    .from('assignments')
    .select('lesson_id, lessons(course_id)')
    .eq('id', assignmentId)
    .single()

  const courseId = (assignment?.lessons as { course_id?: string } | null)?.course_id
  if (!courseId) return { error: 'assignment_not_found' }
  if (!(await hasCourseAccess(user.id, courseId))) return { error: 'forbidden' }

  // Sanitize extension: take only the last segment, alphanumeric+lowercase only.
  const rawExt = file.name.split('.').pop() ?? 'bin'
  const ext = rawExt.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'bin'
  const fileName = `${user.id}/${assignmentId}/${Date.now()}.${ext}`

  const { error: uploadError } = await supabase.storage
    .from('submissions')
    .upload(fileName, file, { upsert: true })

  if (uploadError) {
    console.error('uploadAssignmentFile error', uploadError)
    return { error: uploadError.message }
  }

  return { fileUrl: `storage://submissions/${fileName}` }
}

// ─── Lesson progress ───────────────────────────────────────────────────────

export async function markLessonAsCompleted(courseId: string, lessonId: string) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()

  if (!user) return

  if (!(await hasCourseAccess(user.id, courseId))) {
    return { error: 'forbidden' }
  }

  // Verify the lesson actually belongs to this course (defense in depth
  // against a forged courseId/lessonId pair where the user has access to
  // courseId but lessonId is in a different course).
  const { data: lesson } = await supabase
    .from('lessons')
    .select('course_id')
    .eq('id', lessonId)
    .maybeSingle()

  if (!lesson || lesson.course_id !== courseId) {
    return { error: 'lesson_mismatch' }
  }

  const { error } = await supabase
    .from('lesson_progress')
    .upsert({
      user_id: user.id,
      lesson_id: lessonId,
      is_completed: true,
      updated_at: new Date().toISOString()
    })

  if (error) {
    console.error('Error marking lesson complete:', error)
    return { error: error.message }
  }

  revalidatePath(`/courses/${courseId}/${lessonId}`)
  revalidatePath(`/courses/${courseId}`)
}
