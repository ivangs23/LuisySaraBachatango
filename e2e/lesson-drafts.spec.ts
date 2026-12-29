import { randomUUID } from 'node:crypto'
import { test, expect } from '@playwright/test'
import { createClient } from '@supabase/supabase-js'
import { loginAs } from './fixtures/auth'

/**
 * Lecciones en borrador, con la RLS de verdad: lo que un alumno no debe ver no
 * lo tiene que ver ni en la web ni preguntando directamente a la base de datos.
 */
const {
  NEXT_PUBLIC_SUPABASE_URL: url = '', NEXT_PUBLIC_SUPABASE_ANON_KEY: anon = '', SUPABASE_SERVICE_ROLE_KEY: key = '',
  E2E_ADMIN_EMAIL, E2E_ADMIN_PASSWORD, E2E_USER_ID, E2E_USER_EMAIL, E2E_USER_PASSWORD,
} = process.env
const db = () => createClient(url, key, { auth: { persistSession: false } })

test.skip(!/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url) || !key, 'Solo contra la base de datos local')

/** Curso comprado por la alumna, con una lección publicada y completada. */
async function curso() {
  const c = { id: randomUUID(), title: `Borradores ${randomUUID().slice(0, 8)}`, course_type: 'complete', is_published: true, price_eur: 10 }
  await db().from('courses').insert(c).throwOnError()
  await db().from('course_purchases').insert({
    user_id: E2E_USER_ID, course_id: c.id, stripe_session_id: `cs_test_${randomUUID()}`, amount_paid: 1000,
  }).throwOnError()
  const l = { id: randomUUID(), course_id: c.id, title: 'La publicada', order: 1, release_date: '2026-01-01T00:00:00Z' }
  await db().from('lessons').insert(l).throwOnError()
  await db().from('lesson_progress').insert({ user_id: E2E_USER_ID, lesson_id: l.id, is_completed: true }).throwOnError()
  return { ...c, publicada: l.id }
}

test('una lección nueva nace en borrador, la alumna no la ve, y aparece al publicarla', async ({ page, browser }) => {
  const c = await curso()
  try {
    await loginAs(page, E2E_ADMIN_EMAIL!, E2E_ADMIN_PASSWORD!)
    await page.goto(`/courses/${c.id}/add-lesson`)
    await page.locator('#lesson-title').fill('La nueva')
    await page.locator('#lesson-order').fill('2')
    await page.getByRole('button', { name: 'Crear lección' }).click()
    await page.waitForURL(/\/edit$/)
    const id = page.url().split('/').at(-2)!
    await expect(page.getByText('Solo la veis los administradores.', { exact: false })).toBeVisible()

    await page.goto(`/courses/${c.id}`)
    await expect(page.getByText('Borrador · solo la ven los administradores')).toBeVisible()

    const alumna = await (await browser.newContext()).newPage()
    await loginAs(alumna, E2E_USER_EMAIL!, E2E_USER_PASSWORD!)
    await alumna.goto(`/courses/${c.id}`)
    await expect(alumna.getByText('1/1')).toBeVisible()
    await expect(alumna.getByText('La nueva')).toHaveCount(0)
    await alumna.goto(`/courses/${c.id}/${c.publicada}`)
    await expect(alumna.getByRole('heading', { name: 'La publicada', level: 1 })).toBeVisible()
    await expect(alumna.getByText('La nueva')).toHaveCount(0)
    expect((await alumna.goto(`/courses/${c.id}/${id}`))?.status()).toBe(404)

    await page.goto(`/courses/${c.id}/${id}/edit`)
    await page.getByRole('button', { name: 'Publicar lección' }).click()
    await expect(page.getByRole('button', { name: 'Pasar a borrador' })).toBeVisible()

    await alumna.goto(`/courses/${c.id}`)
    await expect(alumna.getByText('1/2')).toBeVisible()
    await alumna.goto(`/courses/${c.id}/${c.publicada}`)
    await expect(alumna.getByText('La nueva').first()).toBeVisible()

    // Y vuelve a desaparecer en cuanto se esconde.
    await page.getByRole('button', { name: 'Pasar a borrador' }).click()
    await expect(page.getByRole('button', { name: 'Publicar lección' })).toBeVisible()
    await alumna.reload()
    await expect(alumna.getByRole('heading', { name: 'La publicada', level: 1 })).toBeVisible()
    await expect(alumna.getByText('La nueva')).toHaveCount(0)
  } finally {
    await db().from('courses').delete().eq('id', c.id).throwOnError()
  }
})

