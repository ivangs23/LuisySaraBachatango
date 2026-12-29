'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { deleteLesson } from '@/app/courses/delete-lesson-action'
import styles from './DeleteLessonButton.module.css'

type Props = {
  lessonId: string
  courseId: string
  title: string
  isFree: boolean
  /** null: no se pudo contar. */
  counts: { completed: number | null; comments: number | null; submissions: number | null; children: number | null }
}

const plural = (n: number, uno: string, varios: string) => `${n} ${n === 1 ? uno : varios}`

/** Borrado en dos pasos: el segundo dice qué se pierde. */
export default function DeleteLessonButton({ lessonId, courseId, title, isFree, counts }: Props) {
  const router = useRouter()
  const [asking, setAsking] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()

  if (counts.children) {
    return (
      <p>
        Esta lección tiene {plural(counts.children, 'lección', 'lecciones')} dentro. Para borrarla, borra o mueve
        esas antes.
      </p>
    )
  }

  const losses = [
    counts.completed ? `El avance de ${plural(counts.completed, 'alumno que la completó', 'alumnos que la completaron')}` : null,
    counts.comments ? plural(counts.comments, 'comentario', 'comentarios') : null,
    counts.submissions ? `${plural(counts.submissions, 'entrega', 'entregas')} de la tarea` : null,
    isFree ? 'Es una clase gratuita: dejará de verse en la web' : null,
  ].filter((l): l is string => !!l)
  const unknown = counts.completed === null || counts.comments === null || counts.submissions === null

  const borrar = () => {
    setError(null)
    startTransition(async () => {
      try {
        const res = await deleteLesson(lessonId, courseId)
        if ('error' in res) setError(res.error)
        else router.replace(res.redirectTo)
      } catch {
        setError('No se pudo borrar la lección. Recarga la página y mira si sigue ahí.')
      }
    })
  }

  if (!asking) {
    return (
      <button type="button" className={styles.danger} onClick={() => setAsking(true)}>
        Borrar esta lección
      </button>
    )
  }

  return (
    <div className={styles.confirm} role="group" aria-label="Confirmar borrado">
      <p className={styles.question}>¿Borrar «{title}» para siempre?</p>
      <p>Se borran la lección y su vídeo.{losses.length > 0 ? ' Además se pierde:' : ''}</p>
      {losses.length > 0 && <ul>{losses.map((l) => <li key={l}>{l}</li>)}</ul>}
      {unknown && <p>No se ha podido contar todo lo que se perdería. Recarga la página si quieres verlo.</p>}
      {error && <p role="alert" className={styles.error}>{error}</p>}
      <div className={styles.actions}>
        <button type="button" onClick={() => { setAsking(false); setError(null) }} disabled={isPending}>No borrar</button>
        <button type="button" className={styles.danger} onClick={borrar} disabled={isPending}>
          {isPending ? 'Borrando…' : 'Sí, borrar para siempre'}
        </button>
      </div>
    </div>
  )
}
