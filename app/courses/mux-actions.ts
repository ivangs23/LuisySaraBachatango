'use server'

import { createClient } from '@/utils/supabase/server'
import { requireAdmin as requireAdminGuard, AdminGuardError } from '@/utils/auth/require-admin'
import { mux } from '@/utils/mux/server'
import { deleteAsset, discardUpload } from '@/utils/mux/lesson-video'
import {
  buildDirectUploadParams,
  buildAudioTrackPayload,
  buildSubtitleTrackPayload,
  validateLanguageCode,
} from '@/utils/mux/validation'
import { normalizeVtt } from '@/utils/vtt'
import { revalidatePath } from 'next/cache'

// Thin local adapter: delegates the actual admin check to the shared,
// canonical guard (@/utils/auth/require-admin) so there is a single source
// of truth for "is this user an admin", but preserves the `{ supabase, error }`
// return shape every action below (and MuxTracksManager.tsx) already depends on.
async function requireAdmin() {
  const supabase = await createClient()
  try {
    await requireAdminGuard()
    return { supabase, error: null }
  } catch (err) {
    if (err instanceof AdminGuardError) {
      return err.reason === 'unauthenticated'
        ? { supabase, error: 'Unauthorized' as const }
        : { supabase, error: 'Forbidden' as const }
    }
    throw err
  }
}

/**
 * Prepara la subida de un vídeo. Si la lección ya tiene uno publicado, sigue
 * publicado hasta que el nuevo esté listo (ver utils/mux/lesson-video.ts).
 */
export async function createMuxUpload(lessonId: string, origin: string) {
  const { supabase, error } = await requireAdmin()
  if (error) return { error }

  const { data: lesson } = await supabase
    .from('lessons')
    .select('id, mux_asset_id, mux_upload_id, mux_status, course_id')
    .eq('id', lessonId)
    .single()
  if (!lesson) return { error: 'Lección no encontrada' }

  let upload
  try {
    upload = await mux.video.uploads.create(buildDirectUploadParams(origin, lessonId))
  } catch (err) {
    console.error('[createMuxUpload] Mux no respondió:', err)
    return { error: 'No se pudo preparar la subida. Inténtalo de nuevo.' }
  }

  const replacing = lesson.mux_status === 'ready' && !!lesson.mux_asset_id
  const { data: saved, error: dbErr } = await supabase
    .from('lessons')
    .update(
      replacing
        ? { mux_upload_id: upload.id }
        : { mux_upload_id: upload.id, mux_asset_id: null, mux_playback_id: null, mux_status: 'preparing' },
    )
    .eq('id', lessonId)
    .select('mux_asset_id')
    .single()

  if (dbErr) {
    await discardUpload(upload.id, null)
    return { error: dbErr.message }
  }

  // Lo que quedara de un intento anterior. `saved` y no `lesson`: si aquel
  // intento se publicó entre medias, su vídeo es ahora el bueno.
  if (lesson.mux_upload_id) await discardUpload(lesson.mux_upload_id, saved.mux_asset_id)
  if (!replacing && lesson.mux_asset_id) await deleteAsset(lesson.mux_asset_id)

  revalidatePath(`/courses/${lesson.course_id}/${lessonId}/edit`)

  return { uploadUrl: upload.url, uploadId: upload.id }
}

/** Cancela la subida en curso. Un vídeo ya publicado no se toca. */
export async function cancelMuxUpload(lessonId: string) {
  const { supabase, error } = await requireAdmin()
  if (error) return { error }

  const { data: lesson } = await supabase
    .from('lessons')
    .select('id, mux_upload_id, mux_asset_id, mux_status, course_id')
    .eq('id', lessonId)
    .single()
  if (!lesson) return { error: 'Lección no encontrada' }

  const published = lesson.mux_status === 'ready' && !!lesson.mux_asset_id
  const uploadId = lesson.mux_upload_id as string | null
  if (published && !uploadId) return { success: true as const }

  // Primero la fila, con la subida como condición: si justo ahora se está
  // publicando, no se borra de Mux un vídeo que ya ven los alumnos.
  const update = supabase
    .from('lessons')
    .update(
      published
        ? { mux_upload_id: null }
        : { mux_asset_id: null, mux_playback_id: null, mux_upload_id: null, mux_status: 'pending_upload' },
    )
    .eq('id', lessonId)
  const { data: cleared, error: dbErr } = await (uploadId ? update.eq('mux_upload_id', uploadId) : update).select('id')

  if (dbErr) return { error: dbErr.message }

  if ((cleared ?? []).length > 0) {
    if (uploadId) await discardUpload(uploadId, published ? lesson.mux_asset_id : null)
    else if (!published && lesson.mux_asset_id) await deleteAsset(lesson.mux_asset_id)
  }

  revalidatePath(`/courses/${lesson.course_id}/${lessonId}/edit`)
  return { success: true as const }
}

