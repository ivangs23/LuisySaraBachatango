import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { revalidateTag } from 'next/cache'
import { mux } from '@/utils/mux/server'

/**
 * Cambio de vídeo de una lección sin perder el anterior.
 *
 * Mientras se sube y procesa el nuevo, la lección conserva su `mux_asset_id`,
 * su `mux_playback_id` y `mux_status = 'ready'`: los alumnos siguen viendo el
 * de siempre. Lo único que cambia es `mux_upload_id`, que apunta a la subida en
 * curso. Solo cuando el nuevo está listo se intercambian (`promoteUpload`) y se
 * borra el viejo de Mux.
 *
 * `mux_upload_id` es también el cerrojo: tanto el webhook como el sondeo de la
 * página pueden llegar primero, y quien no encuentre ya su subida en la fila no
 * toca nada.
 */

/** Borra un vídeo de Mux. No lanza: como mucho queda un vídeo huérfano allí. */
export async function deleteAsset(assetId: string): Promise<void> {
  try {
    await mux.video.assets.delete(assetId)
  } catch (err) {
    if ((err as { status?: number }).status === 404) return // ya no estaba
    console.error('[mux] no se pudo borrar el vídeo:', err)
  }
}

/**
 * Descarta una subida que ya no se quiere: la cancela o, si Mux ya hizo un
 * vídeo con ella, lo borra. Nunca toca `keepAssetId`, el que está publicado.
 * Quitar antes la subida de la fila, o podría publicarse a la vez que se borra.
 */
export async function discardUpload(uploadId: string, keepAssetId: string | null): Promise<void> {
  try {
    const upload = await mux.video.uploads.retrieve(uploadId)
    if (upload.asset_id) {
      if (upload.asset_id !== keepAssetId) await deleteAsset(upload.asset_id)
    } else if (upload.status === 'waiting') {
      await mux.video.uploads.cancel(uploadId)
    }
  } catch (err) {
    console.error('[mux] no se pudo descartar la subida:', err)
  }
}

/**
 * Publica el vídeo de una subida en su lección y borra el anterior.
 * Devuelve false si la subida ya no era la vigente (otro llegó antes o se canceló).
 */
export async function promoteUpload(
  sb: SupabaseClient,
  { uploadId, assetId, playbackId }: { uploadId: string; assetId: string; playbackId: string },
): Promise<boolean> {
  const { data: before, error: readError } = await sb
    .from('lessons')
    .select('id, mux_asset_id')
    .eq('mux_upload_id', uploadId)
    .maybeSingle()
  if (readError) throw new Error(`[mux] lectura de la lección: ${readError.message}`)
  if (!before) return false

  const { data: updated, error } = await sb
    .from('lessons')
    .update({
      mux_asset_id: assetId,
      mux_playback_id: playbackId,
      mux_status: 'ready',
      mux_upload_id: null,
    })
    .eq('id', before.id)
    .eq('mux_upload_id', uploadId)
    .select('id')
    .maybeSingle()
  if (error) throw new Error(`[mux] publicación del vídeo: ${error.message}`)
  if (!updated) return false

  // La clase gratis de la landing guarda el playback_id en caché; con el vídeo
  // viejo borrado, servirla cinco minutos más sería un reproductor roto.
  revalidateTag('landing-free-lesson', { expire: 0 })

  if (before.mux_asset_id && before.mux_asset_id !== assetId) await deleteAsset(before.mux_asset_id)
  return true
}

/**
 * La subida ha fallado. Si la lección ya tenía vídeo, sigue publicado y solo se
 * olvida la subida; si no, se marca el error.
 */
export async function failUpload(sb: SupabaseClient, uploadId: string): Promise<void> {
  const { data, error } = await sb
    .from('lessons')
    .update({ mux_upload_id: null })
    .eq('mux_upload_id', uploadId)
    .eq('mux_status', 'ready')
    .select('id')
  if (!error && (data ?? []).length === 0) {
    await sb.from('lessons').update({ mux_status: 'errored' }).eq('mux_upload_id', uploadId)
  }
}
