import { createClient } from '@/utils/supabase/server'
import { mux } from '@/utils/mux/server'
import { deleteAsset, failUpload, promoteUpload } from '@/utils/mux/lesson-video'
import { NextResponse } from 'next/server'

type LessonVideo = {
  mux_upload_id: string | null
  mux_asset_id: string | null
  mux_playback_id: string | null
  mux_status: string
}

/** Cómo va la subida en curso. `waiting`: Mux aún no ha recibido el fichero. */
type UploadState =
  | { state: 'waiting' | 'processing' }
  | { state: 'ready'; assetId: string; playbackId: string }
  | { state: 'errored'; reason: string; muxMessages?: string[]; assetId?: string }
  /** La subida ya no existe en Mux, o es la del vídeo que está publicado. */
  | { state: 'none' }

async function checkUpload(lesson: LessonVideo): Promise<UploadState> {
  let assetId: string | null = null

  if (lesson.mux_upload_id) {
    let upload
    try {
      upload = await mux.video.uploads.retrieve(lesson.mux_upload_id)
    } catch (err) {
      if ((err as { status?: number }).status === 404) return { state: 'none' }
      throw err
    }
    if (upload.status === 'errored' || upload.status === 'cancelled' || upload.status === 'timed_out') {
      return { state: 'errored', reason: `upload_${upload.status}` }
    }
    if (!upload.asset_id) return { state: 'waiting' }
    assetId = upload.asset_id
    if (lesson.mux_status === 'ready' && assetId === lesson.mux_asset_id) return { state: 'none' }
  } else if (lesson.mux_status !== 'ready') {
    assetId = lesson.mux_asset_id
  }
  if (!assetId) return { state: 'none' }

  const asset = await mux.video.assets.retrieve(assetId)
  if (asset.status === 'ready') {
    const playbackId = asset.playback_ids?.find((p) => p.policy === 'signed')?.id
    if (!playbackId) return { state: 'errored', reason: 'no_signed_playback', assetId }
    return { state: 'ready', assetId, playbackId }
  }
  if (asset.status === 'errored') {
    return {
      state: 'errored',
      reason: asset.errors?.type ?? 'asset_errored',
      muxMessages: asset.errors?.messages ?? [],
      assetId,
    }
  }
  return { state: 'processing' }
}

/**
 * Estado del vídeo de una lección, para la página de edición.
 *
 * `status` es lo que ven los alumnos. En un cambio de vídeo es `ready` todo el
 * rato, con el vídeo anterior, y `replacement` dice cómo va el nuevo.
 */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ lessonId: string }> }
) {
  try {
    const { lessonId } = await params
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).single()
    if (profile?.role !== 'admin') return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

    const leer = () => supabase
      .from('lessons')
      .select('mux_upload_id, mux_asset_id, mux_playback_id, mux_status')
      .eq('id', lessonId)
      .single()

    const { data: lesson } = await leer() as { data: LessonVideo | null }
    if (!lesson) return NextResponse.json({ error: 'Lesson not found' }, { status: 404 })

    const published = lesson.mux_status === 'ready'
    const current = { status: lesson.mux_status, assetId: lesson.mux_asset_id, playbackId: lesson.mux_playback_id }

    if (lesson.mux_status === 'errored' || (published && !lesson.mux_upload_id)) {
      return NextResponse.json(current)
    }

    const upload = await checkUpload(lesson)

    if (upload.state === 'ready') {
      const { assetId, playbackId } = upload
      if (lesson.mux_upload_id) {
        const promoted = await promoteUpload(supabase, { uploadId: lesson.mux_upload_id, assetId, playbackId })
        if (!promoted) {
          // El webhook llegó antes, o se canceló: manda lo que diga la fila.
          const { data: now } = await leer() as { data: LessonVideo | null }
          return NextResponse.json({
            status: now?.mux_status === 'ready' ? 'ready' : 'preparing',
            assetId: now?.mux_asset_id ?? null,
            playbackId: now?.mux_playback_id ?? null,
          })
        }
      } else {
        await supabase
          .from('lessons')
          .update({ mux_asset_id: assetId, mux_playback_id: playbackId, mux_status: 'ready' })
          .eq('id', lessonId)
      }
      return NextResponse.json({ status: 'ready', assetId, playbackId })
    }

    if (upload.state === 'errored') {
      const detail = { reason: upload.reason, muxMessages: upload.muxMessages ?? [] }
      if (lesson.mux_upload_id) await failUpload(supabase, lesson.mux_upload_id)
      else await supabase.from('lessons').update({ mux_status: 'errored' }).eq('id', lessonId)
      if (!published) return NextResponse.json({ status: 'errored', ...detail })
      if (upload.assetId) await deleteAsset(upload.assetId)
      return NextResponse.json({ ...current, replacement: 'errored', ...detail })
    }

    if (published) {
      if (upload.state === 'none') {
        await supabase
          .from('lessons')
          .update({ mux_upload_id: null })
          .eq('id', lessonId)
          .eq('mux_upload_id', lesson.mux_upload_id!)
        return NextResponse.json(current)
      }
      return NextResponse.json({ ...current, replacement: upload.state })
    }

    return NextResponse.json({ status: 'preparing', waiting: upload.state !== 'processing' })
  } catch (err) {
    console.error('[mux/status]', err)
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}
