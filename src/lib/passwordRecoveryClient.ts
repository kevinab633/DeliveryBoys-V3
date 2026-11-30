import { createClient } from '@supabase/supabase-js';

/** An isolated, memory-only Auth client for one recovery screen. Requests are
 * cancellable on unmount; cleanup waits for in-flight Auth operations before
 * signing out and disposing, since dispose alone does not stop their writes. */
export function createIsolatedPasswordRecoveryClient(url: string, key: string, fetchImpl: typeof fetch = fetch) {
  let controller = new AbortController();
  const recoveryFetch: typeof fetch = async (input, init = {}) => {
    const lifetime = controller.signal;
    const caller = init.signal || (typeof Request !== 'undefined' && input instanceof Request ? input.signal : undefined);
    const combined = new AbortController();
    const abort = () => combined.abort();
    if (lifetime.aborted || caller?.aborted) abort();
    else {
      lifetime.addEventListener('abort', abort, { once: true });
      caller?.addEventListener('abort', abort, { once: true });
    }
    try { return await fetchImpl(input, { ...init, signal: combined.signal }); }
    finally {
      lifetime.removeEventListener('abort', abort);
      caller?.removeEventListener('abort', abort);
    }
  };
  const client = createClient(url, key, {
    global: { fetch: recoveryFetch },
    auth: { flowType: 'pkce', detectSessionInUrl: false, persistSession: false, autoRefreshToken: false,
      storageKey: `deliveryboys-recovery-${crypto.randomUUID()}` },
  });
  let closing: Promise<void> | null = null;
  function close(pending: Array<Promise<unknown> | null>): Promise<void> {
    if (closing) return closing;
    controller.abort();
    closing = (async () => {
      // The SDK may persist a session after dispose if an operation was still
      // in flight. Wait for those operations before attempting the final signout.
      await Promise.allSettled(pending.filter((item): item is Promise<unknown> => item !== null));
      controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      try { await client.auth.signOut({ scope: 'local' }); } catch { /* best effort on navigation */ }
      finally {
        clearTimeout(timer);
        controller.abort();
        await client.auth.dispose();
      }
    })();
    return closing;
  }
  return { client, close };
}
