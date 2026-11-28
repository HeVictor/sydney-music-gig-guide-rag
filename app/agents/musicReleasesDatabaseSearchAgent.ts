import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { zodResponseFormat } from "openai/helpers/zod";
import { streamText } from "ai";
import { openai } from "@ai-sdk/openai";
import { openaiClient } from "../libs/openai";
import { buildActNameSearchVariants } from "../libs/utils/actNameVariants";
import {
  getSydneyDateContext,
  type SydneyDateContext,
} from "../libs/utils/sydneyDateContext";
import {
  findArtistsByNameVariants,
  getMusicReleasesBySuppliedWhereClause,
  type ArtistSummary,
  type MusicReleaseWithArtist,
} from "../libs/database/musicReleases";
import { AgentRequest, AgentResponse } from "./types";

const EXTRACTION_MODEL = "gpt-5.6-luna";
const ANSWER_MODEL = "gpt-4o";

// Upper bound on rows returned, even when the user asks for "all".
const MAX_RESULTS = 100;
// Used when the query names no artist or release title and gives no limit, so
// an open-ended question like "what singles came out in 2004?" doesn't dump
// a large slice of the table.
const DEFAULT_LIMIT_WITHOUT_ARTIST_OR_TITLE = 10;

// MusicBrainz's primary release-group types, as stored in
// music_releases.primary_type.
const RELEASE_TYPES = ["Album", "Single", "EP", "Broadcast", "Other"] as const;
type ReleaseType = (typeof RELEASE_TYPES)[number];

// MusicBrainz's secondary release-group types, as stored in
// music_release_secondary_types.type. A release can have several, and a
// plain studio release has none.
const SECONDARY_TYPES = [
  "Compilation",
  "Soundtrack",
  "Spokenword",
  "Interview",
  "Audiobook",
  "Audio drama",
  "Live",
  "Remix",
  "DJ-mix",
  "Mixtape/Street",
  "Demo",
  "Field recording",
] as const;
type SecondaryType = (typeof SECONDARY_TYPES)[number];

// MusicBrainz release statuses, as stored in music_release_statuses.status.
// Status belongs to individual releases (editions), so a release group can
// have several.
const RELEASE_STATUSES = [
  "Official",
  "Promotion",
  "Bootleg",
  "Pseudo-Release",
  "Withdrawn",
  "Expunged",
  "Cancelled",
] as const;
type ReleaseStatus = (typeof RELEASE_STATUSES)[number];

// A release group is left out unless the user asks for it (or names a
// specific title) when ALL of its releases have one of these statuses. A
// group with at least one other kind of release is kept: an Official release
// plus a Withdrawn reissue is still an official release. "Promotion" is
// deliberately not listed.
const DEFAULT_EXCLUDED_STATUSES: ReleaseStatus[] = [
  "Withdrawn",
  "Expunged",
  "Cancelled",
  "Bootleg",
  "Pseudo-Release",
];

