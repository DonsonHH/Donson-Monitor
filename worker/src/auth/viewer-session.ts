import type { Bindings } from '../index';

// A private viewer may outlive its browser tab, including while the object hibernates.
export async function revokePrivateViewers(env: Bindings, userId: string): Promise<void> {
  const live = env.LIVE_DATA.get(env.LIVE_DATA.idFromName('global'));
  const result = await live.fetch(new Request('https://do/revoke-viewers', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId }),
  }));
  if (!result.ok) throw Error('Private viewer revocation was not confirmed');
}
