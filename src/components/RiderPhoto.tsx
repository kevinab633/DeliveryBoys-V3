import { useEffect, useState, type ReactNode } from 'react';
import supabase from '../lib/supabase';
import { getRiderProfilePhoto, PROFILE_PHOTO_PREFIX } from '../lib/riderVerification';

type PhotoRider = { id: string; photoUrl?: string };

/** New photos are fetched on demand so public users rows and persisted app
 * state do not contain photo bytes. Historical external photo URLs still work. */
export default function RiderPhoto({ rider, alt, className, fallback }: {
  rider?: PhotoRider;
  alt: string;
  className?: string;
  fallback: ReactNode;
}) {
  const id = rider?.id;
  const photoUrl = rider?.photoUrl;
  const key = `${id || ''}:${photoUrl || ''}`;
  const [loaded, setLoaded] = useState<{ key: string; url?: string }>({ key: '' });
  const [failedKey, setFailedKey] = useState('');
  const isStoredPhoto = !!photoUrl?.startsWith(PROFILE_PHOTO_PREFIX);
  useEffect(() => {
    if (!id || !photoUrl?.startsWith(PROFILE_PHOTO_PREFIX)) return;
    let active = true;
    void getRiderProfilePhoto(supabase, id, photoUrl)
      .then(url => { if (active) setLoaded({ key, url }); })
      .catch(() => { if (active) setLoaded({ key }); });
    return () => { active = false; };
  }, [id, photoUrl, key]);
  const url = failedKey === key ? undefined : isStoredPhoto ? (loaded.key === key ? loaded.url : undefined) : photoUrl;
  return url ? <img src={url} alt={alt} className={className} onError={() => setFailedKey(key)} /> : <>{fallback}</>;
}
