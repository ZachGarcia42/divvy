// Pure helpers for the group card (kept out of App.tsx so they can be unit-tested).
/** Shortens long text in the middle ("https://divvy…/invite/abc"), keeping both ends readable. */
export function middleEllipsis(text: string, max = 36) {
  if (text.length <= max) return text
  const keep = max - 1
  const head = Math.ceil(keep / 2)
  return `${text.slice(0, head)}…${text.slice(text.length - (keep - head))}`
}

/** What to say after accepting a group link: new members get a lasting "You're in" banner, existing ones just a toast. */
export function joinedFeedback(groupName: string, alreadyMember: boolean) {
  return alreadyMember
    ? { toast: `You’re already in ${groupName}.`, banner: null }
    : { toast: `You’re in ${groupName}`, banner: `You’re in ${groupName}` }
}
