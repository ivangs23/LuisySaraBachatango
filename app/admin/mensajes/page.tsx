import Link from 'next/link'
import { listContactMessages } from '@/utils/admin/queries'
import { CONTACT_TYPE_LABELS } from '@/utils/email/contact-notification'
import tabla from '@/app/admin/alumnos/alumnos.module.css'
import styles from './mensajes.module.css'

export const dynamic = 'force-dynamic'

const fecha = (iso: string) =>
  new Date(iso).toLocaleString('es-ES', {
    timeZone: 'Europe/Madrid', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
  })

/** Abre el correo con la dirección y el asunto puestos. */
const responder = (email: string) =>
  `mailto:${encodeURIComponent(email)}?subject=${encodeURIComponent('Tu mensaje a Luis y Sara Bachatango')}`

export default async function MensajesPage({
  searchParams,
}: {
  searchParams: Promise<{ page?: string }>
}) {
  const sp = await searchParams
  const page = Math.min(10_000, Math.max(1, Number.parseInt(sp.page ?? '1', 10) || 1))
  const { rows, total, pageSize } = await listContactMessages(page)
  const paginas = Math.max(1, Math.ceil(total / pageSize))

  return (
    <div className={tabla.container}>
      <header className={tabla.header}>
        <h1 className={tabla.title}>Mensajes <span className={tabla.count}>({total})</span></h1>
      </header>
      <p className={styles.intro}>
        Lo que la gente escribe en el formulario de contacto. Cada mensaje llega también a vuestro correo.
      </p>

      {rows.length === 0 ? (
        <p className={styles.empty}>
          {page > 1 ? <>No hay más mensajes. <Link href="/admin/mensajes">Volver al principio</Link></> : 'Todavía no hay mensajes.'}
        </p>
      ) : (
        <ul className={styles.list}>
          {rows.map((m) => (
            <li key={m.id} className={styles.card}>
              <header className={styles.head}>
                <div className={styles.person}>
                  <h2 className={styles.name}>{m.name}</h2>
                  <span className={styles.email}>{m.email}</span>
                </div>
                <div className={styles.meta}>
                  {m.inquiry_type && m.inquiry_type !== 'general' && (
                    <span className={styles.badge}>{CONTACT_TYPE_LABELS[m.inquiry_type] ?? m.inquiry_type}</span>
                  )}
                  <time dateTime={m.created_at}>{fecha(m.created_at)}</time>
                </div>
              </header>
              <p className={styles.message}>{m.message}</p>
              <a className={styles.reply} href={responder(m.email)}>Responder por correo</a>
            </li>
          ))}
        </ul>
      )}

      {paginas > 1 && rows.length > 0 && (
        <nav className={styles.pages} aria-label="Páginas de mensajes">
          {page > 1 ? <Link href={`?page=${page - 1}`}>← Más recientes</Link> : <span />}
          <span>Página {page} de {paginas}</span>
          {page < paginas ? <Link href={`?page=${page + 1}`}>Más antiguos →</Link> : <span />}
        </nav>
      )}
    </div>
  )
}
