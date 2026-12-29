import { randomUUID } from 'node:crypto'
import { test, expect, type APIRequestContext, type Page } from '@playwright/test'
import { createClient } from '@supabase/supabase-js'
import Stripe from 'stripe'
import { loginAs } from './fixtures/auth'

/**
 * Compras de principio a fin contra la base de datos local. Los avisos de
 * Stripe se firman aquí con el secreto local, así que pasan por el webhook de
 * verdad y por las restricciones reales de `course_purchases`.
 */
const { NEXT_PUBLIC_SUPABASE_URL: url = '', SUPABASE_SERVICE_ROLE_KEY: key = '', STRIPE_WEBHOOK_SECRET: secret = '' } = process.env
const local = /^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url)
const CURSO = 'f89a576f-4a77-40f7-93e9-23e6c820ee92'

test.skip(!local || !key || !secret, 'Solo contra la base de datos local')

const db = () => createClient(url, key, { auth: { persistSession: false } })
const compras = async (userId: string) =>
  (await db().from('course_purchases').select('*').eq('user_id', userId)).data ?? []

async function avisar(request: APIRequestContext, type: string, object: Record<string, unknown>) {
  const payload = JSON.stringify({ id: `evt_${randomUUID()}`, object: 'event', type, data: { object } })
  const res = await request.post('/api/webhooks/stripe', {
    data: payload,
    headers: {
      'content-type': 'application/json',
      'stripe-signature': new Stripe('sk_test_dummy').webhooks.generateTestHeaderString({ payload, secret }),
    },
  })
  expect(res.status()).toBe(200)
}

/** `creada` en segundos: Stripe la pone al abrir el pago, no al cobrar. */
const sesionWeb = (userId: string, creada = Math.floor(Date.now() / 1000)) => ({
  id: `cs_test_${randomUUID()}`, object: 'checkout.session', created: creada, payment_status: 'paid',
  amount_total: 11900, currency: 'eur', customer: null, payment_intent: `pi_${randomUUID()}`,
  metadata: { userId, courseId: CURSO, source: 'web' },
})

async function alumno() {
  const email = `compra-${randomUUID().slice(0, 8)}@test.local`
  const password = randomUUID()
  const { data, error } = await db().auth.admin.createUser({ email, password, email_confirm: true })
  if (error) throw error
  return { id: data.user.id, email, password }
}

async function rellenar(page: Page, email: string) {
  await page.goto(`/curso-bachatango/comprar?courseId=${CURSO}`)
  const rechazar = page.getByRole('button', { name: 'Rechazar' })
  if (await rechazar.isVisible()) await rechazar.click()
  await page.locator('#lc-name').fill('Ana Prueba')
  await page.locator('#lc-email').fill(email)
  for (const c of ['isAdult', 'acceptTerms', 'acceptDigitalExecution']) await page.locator(`input[name=${c}]`).check()
  await page.locator('form:has(#lc-email) button[type=submit]').click()
}

test('página de venta: compra, y al repetir con el mismo correo no deja pagar', async ({ page }) => {
  const email = `Venta-${randomUUID().slice(0, 8)}@test.local`
  await rellenar(page, email)
  await page.waitForURL(/\/gracias\?demo=1/)

  await rellenar(page, email.toUpperCase())
  await page.waitForURL(/error=owned/)
  const aviso = page.locator('#lc-form-error')
  await expect(aviso).toContainText('Ya tienes este curso con este correo')
  await aviso.getByRole('link', { name: 'Entra en tu cuenta' }).click()
  await page.waitForURL(/\/login/)

  const { data } = await db().from('profiles').select('id').eq('email', email.toLowerCase()).single()
  expect(await compras(data!.id)).toHaveLength(1)
})

