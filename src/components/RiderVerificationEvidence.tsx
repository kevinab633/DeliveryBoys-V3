import { useEffect, useState } from 'react';
import type { RiderProfile } from '../lib/types';
import { getRiderEvidence } from '../lib/riderVerification';
import supabase from '../lib/supabase';
import { cn } from '../lib/utils';
import RiderPhoto from './RiderPhoto';

type EvidenceState =
  | { status: 'loading' }
  | { status: 'error' }
  | { status: 'ready'; evidence: { nationalId: string; selfie: string } | null };

/** The signed evidence URLs live only in this mounted view and are refreshed
 * before expiration. No ID/selfie path or signed URL is put in the user store. */
export default function RiderVerificationEvidence({ rider, dk }: { rider: RiderProfile; dk: boolean }) {
  const [state, setState] = useState<EvidenceState>({ status: 'loading' });
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setState({ status: 'loading' });
    void getRiderEvidence(supabase, rider.id).then(evidence => {
      if (!active) return;
      setState({ status: 'ready', evidence });
      if (evidence) timer = setTimeout(() => setRefresh(value => value + 1), 240_000);
    }).catch(() => { if (active) setState({ status: 'error' }); });
    return () => { active = false; if (timer) clearTimeout(timer); };
  }, [rider.id, rider.photoUrl, refresh]);

  const evidence = state.status === 'ready' ? state.evidence : null;
  const legacyId = !evidence && state.status !== 'loading' ? rider.nationalIdUrl : undefined;
  const card = cn('rounded-2xl border p-4', dk ? 'border-white/10 bg-surface-dark-2' : 'border-gray-200 bg-gray-50');
  const title = cn('mb-3 font-bold', dk ? 'text-white' : 'text-gray-900');
  return <>
    {state.status === 'error' && <div role="alert" className="mb-4 flex flex-wrap items-center gap-2 text-sm text-warning">
      <span>Private documents require a verified support manager sign-in.</span>
      <button type="button" onClick={() => setRefresh(value => value + 1)} className="font-bold text-brand">Try again</button>
    </div>}
    <div className="grid gap-5 md:grid-cols-3">
      <div className={card}><h3 className={title}>National ID / document</h3>
        {state.status === 'loading' ? <p className="text-sm text-gray-500">Loading…</p>
          : evidence || legacyId ? <><img src={evidence?.nationalId || legacyId} alt={`${rider.name} national ID`} className="max-h-72 w-full rounded-xl object-contain" />
            {!evidence && <p className="mt-2 text-xs text-warning">Legacy public link; this is not private evidence.</p>}</>
            : <p className="text-sm text-gray-500">No document available.</p>}
      </div>
      <div className={card}><h3 className={title}>Verification selfie</h3>
        {state.status === 'loading' ? <p className="text-sm text-gray-500">Loading…</p>
          : evidence ? <img src={evidence.selfie} alt={`${rider.name} verification selfie`} className="max-h-72 w-full rounded-xl object-contain" />
            : <p className="text-sm text-gray-500">No private selfie available.</p>}
      </div>
      <div className={card}><h3 className={title}>Profile photo</h3>
        <RiderPhoto rider={rider} alt={`${rider.name} profile photo`} className="max-h-72 w-full rounded-xl object-contain" fallback={<p className="text-sm text-gray-500">No photo uploaded yet.</p>} />
      </div>
    </div>
  </>;
}
