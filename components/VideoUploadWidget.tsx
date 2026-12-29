'use client'

import { useState, useRef, useEffect, useCallback } from 'react'
import { useRouter } from 'next/navigation'
import * as UpChunk from '@mux/upchunk'
import { createMuxUpload, cancelMuxUpload } from '@/app/courses/mux-actions'
import styles from './VideoUploadWidget.module.css'

/** Qué pasa con la subida. Si la lección ya tiene vídeo es cosa aparte: `playbackId`. */
type Phase = 'idle' | 'creating' | 'uploading' | 'polling' | 'stalled' | 'errored'

interface Props {
  lessonId: string
  currentStatus: 'pending_upload' | 'preparing' | 'ready' | 'errored'
  currentPlaybackId: string | null
  /** Hay una subida apuntada en la lección: con vídeo publicado, es un cambio a medias. */
  hasPendingUpload?: boolean
}

type StatusResponse = {
  status?: string
  playbackId?: string | null
  replacement?: 'waiting' | 'processing' | 'errored'
  waiting?: boolean
  reason?: string
  muxMessages?: string[]
}

const POLL_INTERVAL_MS = 3000
const POLL_MAX_ATTEMPTS = 100 // 5 min

const REASONS: Record<string, string> = {
  upload_errored: 'La subida a Mux falló. Inténtalo de nuevo.',
  upload_cancelled: 'La subida fue cancelada.',
  upload_timed_out: 'La subida expiró sin recibir el fichero. Vuelve a intentarlo.',
  invalid_input: 'El fichero no es un vídeo válido (codec/contenedor no soportado o fichero corrupto).',
}

function describeFailure(data: StatusResponse): string {
  const base = REASONS[data.reason ?? ''] ?? 'Mux no pudo procesar el vídeo.'
  return data.muxMessages?.length ? `${base} (Mux: ${data.muxMessages.join('; ')})` : base
}

