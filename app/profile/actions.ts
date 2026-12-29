'use server'

import { sesionLiquidada } from '@/utils/checkout/session-status'
import { createClient } from '@/utils/supabase/server'
import { revalidatePath } from 'next/cache'
import { redirect } from 'next/navigation'
import { safeSocialUrl, safeAvatarUrl } from '@/utils/sanitize'
import { validateImageMagicBytes } from '@/utils/uploads/magic-bytes'
import crypto from 'node:crypto'

// Devuelve códigos de error en vez de lanzar: los errores lanzados en Server
// Actions llegan enmascarados al cliente en producción, así que el formulario
// no podría distinguirlos. El formulario mapea estos códigos a mensajes en español.
export type UpdateProfileResult = { success: true } | { error: string }

export async function updateProfile(formData: FormData): Promise<UpdateProfileResult> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()

  if (!user) {
    redirect('/login')
  }

  const fullName = formData.get('fullName') as string
  const avatarMode = formData.get('avatarMode') as string
  // URL mode: validate against the allowlisted hosts (next.config.ts remotePatterns).
  // Anything else returns null so the user falls back to the placeholder rather
  // than crashing the page with a Next/Image runtime error.
  let avatarUrl: string | null = avatarMode === 'upload'
    ? null
    : safeAvatarUrl(formData.get('avatarUrl'))
  
  // Handle Avatar Upload
  const avatarFile = formData.get('avatarFile') as File
  if (avatarMode === 'upload' && avatarFile && avatarFile.size > 0) {
    const ALLOWED_TYPES_TO_EXT: Record<string, string> = {
      'image/jpeg': 'jpg',
      'image/png': 'png',
      'image/webp': 'webp',
      'image/gif': 'gif',
    }
    const MAX_SIZE = 5 * 1024 * 1024 // 5MB

    const ext = ALLOWED_TYPES_TO_EXT[avatarFile.type]
    if (!ext) {
      return { error: 'invalid_type' }
    }
    if (avatarFile.size > MAX_SIZE) {
      return { error: 'too_large' }
    }

    // Verify magic bytes match the declared MIME type — defense against
    // executables disguised with a manipulated Content-Type.
    if (!(await validateImageMagicBytes(avatarFile))) {
      return { error: 'invalid_image' }
    }

    const fileName = `${user.id}-${crypto.randomUUID()}.${ext}`
    const filePath = `avatars/${fileName}`

    const { error: uploadError } = await supabase.storage
      .from('thumbnails')
      .upload(filePath, avatarFile, { upsert: true })

    if (uploadError) {
      return { error: 'upload_failed' }
    } else {
      const { data: { publicUrl } } = supabase.storage
        .from('thumbnails')
        .getPublicUrl(filePath)

      avatarUrl = publicUrl
    }
  }

  const instagram = safeSocialUrl(formData.get('instagram'), 'instagram')
  const facebook = safeSocialUrl(formData.get('facebook'), 'facebook')
  const tiktok = safeSocialUrl(formData.get('tiktok'), 'tiktok')
  const youtube = safeSocialUrl(formData.get('youtube'), 'youtube')

  const { error } = await supabase
    .from('profiles')
    .update({
      full_name: fullName,
      avatar_url: avatarUrl,
      instagram,
      facebook,
      tiktok,
      youtube,
      updated_at: new Date().toISOString(),
    })
    .eq('id', user.id)

  if (error) {
    return { error: 'update_failed' }
  }

  revalidatePath('/profile')
  revalidatePath('/', 'layout') // Update header avatar
  return { success: true }
}

export async function deleteAccount(formData: FormData) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()

  if (!user || !user.email) {
    redirect('/login')
  }

  const email = user.email
  const userId = user.id

  const password = formData.get('password')
  if (typeof password !== 'string' || password.length === 0) {
    throw new Error('Contraseña requerida para confirmar el borrado.')
  }

  // Re-authenticate with the user's current session email + provided password.
  const { error: reauthError } = await supabase.auth.signInWithPassword({
    email,
    password,
  })
  if (reauthError) {
    throw new Error('Contraseña incorrecta.')
  }

  const supabaseAdmin = await createClientWithServiceRole()

  // Audit trail (best effort — failure here doesn't block deletion).
  try {
    const emailHash = crypto
      .createHash('sha256')
      .update((user.email ?? '').toLowerCase())
      .digest('hex')
    await supabaseAdmin
      .from('account_deletions')
      .insert({ email_sha256: emailHash })
  } catch (err) {
    console.error('[deleteAccount] audit insert failed', err)
  }

  const { error } = await supabaseAdmin.auth.admin.deleteUser(userId)

  if (error) {
    throw new Error('No se pudo borrar la cuenta.')
  }

  await supabase.auth.signOut()
  revalidatePath('/', 'layout')
  redirect('/login?message=account_deleted')
}

// Helper to create admin client
import { createClient as createSupabaseClient } from '@supabase/supabase-js'

async function createClientWithServiceRole() {
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY
  
  if (!serviceRoleKey) {
    throw new Error('Error: SUPABASE_SERVICE_ROLE_KEY is missing in .env.local. You must add this key to delete users.')
  }

  return createSupabaseClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    serviceRoleKey,
    {
      auth: {
        autoRefreshToken: false,
        persistSession: false
      }
    }
  )
}

import { stripe } from '@/utils/stripe/server'

export async function verifyStripeSession(sessionId: string) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()

  if (!user) {
    throw new Error('User not authenticated')
  }

  try {
    const session = await stripe.checkout.sessions.retrieve(sessionId);

    if (!sesionLiquidada(session)) {
      return { success: false, error: 'Payment not completed' }
    }

    // Ownership check: without this, any authenticated user could pass an
    // arbitrary sessionId (Stripe Checkout Session IDs are not secret — they
    // appear in the success-redirect URL) and get a false "success" for a
    // payment that isn't theirs.
    if (session.metadata?.userId !== user.id) {
      return { success: false, error: 'Payment not completed' }
    }

    // The Stripe webhook is the single source of truth for persisting
    // subscriptions and course_purchases. Here we only confirm to the client
    // that the payment is settled.
    return { success: true }
  } catch {
    return { success: false, error: 'Error al verificar el pago' }
  }
}