// Describes exactly what the LLM must output — no Dates, no .transform(), no
// .default() acting as an effect (Zod v4's JSON Schema generation throws on
// those). Dates are partial ISO strings because that's how MusicBrainz
// stores first-release dates; all normalization happens afterwards in
// normalizeReleaseSearchProps.
const releaseSearchSchema = z.object({
  artists: z
    .array(z.string())
    .nullable()
    .describe("Names of the artists or bands the user is asking about"),
  releaseTypes: z
    .array(z.enum(RELEASE_TYPES))
    .nullable()
    .describe(
      'Types of release asked about, e.g. ["Single"] for singles, ["Album"] for albums, ["EP"] for EPs',
    ),
  secondaryTypes: z
    .array(z.enum(SECONDARY_TYPES))
    .nullable()
    .describe(
      'Only include releases with at least one of these secondary types, e.g. ["Live"] for live albums or ["Compilation"] for compilations. Null unless the user specifically asks for such releases',
    ),
  excludedSecondaryTypes: z
    .array(z.enum(SECONDARY_TYPES))
    .nullable()
    .describe(
      'Leave out releases with any of these secondary types, e.g. ["Live"] for "albums but not live ones". Null unless the user asks to exclude certain kinds of release',
    ),
  studioReleasesOnly: z
    .boolean()
    .nullable()
    .describe(
      "True only if the user wants regular studio releases only, with no live albums, compilations, remixes, soundtracks or other special releases",
    ),
  releaseStatuses: z
    .array(z.enum(RELEASE_STATUSES))
    .nullable()
    .describe(
      'Only include releases that have at least one edition with one of these statuses, e.g. ["Bootleg"] for bootlegs or ["Cancelled"] for cancelled releases. Null unless the user specifically asks for such releases',
    ),
  includeAllStatuses: z
    .boolean()
    .nullable()
    .describe(
      "True only if the user explicitly wants every kind of release, including bootlegs, pseudo-releases, withdrawn, expunged and cancelled ones",
    ),
  releaseTitles: z
    .array(z.string())
    .nullable()
    .describe("Titles of specific releases the user names, if any"),
  releasedFrom: z
    .string()
    .nullable()
    .describe(
      'Earliest release date as a partial ISO date: "YYYY", "YYYY-MM" or "YYYY-MM-DD"',
    ),
  releasedTo: z
    .string()
    .nullable()
    .describe(
      'Latest release date as a partial ISO date: "YYYY", "YYYY-MM" or "YYYY-MM-DD"',
    ),
  includeUpcomingReleases: z
    .boolean()
    .nullable()
    .describe(
      "True only if the user explicitly asks about releases that haven't come out yet (upcoming, announced or future releases)",
    ),
  sortOrder: z
    .enum(["newest_first", "oldest_first"])
    .nullable()
    .describe("Order the user wants releases in, if they express one"),
  limit: z
    .number()
    .nullable()
    .describe(
      "How many releases the user wants, or null for all matching releases",
    ),
});

// Raw shape as returned directly by OpenAI — nothing validated or defaulted yet.
type RawReleaseSearchProps = z.infer<typeof releaseSearchSchema>;

type SortOrder = "newest_first" | "oldest_first";

// Normalized shape the rest of the agent works with.
type ReleaseSearchProps = {
  artists: string[] | null;
  releaseTypes: ReleaseType[] | null;
  /** Only releases with at least one of these secondary types. */
  secondaryTypes: SecondaryType[] | null;
  /** Leave out releases with any of these secondary types. */
  excludedSecondaryTypes: SecondaryType[] | null;
  /** Only releases with no secondary types at all (plain studio releases). */
  studioReleasesOnly: boolean;
  /** Only releases with at least one edition having one of these statuses. */
  releaseStatuses: ReleaseStatus[] | null;
  /** True when the user explicitly wants every kind of release. */
  includeAllStatuses: boolean;
  releaseTitles: string[] | null;
  /** Lower bound as given ("2004", "2004-03" or "2004-03-15"). Compared as a
   *  string against first_release_date, which works because a shorter
   *  partial date sorts before any longer date it prefixes. */
  releasedFrom: string | null;
  /** Upper bound expanded to the last day of the period ("2004" becomes
   *  "2004-12-31") so year-only and month-only releases are still included.
   *  Releases that haven't come out yet are excluded by default: the bound
   *  is capped at today when the period includes today, and set to today
   *  when no end was given — unless the user asked for upcoming releases,
   *  named a future date or named a specific release title. null means no
   *  upper bound. */
  releasedToInclusive: string | null;
  sortOrder: SortOrder;
  /** Whether the user actually expressed an ordering ("latest", "first",
   *  etc.), as opposed to sortOrder just holding its default. */
  sortOrderSpecified: boolean;
  /** null means the user didn't ask for a specific number. */
  limit: number | null;
};

const PARTIAL_DATE = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/;

function parsePartialDate(value: string | null): {
  text: string;
  year: number;
  yearText: string;
  month: number | null;
  day: number | null;
} | null {
  if (!value) return null;
  const text = value.trim();
  const match = text.match(PARTIAL_DATE);
  if (!match) return null;

  const month = match[2] ? Number(match[2]) : null;
  const day = match[3] ? Number(match[3]) : null;
  if (month !== null && (month < 1 || month > 12)) return null;
  if (day !== null && (day < 1 || day > 31)) return null;

  return { text, year: Number(match[1]), yearText: match[1], month, day };
}

function parseLowerBound(value: string | null): string | null {
  return parsePartialDate(value)?.text ?? null;
}

