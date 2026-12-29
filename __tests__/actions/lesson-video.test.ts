import { describe, it, expect, vi, beforeEach } from 'vitest'
import crypto from 'node:crypto'
import { fakeDb, type Row } from '../helpers/fake-table'

/**
 * Subir, cambiar, cancelar y borrar el vídeo de una lección, con las acciones,
 * el sondeo y el webhook de verdad sobre una fila y un Mux en memoria.
 */

vi.mock('server-only', () => ({}))
const { revalidateTag } = vi.hoisted(() => ({ revalidateTag: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag, unstable_cache: (f: unknown) => f }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('@/utils/notifications/server', () => ({ notify: vi.fn() }))

const { guard, AdminGuardError } = vi.hoisted(() => {
  class AdminGuardError extends Error {
    constructor(public reason: string) { super(reason) }
  }
  return { guard: vi.fn(), AdminGuardError }
})
vi.mock('@/utils/auth/require-admin', () => ({ requireAdmin: guard, AdminGuardError }))

type Upload = { id: string; status: string; asset_id?: string }
type Asset = { id: string; status: string; playback_ids?: { id: string; policy: string }[]; errors?: { type: string; messages: string[] } }
const muxState = vi.hoisted(() => ({
  uploads: new Map<string, unknown>(), assets: new Map<string, unknown>(), deleted: [] as string[], next: 0, down: false,
}))
const uploads = muxState.uploads as Map<string, Upload>
const assets = muxState.assets as Map<string, Asset>

vi.mock('@/utils/mux/server', () => {
  const get = (m: Map<string, unknown>, id: string) => {
    if (!m.has(id)) throw Object.assign(new Error('not found'), { status: 404 })
    return m.get(id)
  }
  return {
    mux: { video: {
      uploads: {
        create: async () => {
          if (muxState.down) throw new Error('mux caído')
          const u = { id: `up_${++muxState.next}`, status: 'waiting', url: 'https://mux.test/put' }
          muxState.uploads.set(u.id, u)
          return u
        },
        retrieve: async (id: string) => get(muxState.uploads, id),
        cancel: async (id: string) => { (get(muxState.uploads, id) as Upload).status = 'cancelled' },
      },
      assets: {
        retrieve: async (id: string) => get(muxState.assets, id),
        delete: async (id: string) => { get(muxState.assets, id); muxState.assets.delete(id); muxState.deleted.push(id) },
      },
    } },
  }
})

let db: ReturnType<typeof fakeDb>
let failUpdate: string | null = null
const session = () => ({ ...db, auth: { getUser: async () => ({ data: { user: { id: 'admin' } } }) } })
vi.mock('@/utils/supabase/server', () => ({ createClient: vi.fn(async () => session()) }))
vi.mock('@supabase/supabase-js', () => ({ createClient: () => db }))

process.env.MUX_WEBHOOK_SECRET = 'secreto'

import { createMuxUpload, cancelMuxUpload } from '@/app/courses/mux-actions'
import { deleteLesson } from '@/app/courses/delete-lesson-action'
import { GET } from '@/app/api/mux/status/[lessonId]/route'
import { POST } from '@/app/api/webhooks/mux/route'
import { EXTRA_FREE_LESSON_IDS } from '@/utils/courses/extra-free-lessons'

const PUBLISHED = {
  id: 'l1', course_id: 'c1', parent_lesson_id: null, courses: { is_published: true },
  mux_asset_id: 'viejo', mux_playback_id: 'pb-viejo', mux_status: 'ready', mux_upload_id: null,
}
const EMPTY = { ...PUBLISHED, mux_asset_id: null, mux_playback_id: null, mux_status: 'pending_upload' }

const lesson = () => db.tables.lessons[0]
const video = () => {
  const { mux_asset_id, mux_playback_id, mux_status, mux_upload_id } = lesson()
  return { mux_asset_id, mux_playback_id, mux_status, mux_upload_id }
}
const VIDEO_VIEJO = { mux_asset_id: 'viejo', mux_playback_id: 'pb-viejo', mux_status: 'ready' }

function start(row: Row) {
  db = fakeDb({ lessons: [{ ...row }], profiles: [{ id: 'admin', role: 'admin' }] }, { failUpdate: () => failUpdate })
}
/** Mux recibe el fichero y crea el vídeo. */
function received(uploadId: string, assetId: string, status = 'preparing') {
  Object.assign(uploads.get(uploadId)!, { status: 'asset_created', asset_id: assetId })
  assets.set(assetId, { id: assetId, status, playback_ids: [{ id: `pb-${assetId}`, policy: 'signed' }] })
}
const poll = async () => (await GET(new Request('http://x'), { params: Promise.resolve({ lessonId: 'l1' }) })).json()
async function hook(type: string, data: object) {
  const body = JSON.stringify({ type, data })
  const t = Math.floor(Date.now() / 1000)
  const v1 = crypto.createHmac('sha256', 'secreto').update(`${t}.${body}`).digest('hex')
  const res = await POST(new Request('http://x', { method: 'POST', headers: { 'mux-signature': `t=${t},v1=${v1}` }, body }))
  expect(res.status).toBe(200)
}
async function upload() {
  const res = await createMuxUpload('l1', 'http://localhost')
  if (!('uploadId' in res) || !res.uploadId) throw new Error(JSON.stringify(res))
  return res.uploadId
}

beforeEach(() => {
  uploads.clear(); assets.clear()
  Object.assign(muxState, { deleted: [], next: 0, down: false })
  failUpdate = null
  assets.set('viejo', { id: 'viejo', status: 'ready' })
  guard.mockReset().mockResolvedValue({ id: 'admin' })
  revalidateTag.mockClear()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('permisos', () => {
  it.each([['unauthenticated', 'Unauthorized'], ['forbidden', 'Forbidden']])('%s: no toca nada', async (reason, error) => {
    start(PUBLISHED)
    guard.mockRejectedValue(new AdminGuardError(reason))
    expect(await createMuxUpload('l1', 'x')).toEqual({ error })
    expect(await cancelMuxUpload('l1')).toEqual({ error })
    await expect(deleteLesson('l1', 'c1')).rejects.toThrow()
    expect(lesson()).toMatchObject(PUBLISHED)
    expect(uploads.size).toBe(0)
  })

  it('una lección que no existe da error', async () => {
    start(PUBLISHED)
    expect(await createMuxUpload('otra', 'x')).toEqual({ error: 'Lección no encontrada' })
    expect(await cancelMuxUpload('otra')).toEqual({ error: 'Lección no encontrada' })
  })
})

describe('primer vídeo', () => {
  it('se sube, se procesa y se publica', async () => {
    start(EMPTY)
    const up = await upload()
    expect(video()).toMatchObject({ mux_status: 'preparing', mux_upload_id: up })
    expect(await poll()).toEqual({ status: 'preparing', waiting: true })
    received(up, 'nuevo')
    expect(await poll()).toEqual({ status: 'preparing', waiting: false })
    assets.get('nuevo')!.status = 'ready'
    expect(await poll()).toEqual({ status: 'ready', assetId: 'nuevo', playbackId: 'pb-nuevo' })
    expect(video()).toEqual({ mux_asset_id: 'nuevo', mux_playback_id: 'pb-nuevo', mux_status: 'ready', mux_upload_id: null })
    expect(muxState.deleted).toEqual([])
  })

  it('si Mux no puede con él, queda en error', async () => {
    start(EMPTY)
    const up = await upload()
    received(up, 'malo', 'errored')
    assets.get('malo')!.errors = { type: 'invalid_input', messages: ['codec'] }
    expect(await poll()).toEqual({ status: 'errored', reason: 'invalid_input', muxMessages: ['codec'] })
    expect(video().mux_status).toBe('errored')
  })

  it('cancelar lo deja sin vídeo y limpia Mux', async () => {
    start(EMPTY)
    const up = await upload()
    received(up, 'nuevo')
    expect(await cancelMuxUpload('l1')).toEqual({ success: true })
    expect(video()).toEqual({ mux_asset_id: null, mux_playback_id: null, mux_status: 'pending_upload', mux_upload_id: null })
    expect(muxState.deleted).toEqual(['nuevo'])
  })
})

describe('cambiar el vídeo', () => {
  it('el anterior sigue publicado hasta que el nuevo está listo, y solo entonces se borra', async () => {
    start(PUBLISHED)
    const up = await upload()
    expect(video()).toEqual({ ...VIDEO_VIEJO, mux_upload_id: up })
    expect(await poll()).toMatchObject({ status: 'ready', playbackId: 'pb-viejo', replacement: 'waiting' })
    received(up, 'nuevo')
    expect(await poll()).toMatchObject({ status: 'ready', playbackId: 'pb-viejo', replacement: 'processing' })
    expect(muxState.deleted).toEqual([])

    assets.get('nuevo')!.status = 'ready'
    expect(await poll()).toEqual({ status: 'ready', assetId: 'nuevo', playbackId: 'pb-nuevo' })
    expect(video()).toEqual({ mux_asset_id: 'nuevo', mux_playback_id: 'pb-nuevo', mux_status: 'ready', mux_upload_id: null })
    expect(muxState.deleted).toEqual(['viejo'])
    expect(revalidateTag).toHaveBeenCalledWith('landing-free-lesson', { expire: 0 })
  })

  it('si se cierra la página, lo publica el aviso de Mux', async () => {
    start(PUBLISHED)
    const up = await upload()
    received(up, 'nuevo', 'ready')
    await hook('video.asset.ready', { id: 'nuevo', upload_id: up, playback_ids: [{ id: 'pb-nuevo', policy: 'signed' }] })
    expect(video()).toMatchObject({ mux_asset_id: 'nuevo', mux_playback_id: 'pb-nuevo', mux_upload_id: null })
    expect(muxState.deleted).toEqual(['viejo'])
    // Y el sondeo que llega después no cambia nada.
    expect(await poll()).toMatchObject({ status: 'ready', playbackId: 'pb-nuevo' })
    expect(muxState.deleted).toEqual(['viejo'])
  })

  it('si el nuevo falla, el anterior se queda (sondeo)', async () => {
    start(PUBLISHED)
    const up = await upload()
    received(up, 'malo', 'errored')
    expect(await poll()).toMatchObject({ status: 'ready', playbackId: 'pb-viejo', replacement: 'errored' })
    expect(video()).toEqual({ ...VIDEO_VIEJO, mux_upload_id: null })
    expect(muxState.deleted).toEqual(['malo'])
  })

  it('si el nuevo falla, el anterior se queda (aviso de Mux)', async () => {
    start(PUBLISHED)
    const up = await upload()
    received(up, 'malo', 'errored')
    await hook('video.asset.errored', { id: 'malo', upload_id: up })
    expect(video()).toEqual({ ...VIDEO_VIEJO, mux_upload_id: null })
  })

  it('cancelar conserva el anterior', async () => {
    start(PUBLISHED)
    const up = await upload()
    expect(await cancelMuxUpload('l1')).toEqual({ success: true })
    expect(video()).toEqual({ ...VIDEO_VIEJO, mux_upload_id: null })
    expect(uploads.get(up)!.status).toBe('cancelled')
    expect(muxState.deleted).toEqual([])
  })

  it('cancelar cuando ya se ha publicado no borra nada', async () => {
    start(PUBLISHED)
    const up = await upload()
    received(up, 'nuevo', 'ready')
    await poll()
    muxState.deleted = []
    expect(await cancelMuxUpload('l1')).toEqual({ success: true })
    expect(video().mux_asset_id).toBe('nuevo')
    expect(muxState.deleted).toEqual([])
  })

  it('empezar otro cambio descarta el que quedó a medias, no el publicado', async () => {
    start(PUBLISHED)
    const first = await upload()
    received(first, 'medias')
    const second = await upload()
    expect(video()).toEqual({ ...VIDEO_VIEJO, mux_upload_id: second })
    expect(muxState.deleted).toEqual(['medias'])
    // El aviso del descartado llega tarde: no se publica.
    await hook('video.asset.ready', { id: 'medias', upload_id: first, playback_ids: [{ id: 'pb-medias', policy: 'signed' }] })
    expect(video()).toEqual({ ...VIDEO_VIEJO, mux_upload_id: second })
  })

  it('si Mux o la base de datos fallan al empezar, el anterior ni se toca', async () => {
    start(PUBLISHED)
    muxState.down = true
    expect(await createMuxUpload('l1', 'x')).toHaveProperty('error')
    muxState.down = false
    failUpdate = 'bd caída'
    expect(await createMuxUpload('l1', 'x')).toEqual({ error: 'bd caída' })
    expect(video()).toEqual({ ...VIDEO_VIEJO, mux_upload_id: null })
    expect(muxState.deleted).toEqual([])
    expect([...uploads.values()].map((u) => u.status)).toEqual(['cancelled'])
  })

  it.each([
    ['es la del vídeo publicado', () => uploads.set('antigua', { id: 'antigua', status: 'asset_created', asset_id: 'viejo' })],
    ['ya no existe en Mux', () => {}],
  ])('lecciones de antes: la subida apuntada %s, y no hay cambio en marcha', async (_n, prepare) => {
    start({ ...PUBLISHED, mux_upload_id: 'antigua' })
    prepare()
    expect(await poll()).toEqual({ status: 'ready', assetId: 'viejo', playbackId: 'pb-viejo' })
    expect(video()).toEqual({ ...VIDEO_VIEJO, mux_upload_id: null })
    expect(muxState.deleted).toEqual([])
  })
})

describe('borrar la lección', () => {
  it('borra la fila, el vídeo y la subida a medias, y vuelve al curso', async () => {
    start(PUBLISHED)
    const up = await upload()
    received(up, 'nuevo')
    expect(await deleteLesson('l1', 'c1')).toEqual({ redirectTo: '/courses/c1' })
    expect(db.tables.lessons).toEqual([])
    expect(muxState.deleted.sort()).toEqual(['nuevo', 'viejo'])
  })

  it('si el curso está oculto, vuelve al panel', async () => {
    start({ ...PUBLISHED, courses: { is_published: false } })
    expect(await deleteLesson('l1', 'c1')).toEqual({ redirectTo: '/admin/cursos' })
  })

  it('no borra una lección de otro curso', async () => {
    start(PUBLISHED)
    expect(await deleteLesson('l1', 'otro')).toHaveProperty('error')
    expect(db.tables.lessons).toHaveLength(1)
    expect(muxState.deleted).toEqual([])
  })

  it('no borra la que tiene otras dentro', async () => {
    start(PUBLISHED)
    db.tables.lessons.push({ ...EMPTY, id: 'l2', parent_lesson_id: 'l1' })
    expect(await deleteLesson('l1', 'c1')).toEqual({ error: expect.stringContaining('tiene otras dentro') })
    expect(db.tables.lessons).toHaveLength(2)
  })

  it('no borra las dos que se mandan por correo', async () => {
    start({ ...PUBLISHED, id: EXTRA_FREE_LESSON_IDS[0] })
    expect(await deleteLesson(EXTRA_FREE_LESSON_IDS[0], 'c1')).toEqual({ error: expect.stringContaining('correo') })
    expect(db.tables.lessons).toHaveLength(1)
  })
})
