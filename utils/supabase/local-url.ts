/**
 * La base de datos es la local de Docker (`npm run e2e:stack`). Solo
 * direcciones de la propia máquina: ningún proyecto de Supabase en la nube
 * puede dar `true`.
 */
export function isLocalSupabaseUrl(url: string | undefined): boolean {
  return /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(url ?? '')
}