test('con sesión: pedir el pago de un curso que ya se tiene lleva al curso', async ({ page, request }) => {
  const a = await alumno()
  await avisar(request, 'checkout.session.completed', sesionWeb(a.id))
  await loginAs(page, a.email, a.password)
  const res = await page.request.post('/api/checkout', { data: { courseId: CURSO } })
  expect(await res.json()).toEqual({ url: `/courses/${CURSO}`, alreadyOwned: true })
})

test('con sesión: la casilla de acceso inmediato es obligatoria y queda guardada', async ({ page, request }) => {
  const a = await alumno()
  await loginAs(page, a.email, a.password)
  await page.goto(`/courses/${CURSO}`)
  const rechazar = page.getByRole('button', { name: 'Rechazar' })
  if (await rechazar.isVisible()) await rechazar.click()

  // Saltarse el navegador no sirve: el servidor también la pide.
  expect((await page.request.post('/api/checkout', { data: { courseId: CURSO } })).status()).toBe(400)

  const comprar = page.getByRole('button', { name: /Comprar curso/ })
  await comprar.click()
  await expect(page.locator('input[name=acceptDigitalExecution]:invalid')).toHaveCount(1)
  expect(await compras(a.id)).toHaveLength(0)

  await page.locator('input[name=acceptDigitalExecution]').check()
  const pago = page.waitForResponse('**/api/checkout')
  await comprar.click()
  expect((await pago).status()).toBe(200)
  await expect.poll(async () => (await compras(a.id)).length).toBe(1)

  const b = await alumno()
  const s = sesionWeb(b.id)
  const aceptado = '2026-12-29T10:00:00+00:00'
  await avisar(request, 'checkout.session.completed', { ...s, metadata: { ...s.metadata, digital_execution_consent_at: aceptado } })
  const { data } = await db().from('profiles').select('digital_execution_consent_at').eq('id', b.id).single()
  expect(data!.digital_execution_consent_at).toBe(aceptado)
})

test('Stripe repite el aviso, o llega un segundo pago: sigue habiendo una sola compra', async ({ request }) => {
  const a = await alumno()
  const s = sesionWeb(a.id)
  await Promise.all([1, 2, 3].map(() => avisar(request, 'checkout.session.completed', s)))
  await avisar(request, 'checkout.session.completed', sesionWeb(a.id))
  const filas = await compras(a.id)
  expect(filas).toHaveLength(1)
  expect(filas[0].stripe_session_id).toBe(s.id)
})

test('reembolso y nueva compra: pierde el acceso, lo recupera, y el pago antiguo no lo revive', async ({ request }) => {
  const a = await alumno()
  const reembolsar = (pi: string) =>
    avisar(request, 'charge.refunded', { id: 'ch_1', object: 'charge', amount: 11900, amount_refunded: 11900, payment_intent: pi })
  const primera = sesionWeb(a.id)
  await avisar(request, 'checkout.session.completed', primera)
  await reembolsar(primera.payment_intent)
  expect((await compras(a.id))[0].refunded_at).not.toBeNull()

  const segunda = sesionWeb(a.id, Math.floor(Date.now() / 1000) + 5)
  await avisar(request, 'checkout.session.completed', segunda)
  let filas = await compras(a.id)
  expect(filas).toHaveLength(1)
  expect(filas[0]).toMatchObject({ refunded_at: null, stripe_session_id: segunda.id, stripe_payment_intent: segunda.payment_intent })

  await reembolsar(segunda.payment_intent)
  await avisar(request, 'checkout.session.completed', primera)
  filas = await compras(a.id)
  expect(filas[0].refunded_at).not.toBeNull()
})

test('las condiciones enlazan un formulario de desistimiento que se descarga', async ({ page }) => {
  await page.goto('/legal/terms')
  const enlace = page.locator('a[href$="/formulario-solicitud-desistimiento.pdf"]')
  await expect(enlace).toHaveCount(1)
  const res = await page.request.get('/formulario-solicitud-desistimiento.pdf')
  expect(res.status()).toBe(200)
  expect(res.headers()['content-type']).toContain('pdf')
})