/** Works out the upper bound for first_release_date.
 *
 *  Releases that haven't come out yet are excluded by default, so the bound
 *  never extends past today unless the user opted in:
 *   - They explicitly asked for upcoming releases, or named a specific
 *     release title — the release they're after may not have come out yet
 *     (allowUnreleased).
 *   - They named a future date: a range starting in the future, an end
 *     period that is wholly in the future ("2027"), or an exact future date.
 *     They want that period, so it isn't second-guessed.
 *
 *  Otherwise:
 *   - No end given: the bound is today.
 *   - An end period that includes today ("2026" during 2026) is capped at
 *     today instead of the end of the period.
 *   - A past period is expanded to its last day ("2004" becomes
 *     "2004-12-31") so year-only and month-only releases are still included.
 *
 *  Returns null for "no upper bound". `lowerBound` is the already-parsed
 *  start of the range; partial dates compare correctly against a full date
 *  as strings ("2027" > "2026-11-13", "2026" < "2026-11-13"). */
function parseUpperBound(
  value: string | null,
  lowerBound: string | null,
  todayIso: string,
  allowUnreleased: boolean,
): string | null {
  const parsed = parsePartialDate(value);

  if (!parsed) {
    // No (usable) end bound given.
    const startsInFuture = lowerBound !== null && lowerBound > todayIso;
    return allowUnreleased || startsInFuture ? null : todayIso;
  }

  // An exact day is used as given.
  if (parsed.day !== null) return parsed.text;

  let periodEnd: string;
  let periodIncludesToday: boolean;

  if (parsed.month !== null) {
    const monthText = String(parsed.month).padStart(2, "0");
    // Day 0 of the following month is the last day of this one.
    const lastDay = new Date(
      Date.UTC(parsed.year, parsed.month, 0),
    ).getUTCDate();
    periodEnd = `${parsed.yearText}-${monthText}-${String(lastDay).padStart(2, "0")}`;
    periodIncludesToday = todayIso.startsWith(
      `${parsed.yearText}-${monthText}`,
    );
  } else {
    periodEnd = `${parsed.yearText}-12-31`;
    periodIncludesToday = todayIso.startsWith(parsed.yearText);
  }

  return periodIncludesToday && !allowUnreleased && periodEnd > todayIso
    ? todayIso
    : periodEnd;
}

function cleanStringList(values: string[] | null): string[] | null {
  if (!values) return null;
  const cleaned = Array.from(
    new Set(
      values.map((value) => value.trim()).filter((value) => value.length > 0),
    ),
  );
  return cleaned.length > 0 ? cleaned : null;
}

function normalizeReleaseSearchProps(
  raw: RawReleaseSearchProps,
  todayIso: string,
): ReleaseSearchProps {
  const limit =
    raw.limit !== null && Number.isFinite(raw.limit) && raw.limit >= 1
      ? Math.min(Math.floor(raw.limit), MAX_RESULTS)
      : null;

  const studioReleasesOnly = raw.studioReleasesOnly === true;
  const releasedFrom = parseLowerBound(raw.releasedFrom);
  const releaseTitles = cleanStringList(raw.releaseTitles);
  // Releases that haven't come out yet are excluded by default, except when
  // the user explicitly asked for upcoming releases or named a specific
  // release title (the release they're asking about may not be out yet).
  const allowUnreleased =
    raw.includeUpcomingReleases === true || releaseTitles !== null;

  return {
    artists: cleanStringList(raw.artists),
    releaseTypes:
      raw.releaseTypes && raw.releaseTypes.length > 0
        ? Array.from(new Set(raw.releaseTypes))
        : null,
    // "Studio only" already means no secondary types at all, so it takes
    // precedence over the include/exclude lists rather than combining with them.
    secondaryTypes:
      !studioReleasesOnly && raw.secondaryTypes && raw.secondaryTypes.length > 0
        ? Array.from(new Set(raw.secondaryTypes))
        : null,
    excludedSecondaryTypes:
      !studioReleasesOnly &&
      raw.excludedSecondaryTypes &&
      raw.excludedSecondaryTypes.length > 0
        ? Array.from(new Set(raw.excludedSecondaryTypes))
        : null,
    studioReleasesOnly,
    releaseStatuses:
      raw.releaseStatuses && raw.releaseStatuses.length > 0
        ? Array.from(new Set(raw.releaseStatuses))
        : null,
    includeAllStatuses: raw.includeAllStatuses === true,
    releaseTitles,
    releasedFrom,
    releasedToInclusive: parseUpperBound(
      raw.releasedTo,
      releasedFrom,
      todayIso,
      allowUnreleased,
    ),
    // A discography reads most naturally oldest to newest, so that's the
    // default when the user doesn't say otherwise.
    sortOrder: raw.sortOrder ?? "oldest_first",
    sortOrderSpecified: raw.sortOrder !== null,
    limit,
  };
}

