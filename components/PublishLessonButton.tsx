'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { setLessonPublished } from '@/app/courses/publish-lesson-action'
import styles from './PublishLessonButton.module.css'

type Props = {
  lessonId: string
  courseId: string
  isPublished: boolean
  hasVideo: boolean
}

export default function PublishLessonButton({ lessonId, courseId, isPublished, hasVideo }: Props) {
  const router = useRouter()
  const [error, setError] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()

  const cambiar = () => {
    setError(null)
    startTransition(async () => {
      try {
        const res = await setLessonPublished(lessonId, courseId, !isPublished)
        if ('error' in res) setError(res.error)
        else router.refresh()
      } catch {
        setError('No se pudo guardar el cambio. Recarga la página y mira cómo ha quedado.')
      }
    })
  }

  return (
    <div className={styles.box} data-draft={!isPublished || undefined}>
      <p className={styles.state}>{isPublished ? 'Publicada' : 'Borrador'}</p>
      <p>
        {isPublished
          ? 'Los alumnos con acceso al curso ven esta lección.'
          : 'Solo la veis los administradores. No sale en el curso ni cuenta para el progreso de los alumnos.'}
      </p>
      {!hasVideo && (
        <p>
          {isPublished
            ? 'Todavía no tiene vídeo: los alumnos ven un aviso de que se está preparando.'
            : 'Todavía no tiene vídeo. Si la publicas así, los alumnos verán un aviso de que se está preparando.'}
        </p>
      )}
      {error && <p role="alert" className={styles.error}>{error}</p>}
      <button type="button" className={isPublished ? styles.secondary : styles.primary} onClick={cambiar} disabled={isPending}>
        {isPending ? 'Guardando…' : isPublished ? 'Pasar a borrador' : 'Publicar lección'}
      </button>
    </div>
  )
}
