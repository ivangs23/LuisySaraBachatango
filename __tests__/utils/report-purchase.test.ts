import { describe, it, expect, vi, beforeEach } from 'vitest'
import type Stripe from 'stripe'

const send = vi.hoisted(() => vi.fn())
vi.mock('@/utils/analytics/meta-capi', () => ({ sendPurchaseToMeta: (...a: unknown[]) => send(...a) }))
import { reportPurchaseToMeta } from '@/utils/analytics/report-purchase'

const sesion = (amount_total: number | null) =>
  ({ id: 'cs_1', amount_total, currency: 'eur', metadata: { fb_consent: '1' } }) as unknown as Stripe.Checkout.Session

beforeEach(() => { send.mockReset().mockResolvedValue({ sent: true }) })

describe('reportPurchaseToMeta', () => {
  it('manda el importe en euros y el id de la sesión', async () => {
    await reportPurchaseToMeta(sesion(8900))
    expect(send.mock.calls[0][0]).toMatchObject({ eventId: 'cs_1', value: 89, currency: 'EUR' })
  })
  it('un pedido gratis no es una venta: no se manda, como en el píxel', async () => {
    await reportPurchaseToMeta(sesion(0))
    expect(send).not.toHaveBeenCalled()
  })
  it('nunca lanza', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    send.mockRejectedValue(new Error('boom'))
    await expect(reportPurchaseToMeta(sesion(8900))).resolves.toBeUndefined()
  })
})