export default function VideoUploadWidget({
  lessonId, currentStatus, currentPlaybackId, hasPendingUpload = false,
}: Props) {
  const router = useRouter()
  const published = currentStatus === 'ready'
  const [phase, setPhase] = useState<Phase>(
    currentStatus === 'preparing' ? 'polling' : currentStatus === 'errored' ? 'errored' : 'idle'
  )
  const [playbackId, setPlaybackId] = useState<string | null>(published ? currentPlaybackId : null)
  const [choosing, setChoosing] = useState(false)
  const [progress, setProgress] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const pollTimerRef = useRef<number | null>(null)
  /** Número del sondeo vigente; 0, ninguno. Uno nuevo jubila al anterior aunque esté a media respuesta. */
  const pollRunRef = useRef(0)
  const pollCountRef = useRef(0)
  const sentHereRef = useRef(false)
  /** Desde que se elige el fichero hasta que Mux lo tiene entero. */
  const busyHereRef = useRef(false)
  /** El vídeo que había al empezar el cambio. */
  const replacingRef = useRef<string | null>(null)
  const uploadRef = useRef<UpChunk.UpChunk | null>(null)

  const startPolling = useCallback(() => {
    if (pollRunRef.current) return
    const run = ++pollCountRef.current
    pollRunRef.current = run
    let attempts = 0

    const stop = (next: Phase, message: string | null = null) => {
      pollRunRef.current = 0
      setPhase(next)
      setError(message)
    }

    const tick = async () => {
      attempts++
      try {
        const res = await fetch(`/api/mux/status/${lessonId}`)
        const data: StatusResponse = await res.json()
        if (pollRunRef.current !== run) return

        if (data.replacement === 'errored' || data.status === 'errored') {
          sentHereRef.current = false
          return stop('errored', describeFailure(data))
        }
        if (data.status === 'ready' && !data.replacement) {
          const sentHere = sentHereRef.current
          sentHereRef.current = false
          if (sentHere && data.playbackId === replacingRef.current) {
            // Ya no hay cambio en marcha y sigue el mismo vídeo: falló o se
            // canceló sin que esta página viera la respuesta.
            return stop('errored', 'El vídeo nuevo no se ha podido publicar. Inténtalo de nuevo.')
          }
          if (data.playbackId) setPlaybackId(data.playbackId)
          setChoosing(false)
          if (sentHere) setNotice('El vídeo nuevo ya está publicado.')
          stop('idle')
          router.refresh()
          return
        }
        // Mux no tiene el fichero y no se está subiendo desde esta página: se
        // cerró a medias (o sigue en otra pestaña). Esperar no lo arregla.
        if ((data.replacement === 'waiting' || data.waiting) && !sentHereRef.current) {
          return stop('stalled')
        }
        if (data.replacement || data.status === 'preparing') setPhase('polling')
      } catch {
        // Un fallo de red cuenta como intento: sin este límite, una red caída
        // dejaría el sondeo girando para siempre.
        if (pollRunRef.current !== run) return
      }
      if (attempts >= POLL_MAX_ATTEMPTS) {
        return stop('errored', 'El procesamiento está tardando demasiado. Refresca la página para volver a comprobar.')
      }
      pollTimerRef.current = window.setTimeout(tick, POLL_INTERVAL_MS)
    }
    void tick()
  }, [lessonId, router])

  const stopPolling = useCallback(() => {
    pollRunRef.current = 0
    if (pollTimerRef.current !== null) {
      clearTimeout(pollTimerRef.current)
      pollTimerRef.current = null
    }
  }, [])

  useEffect(() => {
    if (currentStatus === 'preparing' || (currentStatus === 'ready' && hasPendingUpload)) {
      // Con una subida en marcha en esta página, el sondeo empieza al acabar.
      if (!busyHereRef.current) startPolling()
    }
  }, [currentStatus, hasPendingUpload, startPolling])

  // Solo al salir de la página. Cortar el sondeo cada vez que se refrescan los
  // datos perdía la respuesta en vuelo, que podía ser la que decía que falló.
  useEffect(() => stopPolling, [stopPolling])

  const handleFile = async (file: File) => {
    stopPolling()
    busyHereRef.current = true
    replacingRef.current = playbackId
    setError(null)
    setNotice(null)
    setPhase('creating')
    const result = await createMuxUpload(lessonId, window.location.origin)
    if ('error' in result) {
      busyHereRef.current = false
      setPhase('errored')
      setError(result.error ?? 'Error desconocido.')
      return
    }
    setPhase('uploading')
    setProgress(0)
    const upload = UpChunk.createUpload({
      endpoint: result.uploadUrl ?? '',
      file,
      dynamicChunkSize: true,
      // 500 covers transient OCI direct-upload errors that UpChunk doesn't retry by default.
      retryCodes: [408, 500, 502, 503, 504],
    })
    uploadRef.current = upload
    upload.on('progress', (e) => setProgress(Math.round((e.detail as number))))
    upload.on('attemptFailure', (e) => {
      console.warn('[mux-upload] chunk retry:', (e.detail as { message?: string })?.message)
    })
    upload.on('error', (e) => {
      uploadRef.current = null
      busyHereRef.current = false
      setPhase('errored')
      setError((e.detail as { message?: string })?.message ?? 'Error de subida.')
      // Que la subida rota no se quede apuntada en la lección.
      void cancelMuxUpload(lessonId)
    })
    upload.on('success', () => {
      uploadRef.current = null
      busyHereRef.current = false
      sentHereRef.current = true
      setPhase('polling')
      setProgress(100)
      startPolling()
    })
  }

  const handleCancel = async () => {
    if (!confirm(playbackId
      ? '¿Cancelar el cambio? El vídeo actual se queda como está.'
      : '¿Cancelar la subida y borrar el vídeo?')) return

    if (uploadRef.current) {
      try { uploadRef.current.abort() } catch {}
      uploadRef.current = null
    }
    stopPolling()
    busyHereRef.current = false
    sentHereRef.current = false

    setPhase('creating')
    const res = await cancelMuxUpload(lessonId)
    if ('error' in res) {
      setPhase('errored')
      setError(res.error ?? 'No se pudo cancelar.')
      return
    }
    setPhase('idle')
    setProgress(0)
    setError(null)
    setChoosing(false)
    router.refresh()
  }

  const busy = phase === 'creating' || phase === 'uploading' || phase === 'polling' || phase === 'stalled'
  const cancelLabel = playbackId ? 'Cancelar el cambio' : 'Cancelar y borrar'

  return (
    <div className={styles.container}>
      <h3 className={styles.title}>Vídeo</h3>

      {playbackId && (
        <div className={styles.readyState}>
          <p className={styles.readyText}>
            ✓ {busy ? 'El vídeo actual sigue publicado mientras llega el nuevo' : 'Vídeo listo'} (playback_id: <code>{playbackId.slice(0, 8)}…</code>)
          </p>
          {!busy && !choosing && (
            <button type="button" onClick={() => { setChoosing(true); setNotice(null) }} className={styles.replaceBtn}>
              Cambiar vídeo
            </button>
          )}
        </div>
      )}
      {notice && <p role="status" className={styles.readyText}>{notice}</p>}

      {!busy && (!playbackId || choosing) && (
        <div>
          {playbackId && (
            <p>
              Elige el vídeo nuevo. El actual se sigue viendo hasta que el nuevo esté listo; entonces se
              sustituye, y los subtítulos y audios que tuviera hay que volver a subirlos.
            </p>
          )}
          <input
            type="file"
            accept="video/*"
            aria-label={playbackId ? 'Vídeo nuevo' : 'Vídeo de la lección'}
            onChange={(e) => e.target.files?.[0] && handleFile(e.target.files[0])}
          />
          {playbackId && (
            <button type="button" onClick={() => { setChoosing(false); setError(null); setPhase('idle') }} className={styles.replaceBtn}>
              Dejar el actual
            </button>
          )}
        </div>
      )}
      {!busy && error && (
        <p role="alert" className={styles.error}>
          {error}{playbackId ? ' El vídeo anterior sigue publicado.' : ''}
        </p>
      )}

      {phase === 'creating' && <p>Un momento…</p>}
      {phase === 'uploading' && (
        <div>
          <p>Subiendo: {progress}%. No cierres esta página.</p>
          <div className={styles.progressBar}>
            <div className={styles.progressFill} style={{ width: `${progress}%` }} />
          </div>
        </div>
      )}
      {phase === 'polling' && <p>Procesando vídeo en Mux (puede tardar 1-5 min)…</p>}
      {phase === 'stalled' && (
        <p>Hay una subida que no terminó. Si no la tienes abierta en otra pestaña, cancélala y vuelve a empezar.</p>
      )}
      {(phase === 'uploading' || phase === 'polling' || phase === 'stalled') && (
        <button type="button" onClick={handleCancel} className={styles.replaceBtn}>{cancelLabel}</button>
      )}
    </div>
  )
}