/** Whether bootleg, pseudo-release, withdrawn, expunged and cancelled
 *  releases should be left out of the results. That's the default, but not
 *  when the user asked for specific statuses, asked for everything, or named
 *  a specific release title — the release they're after could itself be one
 *  of these. */
function appliesDefaultStatusExclusion(props: ReleaseSearchProps): boolean {
  return (
    props.releaseStatuses === null &&
    !props.includeAllStatuses &&
    props.releaseTitles === null
  );
}

function constructWhereClause(
  props: ReleaseSearchProps,
  artistIds: string[] | null,
): Prisma.MusicReleaseWhereInput {
  const whereClause: Prisma.MusicReleaseWhereInput = {};

  if (artistIds) {
    whereClause.artistId = { in: artistIds };
  }

  if (props.releaseTypes) {
    whereClause.primaryType = { in: props.releaseTypes };
  }

  // Conditions on a release's secondary types. Each is its own AND entry
  // because they're all conditions on the same relation. With none of them
  // set, releases of every secondary type are included.
  const relationConditions: Prisma.MusicReleaseWhereInput[] = [];

  if (props.studioReleasesOnly) {
    // No secondary types at all. (Releases stored before secondary types
    // were tracked also have no rows, so they count as studio releases until
    // resolveActReleases.ts has backfilled them.)
    relationConditions.push({ secondaryTypes: { none: {} } });
  }
  if (props.secondaryTypes) {
    // Only releases with at least one of the requested types (e.g. live albums).
    relationConditions.push({
      secondaryTypes: { some: { type: { in: props.secondaryTypes } } },
    });
  }
  if (props.excludedSecondaryTypes) {
    // Nothing with any of the excluded types (e.g. "albums but not live ones").
    relationConditions.push({
      secondaryTypes: { none: { type: { in: props.excludedSecondaryTypes } } },
    });
  }
  if (props.releaseStatuses) {
    // The user asked for specific kinds of release (e.g. bootlegs): groups
    // with at least one edition having one of those statuses.
    relationConditions.push({
      statuses: { some: { status: { in: props.releaseStatuses } } },
    });
  } else if (appliesDefaultStatusExclusion(props)) {
    // Leave out groups whose editions ALL have an excluded status.
    relationConditions.push({
      statuses: { some: { status: { notIn: DEFAULT_EXCLUDED_STATUSES } } },
    });
  }
  if (relationConditions.length > 0) {
    whereClause.AND = relationConditions;
  }

  if (props.releaseTitles) {
    // Partial match per title, matching a release with any of the supplied titles.
    whereClause.OR = props.releaseTitles.map((title) => ({
      title: { contains: title },
    }));
  }

  // A date range automatically excludes releases with no known date (a null
  // can't satisfy a comparison); whether undated releases are otherwise
  // included is decided by the caller, below.
  const dateFilter = {
    ...(props.releasedFrom ? { gte: props.releasedFrom } : {}),
    ...(props.releasedToInclusive ? { lte: props.releasedToInclusive } : {}),
  };
  if (Object.keys(dateFilter).length > 0) {
    whereClause.firstReleaseDate = dateFilter;
  }

  return whereClause;
}

