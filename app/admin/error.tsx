'use client'

/** Dentro del panel: el menú sigue ahí y se dice que faltan datos, en vez de enseñar ceros. */
export default function AdminError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <div role="alert" style={{ padding: '3rem 1rem', textAlign: 'center' }}>
      <h1 style={{ fontSize: '1.3rem', marginBottom: '0.5rem' }}>No se pudieron cargar estos datos</h1>
      <p style={{ opacity: 0.75, marginBottom: '1rem' }}>
        No se ha perdido nada. Prueba otra vez; si sigue igual, espera unos minutos.
      </p>
      <button type="button" onClick={reset} style={{ padding: '0.5rem 1rem', cursor: 'pointer' }}>Reintentar</button>
    </div>
  )
}
