// The silences the watch keeps back. Each one is a debt to the main session: it ends when its line was
// delivered, when the agent worked again, or when the agent is known to have finished. Nothing else may
// end it. The list lives in memory only: a new watch rebuilds it from the transcripts (`recentSilences`).

// Longer than any silence is kept back (two hours), with room for one more poll limit, outage or restart.
export const LOOK_BACK_MS = 3 * 3_600_000

/**
 * The silences a new watch must judge again: those within three hours of the newest one. Counting from
 * the newest, not from now, covers a session that was closed for a night. `silent` is a list of
 * `[name, date]`.
 */
export function recentSilences(silent) {
  const newest = silent.reduce((last, [, date]) => Math.max(last, date), -Infinity)
  return silent.filter(([, date]) => newest - date <= LOOK_BACK_MS)
}

/**
 * Sends one silent transcript to main or keeps it back in `holds`, a Map by transcript name. Returns true
 * when its line was delivered, false when it is held and must be judged again at the next poll. A line
 * that main's channel refused is held too. `silence` is `{ line, midMission, pending, since }`.
 */
export async function announceSilence({ judge, holds, journal, emit }, name, silence, context) {
  const verdict = await judge(name, { ...context, ...silence })
  const reason = verdict.quiet ?? 'not-delivered'
  if (!verdict.quiet && emit(`${silence.line}${verdict.suffix ?? ''}`)) {
    holds.delete(name)
    return true
  }
  if (verdict.quiet && holds.get(name)?.reason !== reason) journal(reason, silence.line, { transcript: name })
  // A mission declared since the last poll is remembered: the declaration may be unreadable later.
  holds.set(name, { since: silence.since, midMission: silence.midMission, reason })
  return false
}