function formatRelease(
  release: MusicReleaseWithArtist,
  todayIso: string,
  requestedStatuses: ReleaseStatus[] | null,
): string {
  const primaryType = release.primaryType ?? "Release";
  const secondaryTypes = release.secondaryTypes.map(
    (secondary) => secondary.type,
  );
  const type =
    secondaryTypes.length > 0
      ? `${primaryType} (${secondaryTypes.join(", ")})`
      : primaryType;
  const date = release.firstReleaseDate ?? "date unknown";

  // A date after today means the release hasn't come out yet. It's flagged in
  // the data itself so the answer is worded correctly without relying on the
  // model to compare dates. Partial dates compare as strings against a full
  // date, so "2027" and "2026-12" are flagged; a year-only date in the
  // current year can't be placed relative to today, so it isn't.
  const isUpcoming =
    release.firstReleaseDate !== null && release.firstReleaseDate > todayIso;
  const dateText = isUpcoming ? `${date} (UPCOMING — not yet released)` : date;

  // Country and disambiguation tell apart different artists that share a name.
  const artist = release.artist;
  const artistDetail = [artist.country, artist.disambiguation]
    .filter(Boolean)
    .join(", ");
  const artistText = artistDetail
    ? `${artist.name} (${artistDetail})`
    : artist.name;

  // Status labels. Excluded statuses (bootleg, withdrawn, etc.) only appear
  // in results when the user asked for them or named a release, and the
  // label says which kind of release it is:
  //  - Every edition has an excluded status: the release only exists in that
  //    form, so label it with the statuses, e.g. "[Bootleg]".
  //  - Some editions are official but the user asked for specific statuses:
  //    label which requested ones it has, e.g. "[has Bootleg edition]", so an
  //    official album with one bootleg edition isn't described as a bootleg.
  //  - Otherwise no label: an ordinary release.
  const excludedStatuses = DEFAULT_EXCLUDED_STATUSES as string[];
  const statuses = release.statuses.map((entry) => entry.status);
  const onlyExcludedStatuses =
    statuses.length > 0 &&
    statuses.every((status) => excludedStatuses.includes(status));

  let statusText = "";
  if (onlyExcludedStatuses) {
    statusText = ` [${statuses.join(", ")}]`;
  } else if (requestedStatuses) {
    // Only unusual statuses are worth labelling; asking for "Official"
    // shouldn't tag every result.
    const matching = statuses.filter(
      (status) =>
        excludedStatuses.includes(status) &&
        (requestedStatuses as string[]).includes(status),
    );
    if (matching.length > 0) {
      statusText = ` [has ${matching.join(" and ")} ${matching.length > 1 ? "editions" : "edition"}]`;
    }
  }

  return `- **${release.title}** — ${type}, ${dateText}${statusText} — ${artistText}`;
}