test('un borrador no impide sacar el certificado', async ({ page }) => {
  const c = await curso()
  try {
    await db().from('lessons').insert({ course_id: c.id, title: 'A medias', order: 2, is_published: false }).throwOnError()
    await loginAs(page, E2E_USER_EMAIL!, E2E_USER_PASSWORD!)
    await page.goto(`/courses/${c.id}`)
    const rechazar = page.getByRole('button', { name: 'Rechazar' })
    if (await rechazar.isVisible()) await rechazar.click()
    await page.getByRole('button', { name: /certificado|diploma/i }).first().click()
    await page.getByRole('textbox').first().fill('Alumna de Prueba')
    await page.getByRole('textbox').first().press('Enter')
    await expect.poll(async () => (await db().from('course_completions').select('lessons_total').eq('course_id', c.id)).data)
      .toEqual([{ lessons_total: 1 }])
  } finally {
    await db().from('courses').delete().eq('id', c.id).throwOnError()
  }
})

test('la base de datos no enseña un borrador, ni su tarea, ni sus comentarios, a quien compró el curso', async () => {
  const c = await curso()
  try {
    // Gratuita además de comprada: ninguna de las dos vías debe abrirlo.
    const id = randomUUID()
    await db().from('lessons').insert({ id, course_id: c.id, title: 'Secreta', order: 2, is_free: true, is_published: false }).throwOnError()
    await db().from('assignments').insert({ lesson_id: id, course_id: c.id, title: 'Tarea secreta' }).throwOnError()
    await db().from('comments').insert({ lesson_id: id, user_id: E2E_USER_ID, content: 'secreto' }).throwOnError()

    const entrar = async (email: string, password: string) => {
      const sb = createClient(url, anon, { auth: { persistSession: false } })
      const { error } = await sb.auth.signInWithPassword({ email, password })
      if (error) throw error
      return sb
    }
    const ver = async (sb: ReturnType<typeof db>) => {
      const [l, a, m] = await Promise.all([
        sb.from('lessons').select('id').eq('id', id).throwOnError(),
        sb.from('assignments').select('id').eq('lesson_id', id).throwOnError(),
        sb.from('comments').select('id').eq('lesson_id', id).throwOnError(),
      ])
      return [l.data.length, a.data.length, m.data.length]
    }
    const alumna = await entrar(E2E_USER_EMAIL!, E2E_USER_PASSWORD!)
    const administradora = await entrar(E2E_ADMIN_EMAIL!, E2E_ADMIN_PASSWORD!)
    const anonimo = createClient(url, anon, { auth: { persistSession: false } })

    expect(await ver(alumna)).toEqual([0, 0, 0])
    expect((await anonimo.from('lessons').select('id').eq('id', id).throwOnError()).data).toEqual([])
    expect(await ver(administradora)).toEqual([1, 1, 1])

    // La alumna no puede publicársela ella misma.
    await alumna.from('lessons').update({ is_published: true }).eq('id', id)
    expect((await db().from('lessons').select('is_published').eq('id', id).single().throwOnError()).data).toEqual({ is_published: false })

    // Publicada, sí la ve todo el que debe.
    await db().from('lessons').update({ is_published: true }).eq('id', id).throwOnError()
    expect(await ver(alumna)).toEqual([1, 1, 1])
    expect((await anonimo.from('lessons').select('id').eq('id', id).throwOnError()).data).toHaveLength(1)
  } finally {
    await db().from('courses').delete().eq('id', c.id).throwOnError()
  }
})
