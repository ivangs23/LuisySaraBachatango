import { test, expect } from '@playwright/test'
import { loginAs } from './fixtures/auth'

/**
 * Admin CRUD flows: create / edit a course, access the submissions grading page.
 *
 * Requires:
 *   E2E_ADMIN_EMAIL / E2E_ADMIN_PASSWORD
 *
 * IMPORTANT: there is no course-delete UI or action in the app, so courses
 * created by these tests LEAK. To keep the test corpus from polluting public
 * views we always create courses with `isPublished = false`.
 */

const adminEmail = process.env.E2E_ADMIN_EMAIL
const adminPassword = process.env.E2E_ADMIN_PASSWORD

async function findFirstCourseId(page: import('@playwright/test').Page): Promise<string | null> {
  await page.goto('/courses')
  return page.evaluate(() => {
    const anchors = Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href^="/courses/"]'))
    const match = anchors.find((a) => /^\/courses\/[0-9a-f-]{10,}$/i.test(a.getAttribute('href') || ''))
    const href = match?.getAttribute('href') || null
    return href ? href.replace('/courses/', '') : null
  })
}

test.describe('Admin CRUD flows', () => {
  test.skip(!adminEmail || !adminPassword, 'E2E_ADMIN_EMAIL / E2E_ADMIN_PASSWORD not set')

  test('admin creates a course (unpublished) via /courses/create', async ({ page }) => {
    await loginAs(page, adminEmail!, adminPassword!)
    await page.goto('/courses/create')

    await expect(page.getByRole('heading', { name: /Crear Nuevo Curso/i })).toBeVisible()

    const title = `E2E course ${Date.now()}`
    await page.locator('#title').fill(title)
    await page.locator('#description').fill('Unpublished course created by Playwright e2e suite.')
    await page.locator('#year').fill('2030')
    await page.locator('#month').selectOption('1')
    // Leave courseType at default (membership). If the form renders priceEur
    // conditionally, we skip filling it.
    // Ensure isPublished is unchecked so this course never appears publicly.
    const publishedCheckbox = page.locator('#isPublished')
    if (await publishedCheckbox.isChecked()) {
      await publishedCheckbox.uncheck()
    }

    // La portada es obligatoria. PNG de 1×1.
    await page.locator('#course-image').setInputFiles({
      name: 'portada.png',
      mimeType: 'image/png',
      buffer: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64',
      ),
    })

    await page.getByRole('button', { name: /Crear Curso|Create Course/i }).click()

    // Crear devuelve al catálogo; el curso oculto se ve en el panel.
    await page.waitForURL(/\/courses$/, { timeout: 15_000 })
    await page.goto('/admin/cursos')
    await expect(page.getByText(title).first()).toBeVisible()
  })

  test('admin edit page loads with prepopulated fields', async ({ page }) => {
    await loginAs(page, adminEmail!, adminPassword!)
    const courseId = await findFirstCourseId(page)
    test.skip(!courseId, 'No published courses in DB to edit')

    await page.goto(`/courses/${courseId}/edit`)
    await expect(page.getByRole('heading', { name: /^Editar /, level: 1 })).toBeVisible()
    // Title input must carry a non-empty value (prepopulated from DB).
    const titleValue = await page.locator('#title').inputValue()
    expect(titleValue.length).toBeGreaterThan(0)

    // Save button is disabled until the form becomes dirty.
    const saveButton = page.getByRole('button', { name: /Guardar Cambios|Save Changes/i })
    await expect(saveButton).toBeDisabled()

    // Dirty the description to enable the save button.
    const descInput = page.locator('#description')
    const originalDesc = (await descInput.inputValue()) || ''
    await descInput.fill(`${originalDesc} [touched-${Date.now()}]`)
    await expect(saveButton).toBeEnabled()

    // Restore original to avoid leaving edits behind.
    await descInput.fill(originalDesc)
    await expect(saveButton).toBeDisabled()
  })

  test('admin can reach /courses/create (is not redirected like non-admins)', async ({ page }) => {
    await loginAs(page, adminEmail!, adminPassword!)
    await page.goto('/courses/create')
    await expect(page).toHaveURL(/\/courses\/create$/)
    await expect(page.getByRole('heading', { name: /Crear Nuevo Curso/i })).toBeVisible()
  })

  test('submissions page is gated to admins', async ({ page }) => {
    await loginAs(page, adminEmail!, adminPassword!)
    // Find any course → its first lesson. We need a lesson id to hit the
    // submissions route. If none exists, skip.
    const courseId = await findFirstCourseId(page)
    test.skip(!courseId, 'No published courses')

    await page.goto(`/courses/${courseId}`)
    // Solo enlaces a lecciones: `/courses/:id/edit` también empieza igual.
    const lessonHref = await page.evaluate((id) => {
      const isLesson = new RegExp(`^/courses/${id}/[0-9a-f-]{36}$`)
      return Array.from(document.querySelectorAll('a')).map((a) => a.getAttribute('href') ?? '').find((h) => isLesson.test(h))
    }, courseId)
    test.skip(!lessonHref, 'Course has no lessons')
    const lessonId = lessonHref!.split('/').pop()

    const submissionsPath = `/courses/${courseId}/${lessonId}/submissions`
    const response = await page.goto(submissionsPath)
    // The page either renders the grading UI (when an assignment exists) or
    // calls notFound() (404). In either case, it must NOT redirect away.
    const status = response?.status() ?? 0
    const onTargetPath = page.url().includes('/submissions')
    expect(status === 404 || onTargetPath).toBe(true)
  })
})
