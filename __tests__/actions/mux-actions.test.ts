import { describe, it, expect, vi, beforeEach } from 'vitest'

// ─── Module mocks ─────────────────────────────────────────────────────────────
// All vi.mock() calls must be at the top level before any imports.

vi.mock('server-only', () => ({}))

// Subida, cambio y borrado del vídeo: lesson-video.test.ts
// Mux API mocks
const {
  muxAssetsCreateTrack,
  muxAssetsDeleteTrack,
} = vi.hoisted(() => ({
  muxAssetsCreateTrack: vi.fn(),
  muxAssetsDeleteTrack: vi.fn(),
}))

vi.mock('@/utils/mux/server', () => ({
  mux: {
    video: {
      assets: {
        createTrack: muxAssetsCreateTrack,
        deleteTrack: muxAssetsDeleteTrack,
      },
    },
  },
  signPlaybackToken: vi.fn(),
  signThumbnailToken: vi.fn(),
  signPlaybackTokenForUser: vi.fn(),
  signThumbnailTokenForUser: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }))

// The admin check itself is delegated to the shared, canonical guard —
// mock it directly (same pattern as courses.test.ts / events.test.ts) rather
// than reimplementing its internals here.
const { mockRequireAdmin, AdminGuardError } = vi.hoisted(() => {
  class AdminGuardError extends Error {
    reason: 'unauthenticated' | 'forbidden' | 'lookup_failed'
    constructor(reason: 'unauthenticated' | 'forbidden' | 'lookup_failed') {
      super(`AdminGuard: ${reason}`)
      this.name = 'AdminGuardError'
      this.reason = reason
    }
  }
  return { mockRequireAdmin: vi.fn(), AdminGuardError }
})

vi.mock('@/utils/auth/require-admin', () => ({
  requireAdmin: mockRequireAdmin,
  getCurrentRole: vi.fn(),
  AdminGuardError,
}))

// Supabase client mock — controls lesson/storage queries used by the actions
// once past the (separately mocked) admin check.
const {
  mockLessonSelect,
  mockStorageUpload,
  mockStorageGetPublicUrl,
} = vi.hoisted(() => ({
  mockLessonSelect: vi.fn(),
  mockStorageUpload: vi.fn(),
  mockStorageGetPublicUrl: vi.fn(),
}))

vi.mock('@/utils/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    auth: {
      getUser: vi.fn(),
    },
    from: (table: string) => {
      if (table === 'lessons') {
        return {
          select: () => ({
            eq: () => ({
              single: mockLessonSelect,
            }),
          }),
        }
      }
      return {}
    },
    storage: {
      from: () => ({
        upload: mockStorageUpload,
        getPublicUrl: mockStorageGetPublicUrl,
      }),
    },
  })),
}))

// ─── Test helpers ─────────────────────────────────────────────────────────────

/** Set up mocks so requireAdmin() resolves (admin user). */
function setupAdmin() {
  mockRequireAdmin.mockResolvedValue({ id: 'admin-1' })
}

/** Set up mocks so requireAdmin() rejects with Unauthorized (no user). */
function setupUnauthorized() {
  mockRequireAdmin.mockRejectedValue(new AdminGuardError('unauthenticated'))
}

/** Set up mocks so requireAdmin() rejects with Forbidden (non-admin user). */
function setupForbidden() {
  mockRequireAdmin.mockRejectedValue(new AdminGuardError('forbidden'))
}

// ─── addMuxAudioTrack ─────────────────────────────────────────────────────────

