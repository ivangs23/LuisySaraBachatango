import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeDb, type Row } from '../helpers/fake-table'

vi.mock('server-only', () => ({}))
const m = vi.hoisted(() => ({ guard: vi.fn(), revalidateTag: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: m.revalidateTag, unstable_cache: (f: unknown) => f }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('@/utils/notifications/server', () => ({ notify: vi.fn() }))
vi.mock('@/utils/auth/require-admin', () => ({ requireAdmin: m.guard }))

let db: ReturnType<typeof fakeDb>
let failUpdate: string | null = null
vi.mock('@/utils/supabase/server', () => ({ createClient: vi.fn(async () => db) }))

import { setLessonPublished } from '@/app/courses/publish-lesson-action'
import { updateLesson } from '@/app/courses/actions'
import { EXTRA_FREE_LESSON_IDS } from '@/utils/courses/extra-free-lessons'

const FECHA = '2026-01-01T00:00:00Z'
const leccion = (id: string, extra: Row = {}): Row => ({ id, course_id: 'c1', parent_lesson_id: null, release_date: FECHA, is_published: true, ...extra })
const start = (...rows: Row[]) => { db = fakeDb({ lessons: rows }, { failUpdate: () => failUpdate }) }
const fila = (id: string) => db.tables.lessons.find((l) => l.id === id)!

beforeEach(() => { vi.clearAllMocks(); failUpdate = null })

describe('setLessonPublished', () => {
  it('solo un admin', async () => {
    m.guard.mockRejectedValueOnce(new Error('forbidden'))
    start(leccion('l1', { is_published: false }))
    await expect(setLessonPublished('l1', 'c1', true)).rejects.toThrow()
    expect(fila('l1').is_published).toBe(false)
  })

  it('publica, pone la fecha y vacía al momento las cachés', async () => {
    start(leccion('l1', { is_published: false, release_date: null }))
    expect(await setLessonPublished('l1', 'c1', true)).toEqual({ ok: true })
    expect(fila('l1').is_published).toBe(true)
    expect(Date.parse(fila('l1').release_date as string)).toBeGreaterThan(Date.now() - 5000)
    for (const tag of ['course:c1:lessons', 'landing-curriculum', 'landing-free-lesson']) {
      expect(m.revalidateTag).toHaveBeenCalledWith(tag, { expire: 0 })
    }
  })

  it('volver a publicar no la anuncia otra vez como nueva', async () => {
    start(leccion('l1'))
    await setLessonPublished('l1', 'c1', false)
    expect(fila('l1')).toMatchObject({ is_published: false, release_date: FECHA })
    await setLessonPublished('l1', 'c1', true)
    expect(fila('l1')).toMatchObject({ is_published: true, release_date: FECHA })
  })

  it('no publica una lección dentro de un borrador', async () => {
    start(leccion('p', { is_published: false }), leccion('h', { parent_lesson_id: 'p', is_published: false }))
    expect(await setLessonPublished('h', 'c1', true)).toEqual({ error: expect.stringMatching(/principal/) })
    expect(fila('h').is_published).toBe(false)
  })

  it('no esconde una lección con otras publicadas dentro; con borradores dentro, sí', async () => {
    start(leccion('p'), leccion('h', { parent_lesson_id: 'p' }))
    expect(await setLessonPublished('p', 'c1', false)).toEqual({ error: expect.stringMatching(/otras publicadas/) })
    expect(fila('p').is_published).toBe(true)
    fila('h').is_published = false
    expect(await setLessonPublished('p', 'c1', false)).toEqual({ ok: true })
  })

  it('no esconde las dos que se mandan por correo', async () => {
    const id = EXTRA_FREE_LESSON_IDS[0]
    start(leccion(id))
    expect(await setLessonPublished(id, 'c1', false)).toEqual({ error: expect.stringMatching(/correo/) })
    expect(fila(id).is_published).toBe(true)
  })

  it('una lección de otro curso, o un fallo al guardar, dan error', async () => {
    start(leccion('l1'))
    expect(await setLessonPublished('l1', 'otro', false)).toHaveProperty('error')
    failUpdate = 'caída'
    expect(await setLessonPublished('l1', 'c1', false)).toHaveProperty('error')
    expect(fila('l1').is_published).toBe(true)
  })
})

describe('mover una lección a otra (updateLesson)', () => {
  const mover = (id: string, padre: string) => {
    const fd = new FormData()
    Object.entries({ lessonId: id, courseId: 'c1', title: 'T', description: '', order: '1', parentLessonId: padre })
      .forEach(([k, v]) => fd.append(k, v))
    return updateLesson(fd)
  }
  it('una publicada no puede acabar dentro de un borrador', async () => {
    start(leccion('l1'), leccion('p', { is_published: false }))
    expect(await mover('l1', 'p')).toEqual({ error: expect.stringMatching(/borrador/) })
    expect(fila('l1').parent_lesson_id).toBeNull()
  })
  it('un borrador sí, y una publicada dentro de otra publicada también', async () => {
    start(leccion('b', { is_published: false }), leccion('p', { is_published: false }), leccion('l1'), leccion('q'))
    await mover('b', 'p')
    await mover('l1', 'q')
    expect(fila('b').parent_lesson_id).toBe('p')
    expect(fila('l1').parent_lesson_id).toBe('q')
  })
})
