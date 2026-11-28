function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Equivalence groups of interchangeable tokens for act-name matching, e.g.
 *  "Boyz II Men" / "Boyz 2 Men" / "Boyz to Men" / "Boyz two Men" all being
 *  the same band. Add more groups here if other ambiguous spellings come up
 *  later (each group only needs one direction — every member is treated as
 *  interchangeable with every other member). */
const ACT_NAME_EQUIVALENCE_GROUPS: string[][] = [["ii", "2", "to", "two"]];

/** Given a string and a group of interchangeable tokens, finds the first
 *  occurrence of any token from the group (whole-word, case-insensitive)
 *  and returns one variant of the input per alternative in the group. If no
 *  token from the group appears, returns the input unchanged as the only
 *  "variant". Only the first match is substituted — sufficient for the
 *  single-token-per-name cases this is built for. */
function applyGroupVariants(input: string, group: string[]): string[] {
  const pattern = new RegExp(
    `\\b(${group.map(escapeRegExp).join("|")})\\b`,
    "i",
  );
  const match = input.match(pattern);
  if (!match) return [input];

  const matchedToken = match[0];
  const index = match.index ?? 0;
  const before = input.slice(0, index);
  const after = input.slice(index + matchedToken.length);

  return group.map((alternative) => `${before}${alternative}${after}`);
}

/** Generates alternate spellings of a user-supplied act name to search for,
 *  beyond the literal string:
 *   - "&" <-> "and" normalization, since a user typing one form has no way
 *     to know which form the source site happens to use (e.g. "Belle and
 *     Sebastian" vs stored "Belle & Sebastian").
 *   - Numeral/word equivalence groups (see ACT_NAME_EQUIVALENCE_GROUPS),
 *     e.g. "Boyz II Men" / "Boyz 2 Men" / "Boyz to Men".
 *  Case and partial-name matching are left to the database query (MySQL's
 *  default collation is case-insensitive, and callers can use `contains`).
 *  Returns deduplicated variants, always including the original
 *  (trimmed/whitespace-collapsed) input. */
export function buildActNameSearchVariants(rawActName: string): string[] {
  const trimmed = rawActName.trim().replace(/\s+/g, " ");
  if (!trimmed) return [];

  let variants = new Set<string>([trimmed]);

  const ampersandToAnd = trimmed
    .replace(/\s*&\s*/g, " and ")
    .replace(/\s+/g, " ")
    .trim();
  const andToAmpersand = trimmed
    .replace(/\band\b/gi, "&")
    .replace(/\s+/g, " ")
    .trim();
  variants.add(ampersandToAnd);
  variants.add(andToAmpersand);

  for (const group of ACT_NAME_EQUIVALENCE_GROUPS) {
    const expanded = new Set<string>();
    for (const variant of variants) {
      for (const withGroupVariant of applyGroupVariants(variant, group)) {
        expanded.add(withGroupVariant);
      }
    }
    variants = expanded;
  }

  return Array.from(variants);
}
