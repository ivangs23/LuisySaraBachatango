// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'

const m = vi.hoisted(() => ({
  create: vi.fn(), cancel: vi.fn(), refresh: vi.fn(), abort: vi.fn(),
  on: {} as Record<string, (e: { detail: unknown }) => void>,
}))
vi.mock('@/app/courses/mux-actions', () => ({ createMuxUpload: m.create, cancelMuxUpload: m.cancel }))
const router = { refresh: m.refresh }
vi.mock('next/navigation', () => ({ useRouter: () => router }))
vi.mock('@mux/upchunk', () => ({
  createUpload: () => ({ on: (n: string, f: (e: { detail: unknown }) => void) => { m.on[n] = f }, abort: m.abort }),
}))

import VideoUploadWidget from '@/components/VideoUploadWidget'

const responder = (...r: object[]) => {
  const f = vi.fn()
  r.forEach((x) => f.mockResolvedValueOnce({ json: async () => x }))
  vi.stubGlobal('fetch', f)
  return f
}
const PB = 'pbviejo1234'
const listo = <VideoUploadWidget lessonId="l1" currentStatus="ready" currentPlaybackId={PB} />
const elegir = (nombre: string) =>
  fireEvent.change(screen.getByLabelText(nombre), { target: { files: [new File(['x'], 'v.mp4', { type: 'video/mp4' })] } })

beforeEach(() => {
  vi.clearAllMocks()
  m.create.mockResolvedValue({ uploadUrl: 'https://mux.test', uploadId: 'u' })
  m.cancel.mockResolvedValue({ success: true })
  vi.stubGlobal('confirm', () => true)
})
afterEach(() => vi.unstubAllGlobals())

describe('VideoUploadWidget', () => {
  it('«Cambiar vídeo» no borra nada: solo deja elegir', () => {
    render(listo)
    fireEvent.click(screen.getByRole('button', { name: 'Cambiar vídeo' }))
    expect(screen.getByLabelText('Vídeo nuevo')).toBeInTheDocument()
    expect(m.create).not.toHaveBeenCalled()
    expect(m.cancel).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Dejar el actual' }))
    expect(screen.getByRole('button', { name: 'Cambiar vídeo' })).toBeInTheDocument()
  })

  it('cambio completo: avisa cuando el nuevo está publicado', async () => {
    responder({ status: 'ready', playbackId: 'pbnuevo999' })
    render(listo)
    fireEvent.click(screen.getByRole('button', { name: 'Cambiar vídeo' }))
    elegir('Vídeo nuevo')
    await screen.findByText(/Subiendo: 0%/)
    expect(screen.getByText(/actual sigue publicado/)).toBeInTheDocument()
    act(() => m.on.success({ detail: null }))
    expect(await screen.findByText('El vídeo nuevo ya está publicado.')).toBeInTheDocument()
    expect(screen.getByText('pbnuevo9…')).toBeInTheDocument()
  })

  it('si se corta la subida, dice que el anterior sigue y la quita de la lección', async () => {
    render(listo)
    fireEvent.click(screen.getByRole('button', { name: 'Cambiar vídeo' }))
    elegir('Vídeo nuevo')
    await screen.findByText(/Subiendo/)
    act(() => m.on.error({ detail: { message: 'Sin red.' } }))
    expect(screen.getByRole('alert')).toHaveTextContent('Sin red. El vídeo anterior sigue publicado.')
    expect(m.cancel).toHaveBeenCalledWith('l1')
  })

  it('si Mux rechaza el nuevo, explica por qué y el anterior sigue', async () => {
    responder({ status: 'ready', replacement: 'errored', reason: 'invalid_input', muxMessages: ['codec'] })
    render(<VideoUploadWidget lessonId="l1" currentStatus="ready" currentPlaybackId={PB} hasPendingUpload />)
    const aviso = await screen.findByRole('alert')
    expect(aviso).toHaveTextContent('no es un vídeo válido')
    expect(aviso).toHaveTextContent('(Mux: codec) El vídeo anterior sigue publicado.')
  })

  it('al volver a una subida que se cerró a medias, deja cancelarla', async () => {
    responder({ status: 'ready', replacement: 'waiting' })
    render(<VideoUploadWidget lessonId="l1" currentStatus="ready" currentPlaybackId={PB} hasPendingUpload />)
    expect(await screen.findByText(/una subida que no terminó/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Cancelar el cambio' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Cambiar vídeo' })).toBeInTheDocument())
    expect(m.cancel).toHaveBeenCalledWith('l1')
  })

  it('la recarga de la página a mitad de subida no la da por abandonada', async () => {
    const f = responder({ status: 'ready', replacement: 'waiting' })
    const { rerender } = render(listo)
    fireEvent.click(screen.getByRole('button', { name: 'Cambiar vídeo' }))
    elegir('Vídeo nuevo')
    rerender(<VideoUploadWidget lessonId="l1" currentStatus="ready" currentPlaybackId={PB} hasPendingUpload />)
    expect(await screen.findByText(/Subiendo/)).toBeInTheDocument()
    expect(f).not.toHaveBeenCalled()
  })

  it('si al acabar sigue el mismo vídeo, no dice que se ha publicado el nuevo', async () => {
    responder({ status: 'ready', playbackId: PB })
    render(listo)
    fireEvent.click(screen.getByRole('button', { name: 'Cambiar vídeo' }))
    elegir('Vídeo nuevo')
    await screen.findByText(/Subiendo/)
    act(() => m.on.success({ detail: null }))
    expect(await screen.findByRole('alert')).toHaveTextContent('no se ha podido publicar')
    expect(screen.queryByText(/ya está publicado/)).toBeNull()
  })

  it('un refresco de la página no pierde la respuesta en vuelo', async () => {
    let contestar: (d: object) => void = () => {}
    const f = vi.fn(() => new Promise((ok) => { contestar = (d) => ok({ json: async () => d }) }))
    vi.stubGlobal('fetch', f)
    const { rerender } = render(listo)
    fireEvent.click(screen.getByRole('button', { name: 'Cambiar vídeo' }))
    elegir('Vídeo nuevo')
    await screen.findByText(/Subiendo/)
    act(() => m.on.success({ detail: null }))
    rerender(<VideoUploadWidget lessonId="l1" currentStatus="ready" currentPlaybackId={PB} hasPendingUpload />)
    await act(async () => contestar({ status: 'ready', replacement: 'errored', reason: 'invalid_input' }))
    expect(screen.getByRole('alert')).toHaveTextContent('no es un vídeo válido')
    expect(f).toHaveBeenCalledTimes(1)
  })

  it('una lección sin vídeo ofrece subirlo directamente', () => {
    render(<VideoUploadWidget lessonId="l1" currentStatus="pending_upload" currentPlaybackId={null} />)
    expect(screen.getByLabelText('Vídeo de la lección')).toBeInTheDocument()
  })
})
