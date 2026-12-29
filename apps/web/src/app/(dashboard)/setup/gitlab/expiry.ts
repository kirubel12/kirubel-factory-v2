const DAY_MS = 24 * 60 * 60_000;
const SOON_DAYS = 14;

/** GitLab ends a token at midnight UTC on its expiry date. `due`: the owner should replace it now. */
export function expiryOf(expiresOn: string | null, now: Date): { text: string; due: boolean } {
  if (expiresOn === null) return { text: "It does not expire.", due: false };
  const days = Math.ceil((Date.parse(`${expiresOn}T00:00:00Z`) - now.getTime()) / DAY_MS);
  if (days <= 0) return { text: `It expired on ${expiresOn}. Paste a new one.`, due: true };
  return days <= SOON_DAYS ? { text: `It expires on ${expiresOn}. Paste a new one before then.`, due: true } : { text: `It expires on ${expiresOn}.`, due: false };
}