describe('addMuxAudioTrack', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns error for invalid language code', async () => {
    // validateLanguageCode runs before requireAdmin
    const { addMuxAudioTrack } = await import('@/app/courses/mux-actions')
    const result = await addMuxAudioTrack('lesson-1', 'x', 'Spanish', 'https://example.com/audio.mp3')
    expect(result).toEqual({ error: 'Idioma inválido.' })
    expect(mockRequireAdmin).not.toHaveBeenCalled()
  })

  it('returns { error: "Unauthorized" } when not logged in', async () => {
    setupUnauthorized()
    const { addMuxAudioTrack } = await import('@/app/courses/mux-actions')
    const result = await addMuxAudioTrack('lesson-1', 'es', 'Spanish', 'https://example.com/audio.mp3')
    expect(result).toEqual({ error: 'Unauthorized' })
    expect(muxAssetsCreateTrack).not.toHaveBeenCalled()
  })

  it('returns { error: "Forbidden" } for non-admin user', async () => {
    setupForbidden()
    const { addMuxAudioTrack } = await import('@/app/courses/mux-actions')
    const result = await addMuxAudioTrack('lesson-1', 'es', 'Spanish', 'https://example.com/audio.mp3')
    expect(result).toEqual({ error: 'Forbidden' })
  })

  it('returns error when lesson has no mux_asset_id', async () => {
    setupAdmin()
    mockLessonSelect.mockResolvedValue({
      data: { mux_asset_id: null, course_id: 'course-1' },
      error: null,
    })

    const { addMuxAudioTrack } = await import('@/app/courses/mux-actions')
    const result = await addMuxAudioTrack('lesson-1', 'es', 'Spanish', 'https://example.com/audio.mp3')
    expect(result).toEqual({ error: 'La lección no tiene un asset de Mux listo.' })
    expect(muxAssetsCreateTrack).not.toHaveBeenCalled()
  })

  it('creates an audio track and returns trackId + status', async () => {
    setupAdmin()
    mockLessonSelect.mockResolvedValue({
      data: { mux_asset_id: 'asset_1', course_id: 'course-1' },
      error: null,
    })
    muxAssetsCreateTrack.mockResolvedValue({ id: 'track_1', status: 'preparing' })

    const { addMuxAudioTrack } = await import('@/app/courses/mux-actions')
    const result = await addMuxAudioTrack('lesson-1', 'es', 'Spanish', 'https://example.com/audio.mp3')

    expect(muxAssetsCreateTrack).toHaveBeenCalledWith(
      'asset_1',
      expect.objectContaining({ type: 'audio', language_code: 'es', name: 'Spanish' }),
    )
    expect(result).toEqual({ trackId: 'track_1', status: 'preparing' })
  })

  it('returns error message if mux createTrack throws', async () => {
    setupAdmin()
    mockLessonSelect.mockResolvedValue({
      data: { mux_asset_id: 'asset_1', course_id: 'course-1' },
      error: null,
    })
    muxAssetsCreateTrack.mockRejectedValue(new Error('Mux API error'))

    const { addMuxAudioTrack } = await import('@/app/courses/mux-actions')
    const result = await addMuxAudioTrack('lesson-1', 'es', 'Spanish', 'https://example.com/audio.mp3')

    expect(result).toEqual({ error: 'No se pudo crear la pista de audio.' })
  })
})

// ─── addMuxTextTrack ──────────────────────────────────────────────────────────

describe('addMuxTextTrack', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // Suppress fetch (used for VTT normalization) — default to failing fetch
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network error')))
  })

  it('returns error for invalid language code (runs before requireAdmin)', async () => {
    const { addMuxTextTrack } = await import('@/app/courses/mux-actions')
    const result = await addMuxTextTrack('lesson-1', 'x', 'Spanish', 'https://example.com/sub.vtt')
    expect(result).toEqual({ error: 'Idioma inválido.' })
    expect(mockRequireAdmin).not.toHaveBeenCalled()
  })

  it('returns { error: "Unauthorized" } when not logged in', async () => {
    setupUnauthorized()
    const { addMuxTextTrack } = await import('@/app/courses/mux-actions')
    const result = await addMuxTextTrack('lesson-1', 'es', 'Spanish', 'https://example.com/sub.vtt')
    expect(result).toEqual({ error: 'Unauthorized' })
    expect(muxAssetsCreateTrack).not.toHaveBeenCalled()
  })

  it('returns { error: "Forbidden" } for non-admin user', async () => {
    setupForbidden()
    const { addMuxTextTrack } = await import('@/app/courses/mux-actions')
    const result = await addMuxTextTrack('lesson-1', 'es', 'Spanish', 'https://example.com/sub.vtt')
    expect(result).toEqual({ error: 'Forbidden' })
  })

  it('returns error when lesson has no mux_asset_id', async () => {
    setupAdmin()
    mockLessonSelect.mockResolvedValue({
      data: { mux_asset_id: null, course_id: 'course-1' },
      error: null,
    })

    const { addMuxTextTrack } = await import('@/app/courses/mux-actions')
    const result = await addMuxTextTrack('lesson-1', 'es', 'Spanish', 'https://example.com/sub.vtt')
    expect(result).toEqual({ error: 'La lección no tiene un asset de Mux listo.' })
    expect(muxAssetsCreateTrack).not.toHaveBeenCalled()
  })

  // ── SSRF guard ──────────────────────────────────────────────────────────────
  // fileUrl is fetched server-side (for VTT normalization); only the
  // NEXT_PUBLIC_SUPABASE_URL origin is allowed. vitest.setup.ts sets that env
  // var to 'https://test.supabase.co'.

  it('rejects a fileUrl from a disallowed origin (SSRF guard) without fetching it', async () => {
    setupAdmin()
    mockLessonSelect.mockResolvedValue({
      data: { mux_asset_id: 'asset_1', course_id: 'course-1' },
      error: null,
    })

    const { addMuxTextTrack } = await import('@/app/courses/mux-actions')
    const result = await addMuxTextTrack('lesson-1', 'es', 'Spanish', 'https://evil.example.com/sub.vtt')

    expect(result).toEqual({ error: 'URL de archivo no permitida.' })
    expect(fetch).not.toHaveBeenCalled()
    expect(muxAssetsCreateTrack).not.toHaveBeenCalled()
  })

  it('rejects a malformed fileUrl', async () => {
    setupAdmin()
    mockLessonSelect.mockResolvedValue({
      data: { mux_asset_id: 'asset_1', course_id: 'course-1' },
      error: null,
    })

    const { addMuxTextTrack } = await import('@/app/courses/mux-actions')
    const result = await addMuxTextTrack('lesson-1', 'es', 'Spanish', 'not-a-url')

    expect(result).toEqual({ error: 'URL de archivo inválida.' })
    expect(fetch).not.toHaveBeenCalled()
    expect(muxAssetsCreateTrack).not.toHaveBeenCalled()
  })

  it('creates a text track (skipping normalization on fetch failure) and returns trackId + status', async () => {
    setupAdmin()
    mockLessonSelect.mockResolvedValue({
      data: { mux_asset_id: 'asset_1', course_id: 'course-1' },
      error: null,
    })
    muxAssetsCreateTrack.mockResolvedValue({ id: 'track_2', status: 'preparing' })

    const { addMuxTextTrack } = await import('@/app/courses/mux-actions')
    const result = await addMuxTextTrack(
      'lesson-1', 'es', 'Spanish',
      'https://test.supabase.co/storage/v1/object/public/mux-track-sources/lesson-1/sub.vtt',
    )

    expect(muxAssetsCreateTrack).toHaveBeenCalledWith(
      'asset_1',
      expect.objectContaining({ type: 'text', language_code: 'es', name: 'Spanish' }),
    )
    expect(result).toEqual({ trackId: 'track_2', status: 'preparing' })
  })

  it('returns error message if mux createTrack throws', async () => {
    setupAdmin()
    mockLessonSelect.mockResolvedValue({
      data: { mux_asset_id: 'asset_1', course_id: 'course-1' },
      error: null,
    })
    muxAssetsCreateTrack.mockRejectedValue(new Error('Mux API error'))

    const { addMuxTextTrack } = await import('@/app/courses/mux-actions')
    const result = await addMuxTextTrack(
      'lesson-1', 'es', 'Spanish',
      'https://test.supabase.co/storage/v1/object/public/mux-track-sources/lesson-1/sub.vtt',
    )

    expect(result).toEqual({ error: 'No se pudo crear la pista de subtítulos.' })
  })
})

