import type { SupabaseClient } from '@supabase/supabase-js'

/** Filas por petición. PostgREST no devuelve más de su `max-rows` (1000 en Supabase). */
const PAGINA = 1000

type Respuesta<T> = { data: T[] | null; error: { message: string } | null; count?: number | null }

/** Lanza si la consulta falló: un panel con ceros parece un dato y no lo es. */
export function orThrow<R extends { error: { message: string } | null }>(res: R, que: string): R {
  if (res.error) throw new Error(`Panel: no se pudo leer ${que}: ${res.error.message}`)
  return res
}

/**
 * Lee TODAS las filas de una consulta, por páginas.
 *
 * Sin esto, a partir de la fila 1.001 las cifras se quedaban cortas sin avisar.
 * `build` debe pedir `{ count: 'exact' }` (el total dice cuándo parar, sea cual
 * sea el `max-rows` del servidor) y ordenar por una clave única (si no, entre
 * página y página se repetirían o saltarían filas).
 */
export async function fetchAll<T>(
  que: string,
  build: (from: number, to: number) => PromiseLike<unknown>,
): Promise<T[]> {
  const rows: T[] = []
  for (;;) {
    const res = orThrow((await build(rows.length, rows.length + PAGINA - 1)) as Respuesta<T>, que)
    const page = res.data ?? []
    rows.push(...page)
    if (page.length === 0 || rows.length >= (res.count ?? 0)) return rows
  }
}

export type Persona = { full_name: string | null; email: string | null }

/**
 * Nombre y correo de varios usuarios, por id.
 *
 * Va en una segunda consulta porque `course_purchases`, `subscriptions` y
 * `submissions` apuntan a `auth.users`, no a `profiles`: pedir `profiles(...)`
 * dentro de esas consultas devuelve un error de PostgREST (PGRST200), que
 * dejaba «Últimos pagos» y las entregas siempre vacíos.
 */
export async function peopleById(sb: SupabaseClient, ids: string[]): Promise<Map<string, Persona>> {
  const unicos = [...new Set(ids)]
  const out = new Map<string, Persona>()
  // De 100 en 100: los ids viajan en la URL.
  for (let i = 0; i < unicos.length; i += 100) {
    const { data } = orThrow(
      await sb.from('profiles').select('id, full_name, email').in('id', unicos.slice(i, i + 100)),
      'los nombres de los alumnos',
    )
    for (const p of data ?? []) out.set(p.id as string, { full_name: p.full_name, email: p.email })
  }
  return out
}

/** El nombre o, si no lo puso nunca, el correo. */
export function displayName(p: Persona | undefined): string | null {
  return p?.full_name?.trim() || p?.email || null
}
