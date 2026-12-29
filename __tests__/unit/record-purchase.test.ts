import { describe, it, expect, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { recordPurchase, type PurchaseRow } from '@/utils/checkout/record-purchase'

const FILA: PurchaseRow = {
  user_id: 'u1', course_id: 'c1', stripe_session_id: 'cs_nueva',
  stripe_payment_intent: 'pi_nuevo', amount_paid: 11900, source: 'landing',
}
const REEMBOLSO = '2026-12-01T10:00:00Z'
const seg = (iso: string) => Date.parse(iso) / 1000

function admin(o: { insertError?: { code: string; message: string }; inserted?: unknown[]; previa?: unknown; previaError?: unknown; reactivada?: unknown[] }) {
  const update = vi.fn((_v: Record<string, unknown>) => ({ eq: () => ({ not: () => ({ select: async () => ({ data: o.reactivada ?? [{ id: 'p0' }], error: null }) }) }) }))
  const sb = { from: () => ({
    upsert: () => ({ select: async () => ({ data: o.insertError ? null : o.inserted ?? [{ id: 'p1' }], error: o.insertError ?? null }) }),
    select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: async () => ({ data: o.previa ?? null, error: o.previaError ?? null }) }) }) }),
    update,
  }) } as unknown as SupabaseClient
  return { sb, update }
}
const DUP = { code: '23505', message: 'dup' }

describe('recordPurchase', () => {
  it('nueva y repetida', async () => {
    expect(await recordPurchase(admin({}).sb, FILA, 1)).toEqual({ status: 'nueva' })
    expect(await recordPurchase(admin({ inserted: [] }).sb, FILA, 1)).toEqual({ status: 'repetida' })
  })

  it('webhook y /gracias guardan la misma sesión a la vez: no es un cobro doble', async () => {
    const a = admin({ insertError: DUP, previa: { id: 'p0', stripe_session_id: 'cs_nueva', refunded_at: null } })
    expect(await recordPurchase(a.sb, FILA, 1)).toEqual({ status: 'repetida' })
  })

  it('otro pago con el curso activo: duplicada, sin tocar la compra buena', async () => {
    const a = admin({ insertError: DUP, previa: { id: 'p0', stripe_session_id: 'cs_vieja', refunded_at: null } })
    expect(await recordPurchase(a.sb, FILA, seg('2026-12-20T00:00:00Z'))).toEqual({ status: 'duplicada' })
    expect(a.update).not.toHaveBeenCalled()
  })

  it('vuelve a comprar tras un reembolso: recupera el acceso con el pago nuevo', async () => {
    const a = admin({ insertError: DUP, previa: { id: 'p0', stripe_session_id: 'cs_vieja', refunded_at: REEMBOLSO } })
    expect(await recordPurchase(a.sb, FILA, seg('2026-12-20T00:00:00Z'))).toEqual({ status: 'nueva' })
    expect(a.update).toHaveBeenCalledWith(expect.objectContaining({
      refunded_at: null, stripe_session_id: 'cs_nueva', stripe_payment_intent: 'pi_nuevo', amount_paid: 11900,
    }))
  })

  it.each([
    ['sesión anterior al reembolso', seg('2026-11-01T00:00:00Z'), FILA],
    ['sesión sin fecha', undefined, FILA],
    ['compra de prueba', seg('2026-12-20T00:00:00Z'), { ...FILA, is_demo: true }],
  ])('no regala el acceso: %s', async (_n, creada, fila) => {
    const a = admin({ insertError: DUP, previa: { id: 'p0', stripe_session_id: 'cs_vieja', refunded_at: REEMBOLSO } })
    expect(await recordPurchase(a.sb, fila, creada)).toEqual({ status: 'duplicada' })
    expect(a.update).not.toHaveBeenCalled()
  })

  it('si no puede leer la compra previa, error para que Stripe reintente', async () => {
    const a = admin({ insertError: DUP, previaError: { code: 'X', message: 'caída' } })
    expect(await recordPurchase(a.sb, FILA, 1)).toEqual({ status: 'error', code: 'X', message: 'caída' })
  })
})
