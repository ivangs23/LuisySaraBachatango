import type { Metadata } from 'next';
import { after } from 'next/server';
import { stripe } from '@/utils/stripe/server';
import { createClient as createSupabaseAdmin } from '@supabase/supabase-js';
import { createClient } from '@/utils/supabase/server';
import { isTestPurchaseMode } from '@/utils/demo/test-mode';
import { maskEmail } from '@/utils/sanitize';
import { provisionFromPending } from '@/utils/checkout/provision-registration';
import { sesionLiquidada } from '@/utils/checkout/session-status';
import { reportPurchaseToMeta } from '@/utils/analytics/report-purchase';
import PurchaseTracking from './PurchaseTracking';
import styles from './gracias.module.css';
import { alertaCritica } from '@/utils/alerta'


const BASE_URL = process.env.NEXT_PUBLIC_BASE_URL ?? 'https://luisysarabachatango.com';

export const metadata: Metadata = {
  title: 'Gracias por tu compra',
  robots: { index: false, follow: false },
  alternates: { canonical: `${BASE_URL}/gracias` },
};

export const dynamic = 'force-dynamic';

export default async function GraciasPage(props: { searchParams: Promise<{ session_id?: string; demo?: string; email?: string }> }) {
  const { session_id, demo, email: demoEmail } = await props.searchParams;

  // ── Rama pruebas: pago simulado, sin Stripe. Muestra el link para fijar
  // contraseña (así se prueba el flujo sin depender del email SMTP). Activada por
  // modo pruebas: env demo, o cookie de test de un admin en este navegador.
  if ((await isTestPurchaseMode()) && demo === '1' && demoEmail) {
    // Solo generamos/mostramos el link de recovery si coincide con el email de la
    // sesión autenticada actual. Sin este guard, cualquiera podría pasar ?email=
    // de OTRO usuario por la URL y recibir un link de recovery válido para su
    // cuenta (account takeover) en una BD compartida.
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    const sameUser = !!user?.email && user.email.toLowerCase() === demoEmail.toLowerCase();

    let setPasswordLink: string | null = null;
    if (sameUser) {
      try {
        const admin = createSupabaseAdmin(
          process.env.NEXT_PUBLIC_SUPABASE_URL!,
          process.env.SUPABASE_SERVICE_ROLE_KEY!,
        );
        const { data } = await admin.auth.admin.generateLink({
          type: 'recovery',
          email: demoEmail,
          options: { redirectTo: `${process.env.NEXT_PUBLIC_BASE_URL ?? ''}/auth/callback?next=/reset-password` },
        });
        setPasswordLink = data?.properties?.action_link ?? null;
      } catch {
        // generateLink falló → la compra ya está registrada; mostramos aviso sin link.
      }
    }
    return (
      <div className={styles.wrap}>
        <div className={styles.card}>
          <h1 className={styles.title}>MODO DEMO · pago simulado ✅</h1>
          <p className={styles.body}>Acceso creado para <strong>{demoEmail}</strong>.</p>
          {setPasswordLink
            ? <p className={styles.hint}>Fija tu contraseña aquí: <a className={styles.link} href={setPasswordLink}>fijar contraseña</a></p>
            : <p className={styles.hint}>Cuenta creada; revisa tu email para fijar la contraseña.</p>}
          <a href="/curso-bachatango" className={styles.link}>Volver</a>
        </div>
      </div>
    );
  }

  let email: string | null = null;
  let paid = false;
  // Importe real cobrado, para reportar la conversión con su valor. Sale de
  // Stripe, no de la URL: así nadie puede inflar los ingresos manipulando un
  // parámetro.
  let importe = 0;
  let moneda = 'EUR';
  if (session_id) {
    try {
      const session = await stripe.checkout.sessions.retrieve(session_id);
      paid = sesionLiquidada(session);

      // Red de seguridad contra el limbo: si el pago entró pero el webhook aún
      // no concedió el acceso, se aprovisiona aquí mismo.
      //
      // El webhook sigue siendo el camino principal, pero puede fallar de
      // formas que Stripe NO reintenta: devuelve 200 ante `no-course` o una
      // sesión sin metadatos de la app, y ahí el comprador quedaría pagando sin
      // acceso para siempre. Aunque reintente, tarda minutos u horas.
      //
      // Esta página es lo primero que ve quien acaba de pagar, así que su
      // propia visita repara el fallo al instante. `provisionFromPending` es
      // idempotente (única por stripe_session_id), de modo que ejecutarla a la
      // vez que el webhook no duplica nada.
      //
      // No amplía privilegios: el acceso se concede al email de la sesión de
      // Stripe, que es exactamente a quien le corresponde. Un session_id
      // robado solo provocaría el alta que ya tocaba hacer.
      if (paid) {
        try {
          const admin = createSupabaseAdmin(
            process.env.NEXT_PUBLIC_SUPABASE_URL!,
            process.env.SUPABASE_SERVICE_ROLE_KEY!,
          );
          const { data: yaConcedida } = await admin
            .from('course_purchases').select('id').eq('stripe_session_id', session.id).maybeSingle();
          if (!yaConcedida) {
            console.warn('[gracias] pago sin acceso concedido, aprovisionando desde la página: %s', session.id);
            const r = await provisionFromPending(session, admin);
            // Esta visita se adelantó al webhook, que ya no reportará la
            // venta. Se manda después de responder para no retrasar la página.
            if (r.ok && r.genuineInsert) after(() => reportPurchaseToMeta(session));
            if (!r.ok) {
              alertaCritica('Pago sin acceso: la reparación desde /gracias también falló', {
                sesion: session.id, motivo: r.reason,
              });
            }
          }
        } catch (e) {
          // Nunca romper la página de gracias: quien ha pagado debe ver su
          // confirmación aunque la reparación falle.
          alertaCritica('Pago sin acceso: excepción reparando desde /gracias', {
            sesion: session.id, motivo: (e as Error).message,
          });
        }
      }

      // Enmascarado (i***@g***.com): el session_id viaja por URL y puede
      // acabar en manos de terceros (capturas, logs, referrers) — esta página
      // no debe funcionar como oráculo del email completo del comprador.
      email = maskEmail(session.customer_details?.email ?? null);
      importe = (session.amount_total ?? 0) / 100;
      moneda = (session.currency ?? 'eur').toUpperCase();
    } catch {
      // sesión inválida/expirada → mensaje neutro
    }
  }

  return (
    <div className={styles.wrap}>
      <div className={styles.card}>
        {paid ? (
          <>
            <PurchaseTracking transactionId={session_id ?? ''} value={importe} currency={moneda} />
            <h1 className={styles.title}>{importe > 0 ? '¡Pago recibido! 🎉' : '¡Ya tienes el curso! 🎉'}</h1>
            {/* Un solo mensaje: qué hacer ahora y por dónde empezar. */}
            <p className={styles.body}>
              Te hemos enviado un email{email && <> a <strong>{email}</strong></>} para crear tu
              contraseña. Cuando entres, empieza por la lección 1.
            </p>
            {/* Plan B. Quien ya tenía cuenta recibe un correo distinto («entra
                con tu contraseña habitual», utils/email/purchase-confirmation.ts),
                así que se le dice aquí para no contradecirlo. */}
            <p className={styles.hint}>
              Si ya tenías cuenta, entra con la de siempre. ¿No te llega? Revisa la carpeta de spam
              o usa <a href="/forgot-password" className={styles.link}>¿Olvidaste tu contraseña?</a>
            </p>
          </>
        ) : (
          <>
            <h1 className={styles.title}>Gracias</h1>
            <p className={styles.body}>Si has completado un pago, en breve recibirás un email con tu acceso.</p>
            <p className={styles.hint}>¿Algún problema? Escríbenos desde la página de contacto.</p>
          </>
        )}
        <a href="/curso-bachatango" className={styles.link}>Volver</a>
      </div>
    </div>
  );
}
