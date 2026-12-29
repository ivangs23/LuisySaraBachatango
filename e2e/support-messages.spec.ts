import { test, expect } from '@playwright/test'
import { loginAs } from './fixtures/auth'

const { E2E_USER_ID, E2E_USER_EMAIL, E2E_USER_PASSWORD, E2E_ADMIN_EMAIL, E2E_ADMIN_PASSWORD } = process.env

test('el mensaje de un administrador aparece en la campana del alumno', async ({ browser }) => {
  test.skip(!E2E_USER_ID || !E2E_USER_EMAIL || !E2E_ADMIN_EMAIL, 'Faltan las cuentas de prueba')
  const title = `Aviso ${Date.now()}`

  const admin = await (await browser.newContext()).newPage()
  await loginAs(admin, E2E_ADMIN_EMAIL!, E2E_ADMIN_PASSWORD!)
  await admin.goto(`/admin/alumnos/${E2E_USER_ID}`)
  await admin.getByRole('button', { name: 'Rechazar' }).click()
  await admin.getByRole('button', { name: /Enviar notificación/ }).click()
  const form = admin.locator('form:has(textarea)').last()
  await form.locator('input').first().fill(title)
  await form.locator('textarea').fill('Texto del aviso')
  await form.locator('button[type=submit]').click()
  await expect(form).toBeHidden()

  const student = await (await browser.newContext()).newPage()
  await loginAs(student, E2E_USER_EMAIL!, E2E_USER_PASSWORD!)
  await student.goto('/dashboard')
  await student.getByRole('button', { name: 'Rechazar' }).click()
  await student.locator('button[aria-label*="otifica"]').first().click()
  await expect(student.getByText(title)).toBeVisible()
  await expect(student.getByText('Texto del aviso').first()).toBeVisible()
})
