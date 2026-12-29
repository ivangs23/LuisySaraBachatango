import type Stripe from 'stripe'
import { attributionFromMetadata } from '@/utils/analytics/meta-attribution'
import { sendPurchaseToMeta } from '@/utils/analytics/meta-capi'
import { isDemoMode } from '@/utils/demo/mode'

/**
 * Reporta la compra a la API de conversiones de Meta.
 *
 * La llama quien haya guardado la compra de verdad (`genuineInsert`): casi
 * siempre el webhook, y /gracias cuando el comprador vuelve antes de que llegue
 * el aviso de Stripe. Antes solo lo hacía el webhook, y esas ventas se perdían.
 *
 * Envuelve la llamada en un try/catch propio aunque `sendPurchaseToMeta` ya
 * prometa no lanzar: ninguna herramienta de medición puede poner en riesgo el
 * acceso de quien acaba de pagar.
 *
 * El `event_id` es el id de la sesión de Stripe, el mismo que manda el píxel
 * desde /gracias: así Meta se queda con una sola de las dos. Un pedido gratis
 * (cupón del 100 %) no se reporta, igual que hace el píxel.
 */
export async function reportPurchaseToMeta(session: Stripe.Checkout.Session): Promise<void> {
  if (!session.amount_total) return
  try {
    const attribution = attributionFromMetadata(session.metadata as Record<string, string> | null)
    const outcome = await sendPurchaseToMeta(
      {
        eventId: session.id,
        eventTime: Math.floor(Date.now() / 1000),
        eventSourceUrl: `${process.env.NEXT_PUBLIC_BASE_URL ?? ''}/gracias`,
        email: session.customer_details?.email ?? null,
        fullName: session.customer_details?.name ?? null,
        value: session.amount_total / 100,
        currency: (session.currency ?? 'eur').toUpperCase(),
        contentName: 'Curso Bachatango',
        attribution,
      },
      { isDemo: isDemoMode() },
    )
    if (!outcome.sent && outcome.reason !== 'no-consent' && outcome.reason !== 'demo') {
      // 'no-consent' y 'demo' son funcionamiento correcto, no incidencias.
      console.warn('[meta-capi] compra no reportada (%s) session=%s', outcome.reason, session.id)
    }
  } catch (e) {
    console.error('[meta-capi] excepción reportando la compra session=%s: %s',
      session.id, e instanceof Error ? e.message : String(e))
  }
}
