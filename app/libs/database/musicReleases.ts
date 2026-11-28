import { PrismaClient, type Prisma } from "@prisma/client";

const prisma = new PrismaClient();

const artistSummarySelect = {
  id: true,
  name: true,
  country: true,
  disambiguation: true,
} satisfies Prisma.MusicArtistSelect;

export type ArtistSummary = Prisma.MusicArtistGetPayload<{
  select: typeof artistSummarySelect;
}>;

const releaseInclude = {
  artist: { select: artistSummarySelect },
  secondaryTypes: { select: { type: true } },
  statuses: { select: { status: true } },
} satisfies Prisma.MusicReleaseInclude;

export type MusicReleaseWithArtist = Prisma.MusicReleaseGetPayload<{
  include: typeof releaseInclude;
}>;

// Guards against a very short name (e.g. "Air") substring-matching hundreds
// of artists when no exact match exists.
const MAX_FUZZY_ARTIST_MATCHES = 20;

/** Finds artists matching a user-supplied name, given its spelling
 *  variants (see buildActNameSearchVariants). Tries an exact match first
 *  (case-insensitive, via the column's collation) and only falls back to
 *  substring matching when nothing matches exactly — so "Interpol" doesn't
 *  also pull in artists that merely contain that word, while "Avalanches"
 *  still finds "The Avalanches". Several artists can share an exact name;
 *  all of them are returned. */
export async function findArtistsByNameVariants(
  variants: string[],
): Promise<ArtistSummary[]> {
  if (variants.length === 0) return [];

  const exactMatches = await prisma.musicArtist.findMany({
    where: { name: { in: variants } },
    select: artistSummarySelect,
  });
  if (exactMatches.length > 0) return exactMatches;

  return prisma.musicArtist.findMany({
    where: { OR: variants.map((variant) => ({ name: { contains: variant } })) },
    select: artistSummarySelect,
    take: MAX_FUZZY_ARTIST_MATCHES,
  });
}

/** Fetches music releases (with their artist) matching a where clause,
 *  ordered by first release date, then title. Dated releases always come
 *  first. When includeUndated is true, releases with no known date fill any
 *  remaining slots after them (ordered by title), instead of being dropped.
 *
 *  Two queries rather than one because MySQL sorts NULLs first in ascending
 *  order and Prisma can't change that on the mysql connector — a single
 *  query would let undated releases take the first slots instead of the last.
 *  Callers that pass a date range in `where` never get undated releases back:
 *  a range can't match a missing date, so the second query finds nothing. */
export async function getMusicReleasesBySuppliedWhereClause(
  where: Prisma.MusicReleaseWhereInput,
  options: {
    limit: number;
    sortDirection: "asc" | "desc";
    includeUndated: boolean;
  },
): Promise<MusicReleaseWithArtist[]> {
  const dated = await prisma.musicRelease.findMany({
    where: { AND: [where, { firstReleaseDate: { not: null } }] },
    include: releaseInclude,
    orderBy: [{ firstReleaseDate: options.sortDirection }, { title: "asc" }],
    take: options.limit,
  });

  const remaining = options.limit - dated.length;
  if (!options.includeUndated || remaining <= 0) return dated;

  const undated = await prisma.musicRelease.findMany({
    where: { AND: [where, { firstReleaseDate: null }] },
    include: releaseInclude,
    orderBy: { title: "asc" },
    take: remaining,
  });

  return [...dated, ...undated];
}
