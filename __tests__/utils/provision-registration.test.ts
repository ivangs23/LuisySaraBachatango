import { describe, it, expect, vi, beforeEach } from 'vitest'
import type Stripe from 'stripe'

const sendMock = vi.fn().mockResolvedValue(undefined)
vi.mock('@/utils/email/purchase-confirmation', () => ({ sendPurchaseConfirmation: (...a: unknown[]) => sendMock(...a) }))
const alertaMock = vi.fn()
vi.mock('@/utils/alerta', async (orig) => ({
  ...(await orig() as object),
  alertaCritica: (...a: unknown[]) => alertaMock(...a),
}))
const guestMock = vi.fn().mockResolvedValue({ ok: true, userId: 'u-guest' })
vi.mock('@/utils/checkout/provision-guest', () => ({ provisionGuestPurchase: (...a: unknown[]) => guestMock(...a) }))

import { provisionFromPending } from '@/utils/checkout/provision-registration'

// Minimal chainable Supabase admin double. Models the exact chains the impl
// uses: profiles.update(cols).eq()  (2-link, awaitable), profiles
// .update({stripe_customer_id}).eq().is()  (3-link), and course_purchases
// .upsert().select('id')  (returns { data, error }).
function makeAdmin(opts: {
  pending?: Record<string, unknown> | null
  profileByEmail?: { id: string; terms_accepted_at?: string | null } | null
  createUser?: { id?: string; error?: { message: string; status?: number } }
  /** Estado de confirmación del usuario YA existente que resuelva por email. */
  existingConfirmed?: boolean
  purchaseInserted?: Array<{ id: string }>          // [] => idempotent duplicate (no email)
  purchaseError?: { code?: string; message?: string }
  profileSequence?: Array<{ id: string; terms_accepted_at?: string | null } | null>    // successive profiles-by-email lookups (race)
  existingPurchase?: { id: string } | null          // course_purchases row for session.id (orphan check)
  /** Token que devuelve generateLink. `null` simula la respuesta sin hashed_token. */
  generateLinkToken?: string | null
  /** Simula que generateLink devuelve un `error` real (rate limit, fallo transitorio...). */
  generateLinkError?: { message: string; status?: number }
} = {}) {
  const calls = { digitalConsent: [] as unknown[], profileColumns: [] as unknown[], customerId: [] as unknown[], purchaseUpsert: [] as unknown[], pendingDelete: [] as string[], createUser: [] as unknown[],
    getUserById: [] as string[], confirmed: [] as string[], generateLink: [] as unknown[] }
  const seq = opts.profileSequence
  let seqI = 0
  const nextProfile = () => seq ? (seq[Math.min(seqI++, seq.length - 1)] ?? null) : (opts.profileByEmail ?? null)
  const purchaseInserted = opts.purchaseInserted ?? [{ id: 'purch-1' }]
  const admin = {
    from(table: string) {
      if (table === 'pending_registrations') {
        return {
          select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: opts.pending ?? null }) }) }),
          delete: () => ({ eq: (_c: string, id: string) => { calls.pendingDelete.push(id); return Promise.resolve({ error: null }) } }),
        }
      }
      if (table === 'profiles') {
        return {
          select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: nextProfile() }) }) }),
          update: (payload: Record<string, unknown>) => {
            // Solo la fecha de la casilla: tiene su propio filtro «si aún no hay».
            if (Object.keys(payload).join() === 'digital_execution_consent_at') {
              calls.digitalConsent.push(payload)
              return { eq: () => ({ is: () => Promise.resolve({ error: null }) }) }
            }
            const isCustomerId = 'stripe_customer_id' in payload
            if (isCustomerId) calls.customerId.push(payload); else calls.profileColumns.push(payload)
            return { eq: () => isCustomerId ? { is: () => Promise.resolve({ error: null }) } : Promise.resolve({ error: null }) }
          },
        }
      }
      if (table === 'course_purchases') {
        return {
          upsert: (payload: unknown) => { calls.purchaseUpsert.push(payload); return { select: () => Promise.resolve(opts.purchaseError ? { data: null, error: opts.purchaseError } : { data: purchaseInserted, error: null }) } },
          select: () => ({ eq: () => ({
            maybeSingle: async () => ({ data: opts.existingPurchase ?? null }),
            // Compra previa por usuario y curso, tras un 23505.
            eq: () => ({ maybeSingle: async () => ({ data: { id: 'p0', stripe_session_id: 'cs_otra', refunded_at: null }, error: null }) }),
          }) }),
        }
      }
      throw new Error('unexpected table ' + table)
    },
    auth: { admin: {
      createUser: async (attrs: unknown) => {
        calls.createUser.push(attrs)
        if (opts.createUser?.error) return { data: { user: null }, error: opts.createUser.error }
        return { data: { user: { id: opts.createUser?.id ?? 'new-user' } }, error: null }
      },
      getUserById: async (id: string) => {
        calls.getUserById.push(id)
        return {
          data: { user: { id, email_confirmed_at: opts.existingConfirmed === false ? null : '2026-01-01T00:00:00Z' } },
          error: null,
        }
      },
      updateUserById: async (id: string, attrs: { email_confirm?: boolean }) => {
        if (attrs.email_confirm) calls.confirmed.push(id)
        return { data: { user: { id } }, error: null }
      },
      generateLink: async (attrs: unknown) => {
        calls.generateLink.push(attrs)
        if (opts.generateLinkError) return { data: { properties: {} }, error: opts.generateLinkError }
        const token = opts.generateLinkToken === undefined ? 'hashed-tok-1' : opts.generateLinkToken
        return { data: { properties: token ? { hashed_token: token } : {} }, error: null }
      },
    } },
    __calls: calls,
  }
  return admin as unknown as import('@supabase/supabase-js').SupabaseClient & { __calls: typeof calls }
}