export async function addMuxAudioTrack(
  lessonId: string,
  languageCode: string,
  name: string,
  fileUrl: string,
) {
  const langErr = validateLanguageCode(languageCode)
  if (langErr) return { error: langErr }

  const { supabase, error } = await requireAdmin()
  if (error) return { error }

  const { data: lesson } = await supabase
    .from('lessons')
    .select('mux_asset_id, course_id')
    .eq('id', lessonId)
    .single()
  if (!lesson?.mux_asset_id) return { error: 'La lección no tiene un asset de Mux listo.' }

  try {
    const track = await mux.video.assets.createTrack(
      lesson.mux_asset_id,
      buildAudioTrackPayload(fileUrl, languageCode, name),
    )
    revalidatePath(`/courses/${lesson.course_id}/${lessonId}/edit`)
    return { trackId: track.id, status: track.status }
  } catch (err) {
    console.error('addMuxAudioTrack error:', err)
    return { error: 'No se pudo crear la pista de audio.' }
  }
}

export async function addMuxTextTrack(
  lessonId: string,
  languageCode: string,
  name: string,
  fileUrl: string,
) {
  const langErr = validateLanguageCode(languageCode)
  if (langErr) return { error: langErr }

  const { supabase, error } = await requireAdmin()
  if (error) return { error }

  const { data: lesson } = await supabase
    .from('lessons')
    .select('mux_asset_id, course_id')
    .eq('id', lessonId)
    .single()
  if (!lesson?.mux_asset_id) return { error: 'La lección no tiene un asset de Mux listo.' }

  // SSRF guard: fileUrl is admin-supplied and we fetch it server-side below
  // (to normalize the VTT). Only allow the Supabase Storage host it's meant
  // to come from (MuxTracksManager.tsx always uploads to the
  // `mux-track-sources` bucket first) — reject anything else before fetching.
  let fileOrigin: string
  try {
    fileOrigin = new URL(fileUrl).origin
  } catch {
    return { error: 'URL de archivo inválida.' }
  }
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
  const allowedOrigin = supabaseUrl ? new URL(supabaseUrl).origin : null
  if (!allowedOrigin || fileOrigin !== allowedOrigin) {
    console.error('addMuxTextTrack: fileUrl origin rejected (SSRF guard)', { fileUrl })
    return { error: 'URL de archivo no permitida.' }
  }

  // Fetch the VTT, normalize it (handles DaVinci 01:00:00 offset + strips
  // invalid <font> tags). If the content changed, upload the normalized
  // version and point Mux at that URL instead.
  const MAX_VTT_SIZE = 5 * 1024 * 1024 // 5MB — VTT files are tiny in practice
  let trackUrl = fileUrl
  try {
    const res = await fetch(fileUrl)
    if (res.ok) {
      const contentLength = res.headers.get('content-length')
      if (contentLength && Number.parseInt(contentLength, 10) > MAX_VTT_SIZE) {
        console.error('VTT file too large (Content-Length)', { fileUrl, contentLength })
        // Skip normalization; keep original URL.
      } else {
        const text = await res.text()
        if (text.length > MAX_VTT_SIZE) {
          console.error('VTT file body too large', { fileUrl, size: text.length })
        } else {
          const { normalized, changed } = normalizeVtt(text)
          if (changed) {
            const prefix = '/storage/v1/object/public/mux-track-sources/'
            const idx = new URL(fileUrl).pathname.indexOf(prefix)
            if (idx >= 0) {
              const originalPath = new URL(fileUrl).pathname.slice(idx + prefix.length)
              const normalizedPath = originalPath.replace(/\.vtt$/i, '.normalized.vtt')
              const { error: upErr } = await supabase.storage
                .from('mux-track-sources')
                .upload(normalizedPath, normalized, { contentType: 'text/vtt', upsert: true })
              if (!upErr) {
                trackUrl = supabase.storage.from('mux-track-sources').getPublicUrl(normalizedPath).data.publicUrl
              } else {
                console.warn('VTT normalization upload failed, using original URL:', upErr.message)
              }
            }
          }
        }
      }
    }
  } catch (e) {
    console.warn('VTT normalization skipped:', e)
  }

  try {
    const track = await mux.video.assets.createTrack(
      lesson.mux_asset_id,
      buildSubtitleTrackPayload(trackUrl, languageCode, name),
    )
    revalidatePath(`/courses/${lesson.course_id}/${lessonId}/edit`)
    return { trackId: track.id, status: track.status }
  } catch (err) {
    console.error('addMuxTextTrack error:', err)
    return { error: 'No se pudo crear la pista de subtítulos.' }
  }
}

export async function deleteMuxTrack(lessonId: string, trackId: string) {
  const { supabase, error } = await requireAdmin()
  if (error) return { error }

  const { data: lesson } = await supabase
    .from('lessons')
    .select('mux_asset_id, course_id')
    .eq('id', lessonId)
    .single()
  if (!lesson?.mux_asset_id) return { error: 'La lección no tiene un asset de Mux.' }

  try {
    await mux.video.assets.deleteTrack(lesson.mux_asset_id, trackId)
    revalidatePath(`/courses/${lesson.course_id}/${lessonId}/edit`)
    return { success: true as const }
  } catch (err) {
    console.error('deleteMuxTrack error:', err)
    return { error: 'No se pudo eliminar la pista.' }
  }
}

