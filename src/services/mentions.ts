/**
 * `remarkMention.ts`'s rules restated, and the two have to agree exactly: a name
 * drawn as a mention that notified nobody looks like it worked.
 */

export interface MentionableMember {
  serverUserId: string;
  nickname: string;
}

/** The word-character test the client uses, kept identical on purpose. */
function isWordCharacter(character: string | undefined): boolean {
  return character !== undefined && /\w/.test(character);
}

/** How many different people one message can notify. */
export const MAX_MENTIONS_PER_MESSAGE = 100;

/** Looks up which of `names` start at one place in a lowercased text, longest first. */
export function nameFinder<T>(names: Iterable<readonly [string, T]>) {
  const byName = new Map<string, T>();
  for (const [name, value] of names) {
    const key = name.toLowerCase();
    if (key && !byName.has(key)) byName.set(key, value);
  }
  const lengths = [...new Set([...byName.keys()].map((name) => name.length))].sort((a, b) => b - a);

  return function* (lower: string, at: number): Generator<{ name: string; value: T; whole: boolean }> {
    for (const length of lengths) {
      const name = lower.slice(at, at + length);
      const value = byName.get(name);
      // `whole` is false when the name is only the start of a longer word.
      if (value !== undefined) yield { name, value, whole: !isWordCharacter(lower[at + length]) };
    }
  };
}

/** Deduplicated, but ordered: naming somebody three times is one mention, and
    who a message addressed first is how a reader sorts a list. */
export function findMentions(
  text: string,
  members: MentionableMember[],
): string[] {
  if (!text.includes("@") || members.length === 0) return [];

  const lower = text.toLowerCase();
  const namesAt = nameFinder(members.map((m) => [m.nickname, m.serverUserId] as const));
  const found = new Set<string>();
  // The client gives up on a name whose first use since the last mention doesn't count, as in an email.
  const passedOver = new Set<string>();
  let from = 0;

  for (let at = lower.indexOf("@"); at !== -1; at = lower.indexOf("@", at)) {
    // A word character before the `@` means it is part of something else.
    const starts = at === from || !isWordCharacter(lower[at - 1]);
    let end = at + 1;
    for (const { name, value, whole } of namesAt(lower, at + 1)) {
      if (starts && whole && !passedOver.has(name)) {
        found.add(value);
        end = at + 1 + name.length;
        break;
      }
      passedOver.add(name);
    }
    if (found.size >= MAX_MENTIONS_PER_MESSAGE) break;
    if (end > at + 1) {
      from = end;
      passedOver.clear();
    }
    at = end;
  }

  return [...found];
}
