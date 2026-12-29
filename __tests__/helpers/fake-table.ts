/**
 * Tablas en memoria con lo justo de la cadena de Supabase (select/update/delete,
 * eq/in, single/maybeSingle, count). Sirve para afirmar sobre cómo QUEDA la
 * fila, no sobre qué métodos se llamaron: en el cambio de vídeo lo que importa
 * es que el publicado no desaparezca, se llegue por donde se llegue.
 */
export type Row = Record<string, unknown>

export function fakeDb(tables: Record<string, Row[]>, hooks: { failUpdate?: () => string | null } = {}) {
  const from = (table: string) => {
    let op: 'select' | 'update' | 'delete' = 'select'
    let values: Row = {}
    const filters: Array<[string, unknown]> = []
    const oneOf: Array<[string, unknown[]]> = []

    const run = () => {
      const rows = (tables[table] ??= [])
      const hit = rows.filter((r) => filters.every(([k, v]) => r[k] === v) && oneOf.every(([k, vs]) => vs.includes(r[k])))
      if (op === 'update') {
        const message = hooks.failUpdate?.()
        if (message) return { data: null, error: { message }, count: null }
        hit.forEach((r) => Object.assign(r, values))
      }
      const data = hit.map((r) => ({ ...r }))
      if (op === 'delete') tables[table] = rows.filter((r) => !hit.includes(r))
      return { data, error: null, count: hit.length }
    }
    const one = () => {
      const { data, error } = run()
      return { data: data?.[0] ?? null, error }
    }
    const chain = {
      select: () => chain,
      update: (v: Row) => { op = 'update'; values = v; return chain },
      delete: () => { op = 'delete'; return chain },
      in: (k: string, vs: unknown[]) => { oneOf.push([k, vs]); return chain },
      eq: (k: string, v: unknown) => { filters.push([k, v]); return chain },
      single: async () => one(),
      maybeSingle: async () => one(),
      then: (ok: (v: unknown) => unknown, ko?: (e: unknown) => unknown) => Promise.resolve(run()).then(ok, ko),
    }
    return chain
  }
  return { from, tables }
}