const PENDING = {
  id: 'pend-1', email: 'ana@example.com', full_name: 'Ana', password_hash: '$2b$12$abc',
  country: 'ES', city: 'Madrid', postal_code: '28001', date_of_birth: '1995-05-20', phone: '+34600', marketing_consent: true,
  marketing_consent_at: '2026-07-14T10:00:00Z', dance_level: 'principiante',
  terms_version: '2026-07-14', terms_accepted_at: '2026-07-14T10:00:00Z',
  digital_execution_consent_at: '2026-07-14T10:00:00Z',
  course_id: 'course-1', amount_expected: 12900,
}
const session = (over: Partial<Stripe.Checkout.Session> = {}) => ({
  id: 'cs_1', client_reference_id: 'pend-1', payment_status: 'paid', amount_total: 9900,
  customer: 'cus_1', metadata: {}, ...over,
} as unknown as Stripe.Checkout.Session)

beforeEach(() => vi.clearAllMocks())

describe('provisionFromPending', () => {
  it('new buyer: creates user (password_hash), updates enumerated profile cols, records purchase, deletes pending, emails (new)', async () => {
    const admin = makeAdmin({ pending: PENDING, profileByEmail: null, createUser: { id: 'u-new' } })
    const res = await provisionFromPending(session(), admin)
    expect(res).toEqual({ ok: true, userId: 'u-new', created: true, genuineInsert: true })
    expect(admin.__calls.createUser[0]).toEqual(expect.objectContaining({ email: 'ana@example.com', password_hash: '$2b$12$abc', email_confirm: true, user_metadata: { full_name: 'Ana' } }))
    // enumerated columns bucket only — never password_hash, never stripe_customer_id
    expect(admin.__calls.profileColumns[0]).toEqual(expect.objectContaining({ country: 'ES', city: 'Madrid', postal_code: '28001', date_of_birth: '1995-05-20', phone: '+34600', marketing_consent: true, dance_level: 'principiante', terms_version: '2026-07-14', terms_accepted_at: '2026-07-14T10:00:00Z', digital_execution_consent_at: '2026-07-14T10:00:00Z' }))
    expect(admin.__calls.profileColumns[0]).not.toHaveProperty('password_hash')
    expect(admin.__calls.customerId[0]).toEqual({ stripe_customer_id: 'cus_1' })
    expect(admin.__calls.purchaseUpsert[0]).toEqual(expect.objectContaining({ user_id: 'u-new', course_id: 'course-1', stripe_session_id: 'cs_1', amount_paid: 9900, source: 'landing' }))
    expect(admin.__calls.purchaseUpsert[0]).not.toHaveProperty('is_demo')
    expect(admin.__calls.pendingDelete).toEqual(['pend-1'])
    expect(sendMock).toHaveBeenCalledWith({ email: 'ana@example.com', fullName: 'Ana', existingAccount: false, digitalExecutionConsentAt: '2026-07-14T10:00:00Z' })
  })
  it('existing account CON consentimiento ya registrado: no crea usuario ni pisa columnas; emails (existing)', async () => {
    // Un usuario genuinamente preexistente ya tiene terms_accepted_at → no backfill.
    const admin = makeAdmin({ pending: PENDING, profileByEmail: { id: 'u-old', terms_accepted_at: '2025-01-01T00:00:00Z' } })
    const res = await provisionFromPending(session(), admin)
    expect(res).toEqual({ ok: true, userId: 'u-old', created: false, genuineInsert: true })
    expect(admin.__calls.createUser).toEqual([])
    expect(admin.__calls.profileColumns).toEqual([]) // no pisa a un usuario que ya tiene consentimiento
    expect(admin.__calls.purchaseUpsert[0]).toEqual(expect.objectContaining({ user_id: 'u-old' }))
    expect(admin.__calls.pendingDelete).toEqual(['pend-1'])
    expect(sendMock).toHaveBeenCalledWith({ email: 'ana@example.com', fullName: 'Ana', existingAccount: true, digitalExecutionConsentAt: '2026-07-14T10:00:00Z' })
    // La fila pendiente se borra: la fecha tiene que quedar en el perfil.
    expect(admin.__calls.digitalConsent).toEqual([{ digital_execution_consent_at: '2026-07-14T10:00:00Z' }])
  })

  it('cuenta preexistente SIN confirmar: la confirma, o el comprador no podría entrar', async () => {
    // Se registró por /signup, nunca pulsó el enlace de confirmación y ahora
    // compra. Sin esto paga, se le concede el acceso y no puede iniciar sesión:
    // `email_confirm: true` solo se ejecuta en la rama de creación.
    const admin = makeAdmin({
      pending: PENDING,
      profileByEmail: { id: 'u-old', terms_accepted_at: '2025-01-01T00:00:00Z' },
      existingConfirmed: false,
    })
    const res = await provisionFromPending(session(), admin)
    expect(res).toEqual({ ok: true, userId: 'u-old', created: false, genuineInsert: true })
    expect(admin.__calls.getUserById).toEqual(['u-old'])
    expect(admin.__calls.confirmed, 'no se confirmó al comprador').toEqual(['u-old'])
    // Y la compra se concede igualmente
    expect(admin.__calls.purchaseUpsert[0]).toEqual(expect.objectContaining({ user_id: 'u-old' }))
  })

  it('cuenta preexistente YA confirmada: no la toca', async () => {
    const admin = makeAdmin({
      pending: PENDING,
      profileByEmail: { id: 'u-old', terms_accepted_at: '2025-01-01T00:00:00Z' },
      existingConfirmed: true,
    })
    await provisionFromPending(session(), admin)
    expect(admin.__calls.getUserById).toEqual(['u-old'])
    expect(admin.__calls.confirmed).toEqual([])
  })

  it('cuenta nueva: no hace la comprobación, ya nace confirmada', async () => {
    const admin = makeAdmin({ pending: PENDING, profileByEmail: null, createUser: { id: 'u-new' } })
    await provisionFromPending(session(), admin)
    expect(admin.__calls.createUser[0]).toEqual(expect.objectContaining({ email_confirm: true }))
    expect(admin.__calls.getUserById, 'consulta innecesaria en la ruta habitual').toEqual([])
  })

  it('B2: cuenta resuelta SIN terms_accepted_at → backfill del consentimiento en el reintento', async () => {
    // Escenario: un intento previo creó el usuario pero el UPDATE de consent
    // falló; el retry lo resuelve (created=false) y debe rellenar el consentimiento.
    const admin = makeAdmin({ pending: PENDING, profileByEmail: { id: 'u-old', terms_accepted_at: null } })
    const res = await provisionFromPending(session(), admin)
    expect(res).toEqual({ ok: true, userId: 'u-old', created: false, genuineInsert: true })
    expect(admin.__calls.createUser).toEqual([])
    expect(admin.__calls.profileColumns[0]).toEqual(expect.objectContaining({
      terms_version: '2026-07-14', terms_accepted_at: '2026-07-14T10:00:00Z', marketing_consent: true,
      digital_execution_consent_at: '2026-07-14T10:00:00Z',
    }))
  })
  it('isDemo: marks user_metadata.is_demo and purchase.is_demo', async () => {
    const admin = makeAdmin({ pending: PENDING, profileByEmail: null, createUser: { id: 'u-new' } })
    await provisionFromPending(session(), admin, { isDemo: true })
    expect((admin.__calls.createUser[0] as { user_metadata: Record<string, unknown> }).user_metadata).toEqual(expect.objectContaining({ is_demo: true }))
    expect(admin.__calls.purchaseUpsert[0]).toEqual(expect.objectContaining({ is_demo: true }))
    expect(sendMock).not.toHaveBeenCalled() // demo dry-run never emails
  })
  it('no_payment_required (100%-off promo) still provisions', async () => {
    const admin = makeAdmin({ pending: PENDING, profileByEmail: null, createUser: { id: 'u-new' } })
    const res = await provisionFromPending(session({ payment_status: 'no_payment_required', amount_total: 0 }), admin)
    expect(res).toEqual({ ok: true, userId: 'u-new', created: true, genuineInsert: true })
    expect(admin.__calls.purchaseUpsert[0]).toEqual(expect.objectContaining({ amount_paid: 0 }))
  })
  it('duplicate delivery (empty insert) -> no second email', async () => {
    const admin = makeAdmin({ pending: PENDING, profileByEmail: { id: 'u-old' }, purchaseInserted: [] })
    const res = await provisionFromPending(session(), admin)
    expect(res.ok).toBe(true)
    expect(sendMock).not.toHaveBeenCalled()
    expect(admin.__calls.pendingDelete).toEqual(['pend-1'])
  })
  it('23505 (already owns course via other session) -> idempotent ok, refund-candidate log, NO email', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const admin = makeAdmin({ pending: PENDING, profileByEmail: { id: 'u-old' }, purchaseError: { code: '23505', message: 'dup' } })
    const res = await provisionFromPending(session(), admin)
    expect(res).toEqual({ ok: true, userId: 'u-old', created: false, genuineInsert: false })
    expect(sendMock).not.toHaveBeenCalled()
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('double-charge candidate'), 'cs_1', 'u-old', 'course-1')
    expect(admin.__calls.pendingDelete).toEqual(['pend-1'])
  })

  /**
   * Un cobro duplicado se detectaba, se nombraba y se devolvía como éxito. El
   * único rastro era una línea en los logs de Vercel, que es donde murió el
   * fallo del restablecimiento de contraseña durante meses. Aquí hay dinero
   * cobrado sin producto que entregar: tiene que llegar a alguien.
   */
  it('23505 avisa a Sentry: hay un cobro que reembolsar', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    alertaMock.mockClear()
    const admin = makeAdmin({ pending: PENDING, profileByEmail: { id: 'u-old' }, purchaseError: { code: '23505', message: 'dup' } })
    await provisionFromPending(session(), admin)

    expect(alertaMock).toHaveBeenCalledTimes(1)
    const [mensaje, ctx] = alertaMock.mock.calls[0] as [string, Record<string, unknown>]
    expect(mensaje).toMatch(/cobro duplicado|double/i)
    expect(ctx).toMatchObject({ sessionId: 'cs_1', userId: 'u-old', courseId: 'course-1' })
  })

  it('un alta normal no dispara ninguna alerta', async () => {
    alertaMock.mockClear()
    const admin = makeAdmin({ pending: PENDING, profileByEmail: { id: 'u-old' }, purchaseInserted: [{ id: 'p1' }] })
    await provisionFromPending(session(), admin)
    expect(alertaMock).not.toHaveBeenCalled()
  })
  it('non-23505 purchase error -> ok:false, pending NOT deleted (retryable)', async () => {
    const admin = makeAdmin({ pending: PENDING, profileByEmail: { id: 'u-old' }, purchaseError: { code: '55000', message: 'boom' } })
    const res = await provisionFromPending(session(), admin)
    expect(res.ok).toBe(false)
    expect(admin.__calls.pendingDelete).toEqual([])
  })
  it('not paid -> no provision', async () => {
    const admin = makeAdmin({ pending: PENDING })
    expect(await provisionFromPending(session({ payment_status: 'unpaid' }), admin)).toEqual({ ok: false, reason: 'not-paid' })
    expect(admin.__calls.createUser).toEqual([])
  })
  it('missing amount_total -> no provision', async () => {
    const admin = makeAdmin({ pending: PENDING })
    expect(await provisionFromPending(session({ amount_total: null }), admin)).toEqual({ ok: false, reason: 'bad-amount' })
  })
  it('coupon (amount_total 9900 < expected 12900) still provisions', async () => {
    const admin = makeAdmin({ pending: PENDING, profileByEmail: null, createUser: { id: 'u-new' } })
    expect((await provisionFromPending(session({ amount_total: 9900 }), admin)).ok).toBe(true)
  })
  it('pending not found + purchase EXISTS (retry after success) -> idempotent ok, no recovery', async () => {
    const admin = makeAdmin({ pending: null, existingPurchase: { id: 'p1' } })
    expect(await provisionFromPending(session(), admin)).toEqual({ ok: true, userId: '', created: false, genuineInsert: false })
    expect(admin.__calls.createUser).toEqual([])
    expect(guestMock).not.toHaveBeenCalled()
  })
  it('pending not found + NO purchase (orphaned paid) -> logs + recovers via guest provisioning', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const admin = makeAdmin({ pending: null, existingPurchase: null })
    const res = await provisionFromPending(session({ customer_details: { email: 'x@y.com' } as Stripe.Checkout.Session.CustomerDetails }), admin)
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('orphaned-paid-session'), 'cs_1')
    expect(guestMock).toHaveBeenCalled()
    expect(res).toEqual({ ok: true, userId: 'u-guest', created: false, genuineInsert: false })
  })
  it('pending not found + purchase EXISTS (retry after success) -> silent, no reconciliation log', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const admin = makeAdmin({ pending: null, existingPurchase: { id: 'p1' } })
    const res = await provisionFromPending(session(), admin)
    expect(res).toEqual({ ok: true, userId: '', created: false, genuineInsert: false })
    expect(errSpy).not.toHaveBeenCalledWith(expect.stringContaining('orphaned-paid-session'), expect.anything(), expect.anything())
  })
  it('createUser already-exists race -> re-SELECT profile and continue (no 500), treated as existing', async () => {
    // La entrega concurrente ganadora ya escribió el consentimiento → no backfill.
    const admin = makeAdmin({ pending: PENDING, profileSequence: [null, { id: 'u-raced', terms_accepted_at: '2026-07-14T10:00:00Z' }], createUser: { error: { message: 'already been registered', status: 422 } } })
    const res = await provisionFromPending(session(), admin)
    expect(res).toEqual({ ok: true, userId: 'u-raced', created: false, genuineInsert: true })
    expect(admin.__calls.profileColumns).toEqual([]) // raced + ya con consent -> no enumerated write
  })

  // La landing ya no pide contraseña: pending_registrations.password_hash
  // llega a null. Una compra que estuviera en vuelo al desplegar este cambio
  // todavía trae su hash y debe seguir funcionando exactamente como antes.
  describe('alta sin contraseña (password_hash: null)', () => {
    it('sin password_hash crea la cuenta igualmente y la deja confirmada', async () => {
      const admin = makeAdmin({ pending: { ...PENDING, password_hash: null }, profileByEmail: null,
                                createUser: { id: 'u-nuevo' }, purchaseInserted: [{ id: 'p1' }] })
      const res = await provisionFromPending(session(), admin)
      expect(res).toEqual({ ok: true, userId: 'u-nuevo', created: true, genuineInsert: true })
      expect(admin.__calls.createUser[0]).toMatchObject({ email_confirm: true })
      expect(admin.__calls.createUser[0]).not.toHaveProperty('password_hash')
    })

    it('manda el enlace para fijar contraseña en el correo de compra', async () => {
      const admin = makeAdmin({ pending: { ...PENDING, password_hash: null }, profileByEmail: null,
                                createUser: { id: 'u-nuevo' }, purchaseInserted: [{ id: 'p1' }] })
      await provisionFromPending(session(), admin)
      expect(admin.__calls.generateLink[0]).toEqual({ type: 'recovery', email: 'ana@example.com' })
      expect(sendMock).toHaveBeenCalledWith(expect.objectContaining({
        setPasswordUrl: expect.stringContaining('/auth/confirm?token_hash='),
        accountHasNoPassword: true,
      }))
    })

    it('una compra con contraseña (en vuelo al desplegar) sigue funcionando', async () => {
      const admin = makeAdmin({ pending: PENDING, profileByEmail: null,
                                createUser: { id: 'u-nuevo' }, purchaseInserted: [{ id: 'p1' }] })
      const res = await provisionFromPending(session(), admin)
      expect(res.ok).toBe(true)
      expect((admin.__calls.createUser[0] as { password_hash?: string }).password_hash).toBe(PENDING.password_hash)
      expect(admin.__calls.generateLink, 'ya trae contraseña, no hace falta enlace').toEqual([])
      expect(sendMock.mock.calls[0][0].setPasswordUrl).toBeUndefined()
      // Trae contraseña real del checkout antiguo: el correo NO debe tratarla
      // como una cuenta sin contraseña.
      expect(sendMock.mock.calls[0][0].accountHasNoPassword).toBeUndefined()
    })

    it('cuenta ya existente sin password_hash: no genera enlace, entra con la de siempre', async () => {
      const admin = makeAdmin({ pending: { ...PENDING, password_hash: null },
                                profileByEmail: { id: 'u-old', terms_accepted_at: '2025-01-01T00:00:00Z' } })
      const res = await provisionFromPending(session(), admin)
      expect(res).toEqual({ ok: true, userId: 'u-old', created: false, genuineInsert: true })
      expect(admin.__calls.generateLink).toEqual([])
      expect(sendMock).toHaveBeenCalledWith(expect.objectContaining({
        existingAccount: true, setPasswordUrl: undefined, accountHasNoPassword: undefined,
      }))
    })

    it('alta demo sin password_hash: no genera enlace ni email (dry-run)', async () => {
      const admin = makeAdmin({ pending: { ...PENDING, password_hash: null }, profileByEmail: null,
                                createUser: { id: 'u-demo' } })
      await provisionFromPending(session(), admin, { isDemo: true })
      expect(admin.__calls.generateLink).toEqual([])
      expect(sendMock).not.toHaveBeenCalled()
    })

    /**
     * Hallazgo 1 de la revisión (AUDITORIA-2026-09): sin `accountHasNoPassword`,
     * este correo caía en la misma rama que una compra en vuelo del flujo
     * antiguo (contraseña real elegida en el checkout) y le decía a un
     * comprador SIN contraseña que usara una que nunca eligió, con el botón
     * apuntando a /login. Aquí se comprueba que la señal llega al correo y que
     * el correo (probado también en purchase-confirmation.test.ts) nunca dice
     * esa frase para esta cuenta.
     */
    it('generateLink sin hashed_token: no bloquea la compra, avisa a Sentry, y el correo NO dice que use una contraseña elegida', async () => {
      alertaMock.mockClear()
      const admin = makeAdmin({ pending: { ...PENDING, password_hash: null }, profileByEmail: null,
                                createUser: { id: 'u-nuevo' }, purchaseInserted: [{ id: 'p1' }], generateLinkToken: null })
      const res = await provisionFromPending(session(), admin)
      expect(res.ok).toBe(true)
      expect(sendMock.mock.calls[0][0]).toEqual(expect.objectContaining({
        setPasswordUrl: undefined,
        accountHasNoPassword: true,
      }))
      expect(alertaMock).toHaveBeenCalledWith(expect.stringContaining('enlace'), expect.objectContaining({
        sesion: 'cs_1', usuario: 'u-nuevo', motivo: expect.stringContaining('hashed_token'),
      }))
    })

    // Hallazgo 2 de la revisión: un fallo REAL de generateLink (rate limit,
    // blip transitorio) no se distinguía en el aviso de una respuesta vacía
    // sin error — porque `error` nunca se leía. Ahora el motivo real (y su
    // código de estado) llegan a Sentry, no un "sin hashed_token" genérico.
    it('generateLink devuelve error real: el aviso lleva el motivo y el estado, no un genérico', async () => {
      alertaMock.mockClear()
      const admin = makeAdmin({ pending: { ...PENDING, password_hash: null }, profileByEmail: null,
                                createUser: { id: 'u-nuevo' }, purchaseInserted: [{ id: 'p1' }],
                                generateLinkError: { message: 'over_request_rate_limit', status: 429 } })
      const res = await provisionFromPending(session(), admin)
      expect(res.ok).toBe(true)
      expect(sendMock.mock.calls[0][0].setPasswordUrl).toBeUndefined()
      expect(alertaMock).toHaveBeenCalledWith(expect.stringContaining('enlace'), expect.objectContaining({
        sesion: 'cs_1', usuario: 'u-nuevo', motivo: 'over_request_rate_limit', estado: 429,
      }))
    })
  })
})
