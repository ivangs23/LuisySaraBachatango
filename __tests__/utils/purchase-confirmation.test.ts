import { describe, it, expect, vi, beforeEach } from 'vitest'

// `utils/email/*` está marcado `server-only`, que lanza fuera de un Server
// Component. Se neutraliza igual que en el resto de la suite.
vi.mock('server-only', () => ({}))

const fetchMock = vi.fn()
beforeEach(() => {
  vi.clearAllMocks()
  process.env.RESEND_API_KEY = 're_test'
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockResolvedValue({ ok: true, json: async () => ({ id: 'e1' }) })
})

import { sendPurchaseConfirmation, PURCHASE_CONFIRMATION_SUBJECT } from '@/utils/email/purchase-confirmation'

describe('sendPurchaseConfirmation', () => {
  it('new account: posts to Resend with the access copy', async () => {
    await sendPurchaseConfirmation({ email: 'ana@example.com', fullName: 'Ana', existingAccount: false })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://api.resend.com/emails')
    const body = JSON.parse(init.body)
    expect(body.to).toEqual(['ana@example.com'])
    expect(body.from).toContain('noreply@luisysarabachatango.com')
    expect(body.html).toMatch(/contrase/i)
  })
  it('existing account: uses the "entra con tu cuenta" copy', async () => {
    await sendPurchaseConfirmation({ email: 'ana@example.com', fullName: null, existingAccount: true })
    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(body.html).toMatch(/cuenta/i)
  })
  it('confirma la renuncia al desistimiento, con fecha y condiciones, solo si consta', async () => {
    await sendPurchaseConfirmation({ email: 'a@example.com', fullName: null, existingAccount: true, digitalExecutionConsentAt: '2026-12-28T23:30:00Z' })
    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    for (const parte of [body.html, body.text]) {
      // 23:30 UTC ya es día 29 en España.
      expect(parte).toContain('El 29 de diciembre de 2026 pediste el acceso inmediato')
      expect(parte).toContain('/legal/terms')
    }
    await sendPurchaseConfirmation({ email: 'a@example.com', fullName: null, existingAccount: true })
    expect(fetchMock.mock.calls[1][1].body).not.toContain('desistimiento')
  })
  it('sends a plain-text alternative alongside the HTML', async () => {
    // Un correo sin text/plain puntúa peor en los filtros antispam y es lo
    // único que ven los clientes que bloquean HTML.
    await sendPurchaseConfirmation({ email: 'ana@example.com', fullName: 'Ana', existingAccount: false })
    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(typeof body.text).toBe('string')
    expect(body.text.length).toBeGreaterThan(80)
    expect(body.text).not.toMatch(/<[a-z]/i)          // sin etiquetas sueltas
    expect(body.text).toMatch(/https?:\/\//)          // los enlaces sobreviven
  })
  it('carries the brand header and a preheader', async () => {
    await sendPurchaseConfirmation({ email: 'ana@example.com', fullName: 'Ana', existingAccount: false })
    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(body.html).toContain('/icon.png')           // el logo real
    expect(body.html).toMatch(/alt="[^"]+"/)           // con texto alternativo
    // La línea de vista previa de la bandeja va oculta en el cuerpo.
    expect(body.html).toMatch(/max-height:0;overflow:hidden/)
  })
  it('points the logo at the public domain even if BASE_URL is a dev origin', async () => {
    // Un cliente de correo no tiene localhost: si el logo colgara de
    // NEXT_PUBLIC_BASE_URL y ese valor apuntara a desarrollo, la imagen se
    // rompería en la bandeja de todos los compradores sin aviso. Pasó en una
    // prueba real, así que se fija aquí.
    vi.resetModules()
    process.env.NEXT_PUBLIC_BASE_URL = 'http://localhost:3000'
    const { sendPurchaseConfirmation: fresco } = await import('@/utils/email/purchase-confirmation')
    await fresco({ email: 'ana@example.com', fullName: 'Ana', existingAccount: false })
    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    const src = body.html.match(/<img src="([^"]+)"/)?.[1]
    expect(src).toBe('https://luisysarabachatango.com/icon.png')
    expect(src).not.toContain('localhost')
    delete process.env.NEXT_PUBLIC_BASE_URL
  })
  it('identifies the sender in the footer, as commercial email requires', async () => {
    await sendPurchaseConfirmation({ email: 'ana@example.com', fullName: 'Ana', existingAccount: false })
    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(body.html).toContain('LS ESCUELA DE BAILES')
    expect(body.html).toContain('E09928052')
  })
  it('uses the fixed subject that /admin/correos looks for', async () => {
    await sendPurchaseConfirmation({ email: 'ana@example.com', fullName: 'Ana', existingAccount: false })
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).subject).toBe(PURCHASE_CONFIRMATION_SUBJECT)
  })
  it('reports true when Resend accepts the email', async () => {
    await expect(sendPurchaseConfirmation({ email: 'a@b.com', fullName: 'A', existingAccount: false })).resolves.toBe(true)
  })
  it('never throws when Resend fails, and reports false', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 500, text: async () => 'boom' })
    await expect(sendPurchaseConfirmation({ email: 'a@b.com', fullName: 'A', existingAccount: false })).resolves.toBe(false)
  })
  it('no-op without RESEND_API_KEY, and reports false', async () => {
    delete process.env.RESEND_API_KEY
    await expect(sendPurchaseConfirmation({ email: 'a@b.com', fullName: 'A', existingAccount: false })).resolves.toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })
  it('never throws when fetch itself rejects (network error), and reports false', async () => {
    fetchMock.mockRejectedValue(new Error('network down'))
    await expect(sendPurchaseConfirmation({ email: 'a@b.com', fullName: 'A', existingAccount: false })).resolves.toBe(false)
  })

  // El botón de "fijar contraseña" (tarea 6 del plan): la cuenta se crea sin
  // contraseña durante la compra y el comprador la elige desde este enlace.
  describe('con setPasswordUrl (cuenta nueva, sin contraseña elegida en la compra)', () => {
    const setPasswordUrl = 'https://luisysarabachatango.com/auth/confirm?token_hash=abc123&type=recovery&next=/reset-password'

    it('el botón lleva al enlace de fijar contraseña, no a /login', async () => {
      await sendPurchaseConfirmation({ email: 'ana@example.com', fullName: 'Ana', existingAccount: false, setPasswordUrl })
      const body = JSON.parse(fetchMock.mock.calls[0][1].body)
      expect(body.html).toContain('token_hash=abc123')
      expect(body.html).toMatch(/crea tu contraseña/i)
      expect(body.text).toContain('token_hash=abc123')
    })

    it('nunca dice "la contraseña que elegiste" cuando no se eligió ninguna', async () => {
      await sendPurchaseConfirmation({ email: 'ana@example.com', fullName: 'Ana', existingAccount: false, setPasswordUrl })
      const body = JSON.parse(fetchMock.mock.calls[0][1].body)
      expect(body.html).not.toMatch(/elegiste durante la compra/i)
      expect(body.text).not.toMatch(/elegiste durante la compra/i)
    })

    it('avisa de que el enlace caduca y es de un solo uso, con la salida de "olvidé mi contraseña"', async () => {
      await sendPurchaseConfirmation({ email: 'ana@example.com', fullName: 'Ana', existingAccount: false, setPasswordUrl })
      const body = JSON.parse(fetchMock.mock.calls[0][1].body)
      expect(body.html).toMatch(/caduca/i)
      expect(body.html).toMatch(/olvidaste tu contraseña/i)
    })
  })

  describe('sin setPasswordUrl', () => {
    it('cuenta ya existente: manda al login de siempre, sin mencionar crear contraseña', async () => {
      await sendPurchaseConfirmation({ email: 'ana@example.com', fullName: 'Ana', existingAccount: true })
      const body = JSON.parse(fetchMock.mock.calls[0][1].body)
      expect(body.html).toContain('/login')
      expect(body.html).not.toMatch(/crea tu contraseña/i)
    })

    it('cuenta nueva sin enlace (compra en vuelo con el flujo antiguo): sigue diciendo que use la contraseña de la compra', async () => {
      await sendPurchaseConfirmation({ email: 'ana@example.com', fullName: 'Ana', existingAccount: false })
      const body = JSON.parse(fetchMock.mock.calls[0][1].body)
      expect(body.html).toMatch(/contraseña que elegiste durante la compra/i)
      expect(body.html).toContain('/login')
      expect(body.html).not.toMatch(/crea tu contraseña/i)
    })
  })

  // Hallazgo 1 de la revisión (AUDITORIA-2026-09): "sin setPasswordUrl" por sí
  // solo es ambiguo. Puede ser una compra en vuelo del flujo antiguo (arriba,
  // SÍ tiene contraseña real) o una cuenta nueva sin contraseña cuyo enlace
  // falló al generarse (aquí, NO tiene ninguna). Confundirlas le decía al
  // segundo comprador que usara una contraseña que nunca existió.
  describe('sin setPasswordUrl, accountHasNoPassword (el enlace no se pudo generar)', () => {
    it('nunca dice "la contraseña que elegiste" cuando no se eligió ninguna', async () => {
      await sendPurchaseConfirmation({ email: 'ana@example.com', fullName: 'Ana', existingAccount: false, accountHasNoPassword: true })
      const body = JSON.parse(fetchMock.mock.calls[0][1].body)
      expect(body.html).not.toMatch(/elegiste durante la compra/i)
      expect(body.text).not.toMatch(/elegiste durante la compra/i)
    })

    it('dice explícitamente que la cuenta todavía no tiene contraseña', async () => {
      await sendPurchaseConfirmation({ email: 'ana@example.com', fullName: 'Ana', existingAccount: false, accountHasNoPassword: true })
      const body = JSON.parse(fetchMock.mock.calls[0][1].body)
      expect(body.html).toMatch(/todavía no tiene contraseña/i)
    })

    it('el botón principal manda a "¿Olvidaste tu contraseña?" en vez de a /login', async () => {
      await sendPurchaseConfirmation({ email: 'ana@example.com', fullName: 'Ana', existingAccount: false, accountHasNoPassword: true })
      const body = JSON.parse(fetchMock.mock.calls[0][1].body)
      expect(body.html).toMatch(/olvidaste tu contraseña/i)
      expect(body.html).toContain('/forgot-password')
      expect(body.html).not.toContain('/login')
    })
  })
})