// ─── deleteMuxTrack ───────────────────────────────────────────────────────────

describe('deleteMuxTrack', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns { error: "Unauthorized" } when not logged in', async () => {
    setupUnauthorized()
    const { deleteMuxTrack } = await import('@/app/courses/mux-actions')
    const result = await deleteMuxTrack('lesson-1', 'track_1')
    expect(result).toEqual({ error: 'Unauthorized' })
    expect(muxAssetsDeleteTrack).not.toHaveBeenCalled()
  })

  it('returns { error: "Forbidden" } for non-admin user', async () => {
    setupForbidden()
    const { deleteMuxTrack } = await import('@/app/courses/mux-actions')
    const result = await deleteMuxTrack('lesson-1', 'track_1')
    expect(result).toEqual({ error: 'Forbidden' })
  })

  it('returns error when lesson has no mux_asset_id', async () => {
    setupAdmin()
    mockLessonSelect.mockResolvedValue({
      data: { mux_asset_id: null, course_id: 'course-1' },
      error: null,
    })

    const { deleteMuxTrack } = await import('@/app/courses/mux-actions')
    const result = await deleteMuxTrack('lesson-1', 'track_1')
    expect(result).toEqual({ error: 'La lección no tiene un asset de Mux.' })
    expect(muxAssetsDeleteTrack).not.toHaveBeenCalled()
  })

  it('deletes the track and returns success', async () => {
    setupAdmin()
    mockLessonSelect.mockResolvedValue({
      data: { mux_asset_id: 'asset_1', course_id: 'course-1' },
      error: null,
    })
    muxAssetsDeleteTrack.mockResolvedValue({})

    const { deleteMuxTrack } = await import('@/app/courses/mux-actions')
    const result = await deleteMuxTrack('lesson-1', 'track_1')

    expect(muxAssetsDeleteTrack).toHaveBeenCalledWith('asset_1', 'track_1')
    expect(result).toEqual({ success: true })
  })

  it('returns error message if mux deleteTrack throws', async () => {
    setupAdmin()
    mockLessonSelect.mockResolvedValue({
      data: { mux_asset_id: 'asset_1', course_id: 'course-1' },
      error: null,
    })
    muxAssetsDeleteTrack.mockRejectedValue(new Error('Mux API error'))

    const { deleteMuxTrack } = await import('@/app/courses/mux-actions')
    const result = await deleteMuxTrack('lesson-1', 'track_1')

    expect(result).toEqual({ error: 'No se pudo eliminar la pista.' })
  })
})
