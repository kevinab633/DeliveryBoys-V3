import type { SupabaseClient } from '@supabase/supabase-js';

export const VERIFICATION_BUCKET = 'rider-verification';
export const PROFILE_PHOTO_PREFIX = 'rider-profile-photo:v1:';
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_PROFILE_BYTES = 256 * 1024;
const PROFILE_PREFIX = 'data:image/jpeg;base64,';
const types: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const authUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type VerificationFiles = { nationalId: File; selfie: File; profileDataUrl: string };

/** Produce a small, intentionally customer-visible photo, separate from the
 * private ID and selfie. The database serves it on demand, not in users rows. */
export async function makeProfilePhoto(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, 512 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Could not prepare the profile photo. Try another image.');
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.85, 0.7, 0.55, 0.4]) {
      const data = canvas.toDataURL('image/jpeg', quality);
      const encoded = data.slice(PROFILE_PREFIX.length);
      const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
      if (data.startsWith(PROFILE_PREFIX) && Math.floor(encoded.length * 3 / 4) - padding <= MAX_PROFILE_BYTES) return data;
    }
    throw new Error('The profile photo could not be made small enough. Try another image.');
  } finally {
    bitmap.close();
  }
}

function secureBatchId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  if (typeof globalThis.crypto?.getRandomValues !== 'function') throw new Error('Secure uploads are not available on this device.');
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function isDefinitive(error: unknown): boolean {
  const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
  return ['22023', '42501', '23505', 'PGRST202'].includes(code);
}

/** The server chooses the rider and checks both newly uploaded object records.
 * On an ambiguous network error, repeat exactly the same request once: the SQL
 * returns an already-pending result without writing or resetting it again. */
export async function submitRiderVerification(
  client: SupabaseClient,
  riderId: string,
  files: VerificationFiles,
  newBatchId: () => string = secureBatchId,
): Promise<Record<string, unknown>> {
  for (const file of [files.nationalId, files.selfie]) {
    if (!types[file.type] || file.size < 1 || file.size > MAX_IMAGE_BYTES) throw new Error('Use new JPEG, PNG or WebP images under 10 MB.');
  }
  const { data: authId, error: preflightError } = await client.rpc('prepare_rider_verification', { p_expected_rider_id: riderId });
  if (preflightError && !['42501', 'PGRST301'].includes(preflightError.code)) {
    throw new Error('Verification is unavailable. Check your connection or contact support.');
  }
  if (preflightError || typeof authId !== 'string' || !authUuid.test(authId)) {
    throw new Error('A verified sign-in for this rider is required. Sign in using this rider email, or contact support for a phone-only account.');
  }
  const batch = newBatchId();
  if (!uuid.test(batch)) throw new Error('Could not start a secure upload. Please try again.');
  const paths = {
    nationalId: `${authId}/${batch}/national-id.${types[files.nationalId.type]}`,
    selfie: `${authId}/${batch}/selfie.${types[files.selfie.type]}`,
  };
  const bucket = client.storage.from(VERIFICATION_BUCKET);
  for (const [path, file] of [[paths.nationalId, files.nationalId], [paths.selfie, files.selfie]] as const) {
    const { error } = await bucket.upload(path, file, { upsert: false, contentType: file.type, cacheControl: '60' });
    if (error) throw new Error('The private upload failed. Check your connection and try again.');
  }
  const params = {
    p_expected_rider_id: riderId,
    p_national_id_path: paths.nationalId,
    p_selfie_path: paths.selfie,
    p_profile_data_url: files.profileDataUrl,
  };
  const request = async () => {
    const { data, error } = await client.rpc('submit_rider_verification', params);
    if (error) throw error;
    return data;
  };
  let data: unknown;
  try {
    data = await request();
  } catch (error) {
    if (isDefinitive(error)) {
      const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
      if (code === '42501') throw new Error('Your verified rider session could not be confirmed. Sign in and try again.');
      if (code === '22023' || code === '23505') throw new Error('Use newly captured ID and selfie images and try again.');
      throw new Error('Verification is temporarily unavailable. Please try again later.');
    }
    try { data = await request(); }
    catch { throw new Error('The submission could not be confirmed. Refresh your rider status before trying again.'); }
  }
  const row = Array.isArray(data) && data.length === 1 ? data[0] : null;
  if (!row || row.id !== riderId || row.role !== 'rider' || row.status !== 'pending' || row.availability !== 'offline') {
    throw new Error('The submission could not be confirmed. Refresh your rider status before trying again.');
  }
  return row as Record<string, unknown>;
}

/** Paths are returned only to the verified owner or manager, then exchanged for
 * short-lived URLs. Never persist these URLs in public rows or the auth store. */
export async function getRiderEvidence(client: SupabaseClient, riderId: string): Promise<{ nationalId: string; selfie: string } | null> {
  const { data, error } = await client.rpc('rider_verification_documents', { p_rider_id: riderId });
  if (error) throw error;
  if (Array.isArray(data) && data.length === 0) return null;
  const row = Array.isArray(data) && data.length === 1 ? data[0] : null;
  if (!row || typeof row.national_id_path !== 'string' || typeof row.selfie_path !== 'string') throw new Error('Verification evidence is unavailable.');
  const bucket = client.storage.from(VERIFICATION_BUCKET);
  const [national, selfie] = await Promise.all([
    bucket.createSignedUrl(row.national_id_path, 300),
    bucket.createSignedUrl(row.selfie_path, 300),
  ]);
  if (national.error || selfie.error || !national.data?.signedUrl || !selfie.data?.signedUrl) throw new Error('Verification evidence is unavailable.');
  return { nationalId: national.data.signedUrl, selfie: selfie.data.signedUrl };
}

/** Legacy photo URLs continue working; new marker values fetch only the public
 * profile photo, never a verification document. */
export async function getRiderProfilePhoto(client: SupabaseClient, riderId: string, photoUrl?: string): Promise<string | undefined> {
  if (!photoUrl || !photoUrl.startsWith(PROFILE_PHOTO_PREFIX)) return photoUrl;
  const { data, error } = await client.rpc('rider_public_profile_photo', { p_rider_id: riderId });
  if (error) throw error;
  if (typeof data !== 'string' || !data.startsWith(PROFILE_PREFIX) || data.length > 350000) return undefined;
  return data;
}
