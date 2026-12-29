import { randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { test, expect, type Page } from '@playwright/test'
import { createClient } from '@supabase/supabase-js'
import { loginAs } from './fixtures/auth'

/**
 * El panel de administración contra la base de datos local, con sus relaciones
 * de verdad: los fallos que arregla (nombres pedidos por una relación que no
 * existe, cifras cortadas en 1.000 filas) no se ven con una base simulada.
 *
 * Mux es un servidor de mentira en este proceso (MUX_BASE_URL en .env.e2e).
 */
const {
  NEXT_PUBLIC_SUPABASE_URL: url = '', SUPABASE_SERVICE_ROLE_KEY: key = '', MUX_BASE_URL: muxUrl = '',
  E2E_ADMIN_EMAIL, E2E_ADMIN_PASSWORD, E2E_USER_EMAIL, E2E_USER_PASSWORD,
} = process.env
const local = /^http:\/\/(127\.0\.0\.1|localhost)[:/]/
const db = () => createClient(url, key, { auth: { persistSession: false } })

test.skip(!local.test(url) || !key || !local.test(muxUrl), 'Solo contra la base de datos local')
test.describe.configure({ mode: 'serial' })

const mux = {
  uploads: new Map<string, { id: string; status: string; url: string; asset_id?: string }>(),
  assets: new Map<string, { id: string; status: string; playback_ids: { id: string; policy: string }[]; errors?: object }>(),
  deleted: [] as string[],
}
let server: Server

test.beforeAll(async () => {
  server = createServer((req, res) => {
    const [, , , kind, id, action] = (req.url ?? '').split('?')[0].split('/') // /video/v1/<kind>/<id>
    const send = (status: number, data?: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' }).end(data ? JSON.stringify({ data }) : undefined)
    }
    if (kind === 'uploads' && req.method === 'POST') {
      const up = { id: `up-${randomUUID()}`, status: 'waiting', url: 'https://subida.mux.com/put' }
      mux.uploads.set(up.id, up)
      return send(201, up)
    }
    const item = kind === 'uploads' ? mux.uploads.get(id) : mux.assets.get(id)
    if (!item) return send(404, { error: 'not_found' })
    if (action === 'cancel') item.status = 'cancelled'
    if (req.method === 'DELETE') { mux.assets.delete(id); mux.deleted.push(id); return send(204) }
    send(200, item)
  })
  await new Promise<void>((ok, ko) => server.once('error', ko).listen(Number(new URL(muxUrl).port), '127.0.0.1', ok))
})
test.afterAll(() => { server?.closeAllConnections(); server?.close() })

async function alumno(nombre: string | null) {
  const email = `panel-${randomUUID().slice(0, 8)}@test.local`
  const { data, error } = await db().auth.admin.createUser({ email, password: randomUUID(), email_confirm: true })
  if (error) throw error
  await db().from('profiles').update({ full_name: nombre }).eq('id', data.user.id).throwOnError()
  return { id: data.user.id, email }
}
/** Curso oculto, para no cambiar lo que ven las demás pruebas. */
async function curso() {
  const id = randomUUID()
  const title = `Panel ${id.slice(0, 8)}`
  await db().from('courses').insert({ id, title, course_type: 'complete', is_published: false, price_eur: 77 }).throwOnError()
  return { id, title }
}
async function leccion(courseId: string, extra = {}) {
  const row = { id: randomUUID(), course_id: courseId, title: `Lección ${randomUUID().slice(0, 6)}`, order: 1, ...extra }
  await db().from('lessons').insert(row).throwOnError()
  return row
}
async function admin(page: Page) {
  await loginAs(page, E2E_ADMIN_EMAIL!, E2E_ADMIN_PASSWORD!)
  await page.goto('/admin')
  const rechazar = page.getByRole('button', { name: 'Rechazar' })
  await rechazar.click()
  await expect(rechazar).toBeHidden()
}

test('«Compras y suscripciones» dice quién compró qué', async ({ page }) => {
  const c = await curso()
  const [ana, sinNombre] = [await alumno('Ana Compradora'), await alumno(null)]
  // En el futuro para que salgan entre las cinco últimas pase lo que pase en las demás pruebas.
  const created_at = new Date(Date.now() + 60_000).toISOString()
  await db().from('course_purchases').insert([ana, sinNombre].map((a) => ({
    user_id: a.id, course_id: c.id, stripe_session_id: `cs_test_${randomUUID()}`, amount_paid: 7700, created_at,
  }))).throwOnError()

  await admin(page)
  await expect(page.getByText(`compró ${c.title}`)).toHaveCount(2)
  await expect(page.getByText('Ana Compradora').first()).toBeVisible()
  await expect(page.getByText(sinNombre.email).first()).toBeVisible()
})

test('una entrega aparece en la bandeja y se puede corregir', async ({ page }) => {
  const c = await curso()
  const l = await leccion(c.id)
  const a = await alumno('Eva Entregas')
  const tarea = randomUUID()
  await db().from('assignments').insert({ id: tarea, lesson_id: l.id, course_id: c.id, title: 'Practica' }).throwOnError()
  await db().from('submissions').insert({ assignment_id: tarea, user_id: a.id, text_content: 'Mi práctica', status: 'pending' }).throwOnError()

  await admin(page)
  await page.goto('/admin/entregas')
  const fila = page.getByRole('listitem').filter({ hasText: 'Eva Entregas' }).filter({ hasText: l.title })
  await fila.getByRole('link', { name: /Corregir/ }).click()
  await expect(page.getByRole('heading', { name: 'Eva Entregas' })).toBeVisible()
  await expect(page.getByText('Mi práctica')).toBeVisible()
})

test('las cifras no se cortan en 1.000 filas', async ({ page }) => {
  const c = await curso()
  const a = await alumno('Constancia')
  const lessons = Array.from({ length: 1100 }, (_, i) => ({ id: randomUUID(), course_id: c.id, title: `L${i}`, order: i + 1 }))
  await db().from('lessons').insert(lessons).throwOnError()
  await db().from('lesson_progress').insert(lessons.map((l) => ({ user_id: a.id, lesson_id: l.id, is_completed: true }))).throwOnError()

  try {
    await admin(page)
    await expect(page.getByRole('listitem').filter({ hasText: c.title })).toContainText('1100 lecciones completadas')
    await page.goto('/admin/cursos')
    await expect(page.locator('tr, li, article').filter({ hasText: c.title }).first()).toContainText('1100')
    await page.goto('/admin/estadisticas?range=all')
    await expect(page.getByRole('heading', { name: 'Estadísticas' })).toBeVisible()
  } finally {
    await db().from('courses').delete().eq('id', c.id).throwOnError()
  }
})

test('los mensajes de contacto se leen en el panel, y solo un admin los ve', async ({ page, browser }) => {
  const nombre = `Contacto ${randomUUID().slice(0, 8)}`
  await db().from('contact_submissions').insert({
    name: nombre, email: 'festival@test.local', message: 'Hola:\n<img src=x onerror=alert(1)>', inquiry_type: 'festival',
  }).throwOnError()

  await admin(page)
  await page.getByRole('link', { name: 'Mensajes' }).click()
  const mensaje = page.getByRole('listitem').filter({ hasText: nombre })
  await expect(mensaje).toContainText('Festival')
  await expect(mensaje).toContainText('<img src=x onerror=alert(1)>')
  await expect(mensaje.getByRole('link', { name: 'Responder por correo' })).toHaveAttribute('href', /^mailto:festival%40test\.local\?subject=/)

  const otra = await (await browser.newContext()).newPage()
  await otra.goto('/admin/mensajes')
  await otra.waitForURL(/\/login/)
  await loginAs(otra, E2E_USER_EMAIL!, E2E_USER_PASSWORD!)
  await otra.goto('/admin/mensajes')
  await otra.waitForURL(/\/dashboard/)
  await expect(otra.getByText(nombre)).toHaveCount(0)
})

test('cambiar el vídeo: el anterior sigue hasta que el nuevo está listo, y si falla se queda', async ({ page }) => {
  const c = await curso()
  const viejo = `viejo-${randomUUID()}`
  mux.assets.set(viejo, { id: viejo, status: 'ready', playback_ids: [{ id: 'pb-viejo', policy: 'signed' }] })
  const l = await leccion(c.id, { mux_status: 'ready', mux_asset_id: viejo, mux_playback_id: 'pb-viejo' })
  const fila = async () => (await db().from('lessons').select('mux_asset_id, mux_playback_id, mux_status, mux_upload_id').eq('id', l.id).single().throwOnError()).data!
  const publicado = { mux_asset_id: viejo, mux_playback_id: 'pb-viejo', mux_status: 'ready' }

  await page.route('https://subida.mux.com/**', (r) => r.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*' } }))
  await admin(page)
  await page.goto(`/courses/${c.id}/${l.id}/edit`)

  const subir = async () => {
    await page.getByRole('button', { name: 'Cambiar vídeo' }).click()
    await page.getByLabel('Vídeo nuevo').setInputFiles({ name: 'nuevo.mp4', mimeType: 'video/mp4', buffer: Buffer.alloc(1024) })
    await expect(page.getByText(/Procesando vídeo/)).toBeVisible()
    await expect(page.getByText(/actual sigue publicado/)).toBeVisible()
    const { mux_upload_id, ...video } = await fila()
    expect(video).toEqual(publicado)
    return mux.uploads.get(mux_upload_id)!
  }

  // Primer intento: Mux no puede con el fichero.
  let up = await subir()
  mux.assets.set('malo', { id: 'malo', status: 'errored', playback_ids: [], errors: { type: 'invalid_input', messages: ['codec'] } })
  Object.assign(up, { status: 'asset_created', asset_id: 'malo' })
  await expect(page.getByText(/no es un vídeo válido.*anterior sigue publicado/)).toBeVisible({ timeout: 10_000 })
  expect(await fila()).toEqual({ ...publicado, mux_upload_id: null })
  await page.getByRole('button', { name: 'Dejar el actual' }).click()

  // Segundo intento: bien.
  up = await subir()
  const nuevo = `nuevo-${randomUUID()}`
  mux.assets.set(nuevo, { id: nuevo, status: 'ready', playback_ids: [{ id: 'pb-nuevo', policy: 'signed' }] })
  Object.assign(up, { status: 'asset_created', asset_id: nuevo })
  await expect(page.getByText('El vídeo nuevo ya está publicado.')).toBeVisible({ timeout: 10_000 })
  expect(await fila()).toEqual({ mux_asset_id: nuevo, mux_playback_id: 'pb-nuevo', mux_status: 'ready', mux_upload_id: null })
  expect(mux.deleted).toContain(viejo)
})

test('borrar una lección avisa de lo que se pierde, y borra también su vídeo', async ({ page }) => {
  const c = await curso()
  const asset = `borrar-${randomUUID()}`
  mux.assets.set(asset, { id: asset, status: 'ready', playback_ids: [] })
  const l = await leccion(c.id, { mux_status: 'ready', mux_asset_id: asset, mux_playback_id: 'pb' })
  const hija = await leccion(c.id, { parent_lesson_id: l.id })
  const a = await alumno('Progreso')
  await db().from('lesson_progress').insert({ user_id: a.id, lesson_id: l.id, is_completed: true }).throwOnError()

  await admin(page)
  await page.goto(`/courses/${c.id}/${l.id}/edit`)
  await expect(page.getByText(/tiene 1 lección dentro/)).toBeVisible()

  await db().from('lessons').delete().eq('id', hija.id).throwOnError()
  await page.reload()
  await page.getByRole('button', { name: 'Borrar esta lección' }).click()
  await expect(page.getByText('El avance de 1 alumno que la completó')).toBeVisible()
  await page.getByRole('button', { name: 'Sí, borrar para siempre' }).click()
  await page.waitForURL(/\/admin\/cursos/)

  const { data } = await db().from('lessons').select('id').eq('id', l.id).throwOnError()
  expect(data).toEqual([])
  await expect.poll(() => mux.deleted).toContain(asset)
})