const releaseQueryAgent = async (
  agentRequest: AgentRequest,
  today: SydneyDateContext,
): Promise<string> => {
  const prompt = `
You specialise in extracting search parameters for looking up music releases (albums, EPs and singles) by artists from the user query according to the structured output.

Today's date in Sydney, Australia is ${today.dateLong} (${today.dateIso}). Use it to resolve relative dates such as "this year", "last year", "recently" or "in the last 5 years".

For artists, add every artist or band name mentioned in the query into the output array, written as the user wrote it.

For releaseTypes: "singles" means ["Single"], "albums" means ["Album"], "EPs" means ["EP"]. If the user asks about releases, music or a discography without naming a type, leave it null.

For secondaryTypes, only set it when the user specifically asks for a kind of release such as live albums (["Live"]), compilations or greatest-hits collections (["Compilation"]), soundtracks (["Soundtrack"]) or remixes (["Remix"]). Every kind of release is included by default, so leave secondaryTypes null for ordinary requests like "all albums by X".

For excludedSecondaryTypes, set it when the user wants certain kinds of release left out: "albums but not live ones" means ["Live"], "no compilations" means ["Compilation"]. Otherwise leave it null.

For studioReleasesOnly, set it to true only when the user wants regular studio releases only, e.g. "studio albums only" or "just the original studio albums" — this leaves out live albums, compilations, remixes, soundtracks and other special releases. Otherwise set it to false.

For releaseStatuses, only set it when the user specifically asks about a kind of release that is normally hidden: bootlegs (["Bootleg"]), pseudo-releases such as translated or transliterated editions (["Pseudo-Release"]), withdrawn releases (["Withdrawn"]), expunged releases (["Expunged"]) or cancelled releases (["Cancelled"]). Bootleg, pseudo-release, withdrawn, expunged and cancelled releases are left out of results by default, so leave releaseStatuses null for ordinary requests like "all albums by X".

For includeAllStatuses, set it to true only if the user explicitly wants every kind of release, including bootlegs, pseudo-releases, withdrawn, expunged and cancelled ones, e.g. "everything, even bootlegs". Otherwise set it to false.

For releaseTitles, only add titles the user explicitly names (e.g. a question about when a particular album came out).

For releasedFrom and releasedTo, output partial ISO dates ("YYYY", "YYYY-MM" or "YYYY-MM-DD") using only as much precision as the user gave:
- "in 2004" means releasedFrom "2004" and releasedTo "2004".
- "since 2020" means releasedFrom "2020" and releasedTo null.
- "in the 90s" means releasedFrom "1990" and releasedTo "1999".
Leave either null if the query doesn't specify it.

By default only releases that have already come out are wanted, so releases dated after today (${today.dateIso}) are left out:
- If the user's year or month includes today, such as "this year", "in ${today.dateIso.slice(0, 4)}" or "this month", set releasedTo to today's full date (${today.dateIso}) instead of the end of the period, and keep releasedFrom at the precision the user gave: "in ${today.dateIso.slice(0, 4)}" means releasedFrom "${today.dateIso.slice(0, 4)}" and releasedTo "${today.dateIso}".
- If the user gives no end date, leave releasedTo null. The system automatically restricts results to releases that are already out. This includes "latest" and "most recent" requests.
- A date the user names that is in the future (e.g. "in 2027", "from March next year") is wanted as given, so don't cap it at today.
- If the user names a specific release title, the default doesn't apply, since the release they're asking about may not have come out yet: leave releasedTo null unless they gave an end date.
- Only when the user explicitly asks about releases that haven't come out yet (upcoming, announced or future releases) set includeUpcomingReleases to true. If they ask only about upcoming releases (e.g. "what albums are coming out soon"), also set releasedFrom to today's date (${today.dateIso}). If they want upcoming releases together with existing ones (e.g. "everything including upcoming"), leave releasedFrom as otherwise determined. In all other cases set includeUpcomingReleases to false.

For sortOrder: "latest", "newest" or "most recent" means "newest_first"; "first", "earliest" or "debut" means "oldest_first". Otherwise leave it null.

For limit: "the latest single" means 1, "the last 3 albums" means 3. If the user asks for "all" releases or gives no number, leave it null.
  `;

  const completion = await openaiClient.chat.completions.parse({
    model: EXTRACTION_MODEL,
    messages: [
      { role: "system", content: prompt },
      { role: "user", content: agentRequest.originalQuery },
    ],
    response_format: zodResponseFormat(
      releaseSearchSchema,
      "releaseSearchSchema",
    ),
  });

  const rawProps = completion.choices[0].message.parsed;

  console.log("release search props: ", rawProps);

  if (rawProps === null) {
    return `Could not parse user query to search props. Refusal message: ${completion.choices[0].message.refusal}`;
  }

  const props = normalizeReleaseSearchProps(rawProps, today.dateIso);

  // Resolve artist names to artists first, so a name with no match can be
  // reported as "artist not found" rather than as "no releases found" —
  // these are different situations, and many small acts won't be in the
  // database at all.
  let artistIds: string[] | null = null;
  const notes: string[] = [];

  if (props.artists) {
    const resolvedById = new Map<string, ArtistSummary>();
    const notFound: string[] = [];

    for (const artistName of props.artists) {
      const matches = await findArtistsByNameVariants(
        buildActNameSearchVariants(artistName),
      );
      if (matches.length === 0) {
        notFound.push(artistName);
      }
      for (const match of matches) {
        resolvedById.set(match.id, match);
      }
    }

    if (resolvedById.size === 0) {
      return `No artists found in the database matching: ${props.artists.join(", ")}.`;
    }

    artistIds = Array.from(resolvedById.keys());
    if (notFound.length > 0) {
      notes.push(
        `No artist matching "${notFound.join('", "')}" was found in the database.`,
      );
    }
  }

  const hasArtistOrTitle = artistIds !== null || props.releaseTitles !== null;
  const limit =
    props.limit ??
    (hasArtistOrTitle ? MAX_RESULTS : DEFAULT_LIMIT_WITHOUT_ARTIST_OR_TITLE);

  const whereClause = constructWhereClause(props, artistIds);

  // Releases with no known date can't meaningfully be the "latest" or
  // "earliest", so they're left out when the user asked for a specific
  // number in a specific order ("the latest 3 albums", "the first single").
  // Otherwise ("give me three albums", "all albums") they're as valid as any
  // other release, and are listed after the dated ones rather than dropped.
  const includeUndated = !(props.limit !== null && props.sortOrderSpecified);

  const releases = await getMusicReleasesBySuppliedWhereClause(whereClause, {
    limit,
    sortDirection: props.sortOrder === "newest_first" ? "desc" : "asc",
    includeUndated,
  });

  if (releases.length === 0) {
    return ["No releases found matching your criteria.", ...notes].join("\n");
  }

  const ordering =
    props.sortOrder === "newest_first" ? "newest first" : "oldest first";
  const filterNotes: string[] = [];
  if (props.studioReleasesOnly) {
    filterNotes.push(
      "studio releases only, with no live albums, compilations or other special releases",
    );
  }
  if (props.secondaryTypes) {
    filterNotes.push(`only ${props.secondaryTypes.join(", ")} releases`);
  }
  if (props.excludedSecondaryTypes) {
    filterNotes.push(
      `excluding ${props.excludedSecondaryTypes.join(", ")} releases`,
    );
  }
  if (props.releaseStatuses) {
    filterNotes.push(
      `releases with at least one ${props.releaseStatuses.join(" or ")} edition`,
    );
  }
  const header = `Matching releases (${[ordering, ...filterNotes].join("; ")}):`;
  return [
    header,
    ...releases.map((release) =>
      formatRelease(release, today.dateIso, props.releaseStatuses),
    ),
    ...notes,
  ].join("\n");
};

export const musicReleasesDatabaseSearchAgent = async (
  agentRequest: AgentRequest,
): Promise<AgentResponse> => {
  const today = getSydneyDateContext();
  const retrievedReleasesContext = await releaseQueryAgent(agentRequest, today);

  const systemPrompt = `You are a helpful assistant that answers questions about music releases (albums, EPs and singles) by artists, based on the provided context. Today's date in Sydney, Australia is ${today.dateLong} (${today.dateIso}). The context can be any of the following:
  - A list of matching releases, ordered as stated at the top of the list, each with its type, release date and artist.
  - A message stating that the user query could not be parsed to search props.
  - A message stating that no artists matching the query could be found.
  - A message stating that no releases could be found matching the criteria.
  A list or message may end with notes about artists that could not be found.

  If the context states the user query could not be parsed, just respond that "An error has occurred and we cannot fetch any music releases for you at this time."
  For all other contexts, answer using only the context. Never invent releases, dates or artists that are not in the context. If an artist or release could not be found, say so plainly — the data comes from MusicBrainz and may not cover every artist. A release date can be a year only when the exact date isn't known. Releases marked UPCOMING — not yet released have a release date in the future: always make clear in your answer that such a release has not come out yet, using future-tense wording such as "is due out on" or "is scheduled for release on", and never say it "was released" or "came out". If the list mixes released and upcoming releases, keep them clearly distinct. Secondary types such as Live or Compilation are shown in brackets after the release type. Lists include every kind of release, live albums and compilations among them, unless the user asked for specific types, so point out a release's secondary type where it helps (for example when they asked for albums and a live album appears). The list header states any filters that were applied, such as studio releases only or certain types excluded. When several artists share a name they are told apart by the country in brackets; mention that if it matters for the answer. Bootleg, pseudo-release, withdrawn, expunged and cancelled releases are left out of lists by default, so one only appears if the user asked for it or named it. A status in square brackets after the date, such as [Bootleg] or [Cancelled], means the release is only known in that unofficial or discontinued form: say so when you mention it, and note that a [Cancelled] release was planned but never came out. A label such as [has Bootleg edition] means the release also has other editions but at least one of them has that status: describe it that way, and don't call the release a bootleg as a whole.
  `;

  return {
    streamResult: streamText({
      model: openai(ANSWER_MODEL),
      system: systemPrompt,
      prompt: `Context: ${retrievedReleasesContext}\n\nUser Query: ${agentRequest.originalQuery}`,
    }),
    sources: [
      {
        title: "Music release information provided by MusicBrainz",
        url: "https://musicbrainz.org/",
      },
    ],
  };
};
