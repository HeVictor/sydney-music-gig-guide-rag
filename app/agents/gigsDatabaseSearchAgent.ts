import { z } from "zod";
import { Prisma } from "@prisma/client";
import { zodResponseFormat } from "openai/helpers/zod";
import { add } from "date-fns";
import { openaiClient } from "../libs/openai";
import { buildActNameSearchVariants } from "../libs/utils/actNameVariants";
import { getSydneyDateContext } from "../libs/utils/sydneyDateContext";
import { Gig } from "../types/gigTypes";
import { getGigsBySuppliedWhereClause } from "../libs/database/insertGigs";
import { AgentRequest, AgentResponse } from "./types";
import { streamText } from "ai";
import { openai } from "@ai-sdk/openai";

const futureBoundSchema = z.object({
  amount: z.number(),
  unit: z.enum(["hours", "days", "weeks", "months", "years"]),
});

type FutureBound = z.infer<typeof futureBoundSchema>;

const DEFAULT_FUTURE_BOUND: FutureBound = {
  amount: 3,
  unit: "months",
};

const DEFAULT_LIMIT = 10;

// This schema describes exactly what the LLM must output — no Dates, no
// .transform(), no .default() acting as an effect. Zod v4's JSON Schema
// generation (used internally by zodResponseFormat) throws on any of those,
// since they change the output type in a way a static JSON Schema can't
// express. All normalization into the shape the rest of the app wants
// happens afterward, in normalizeSqlProps below — not in this schema.
const sqlSchema = z.object({
  gigDateTimeFrom: z.iso
    .datetime()
    .optional()
    .nullable()
    .describe("Earliest time when a gig can start, as a UTC ISO 8601 string"),
  gigDateTimeTo: z.iso
    .datetime()
    .optional()
    .nullable()
    .describe("Latest time a gig can start, as a UTC ISO 8601 string"),
  venues: z
    .array(z.string())
    .nullable()
    .describe(
      "Names of venues for the gig — matches a gig at any of the supplied venues",
    ),
  acts: z
    .array(z.string())
    .nullable()
    .describe("Names for acts as part of the gig"),
  isFree: z.boolean().optional().nullable().describe("Whether the gig is free"),
  limit: z
    .number()
    .optional()
    .nullable()
    .describe("The number of gigs to fetch matching the criteria"),
  futureBound: futureBoundSchema
    .optional()
    .nullable()
    .describe(
      "The period of time added to gigDateTimeFrom to form a range when a gig can start - only applicable when gigDateTimeFrom is set but gigDateTimeTo is not set",
    ),
});

// Raw shape as returned directly by OpenAI — dates are still strings,
// nothing has been defaulted yet.
type RawSqlProps = z.infer<typeof sqlSchema>;

// Normalized shape the rest of the app actually works with — real Dates,
// all optional fields resolved to a concrete value. This is built by hand
// in normalizeSqlProps rather than via Zod transforms/defaults, precisely
// so sqlSchema itself stays JSON-Schema-representable for the LLM call.
type SqlProps = {
  gigDateTimeFrom: Date | null;
  gigDateTimeTo: Date | null;
  venues: string[] | null;
  acts: string[] | null;
  isFree: boolean | null;
  limit: number;
  futureBound: FutureBound;
};

function normalizeSqlProps(raw: RawSqlProps): SqlProps {
  return {
    gigDateTimeFrom: raw.gigDateTimeFrom ? new Date(raw.gigDateTimeFrom) : null,
    gigDateTimeTo: raw.gigDateTimeTo ? new Date(raw.gigDateTimeTo) : null,
    venues: raw.venues ?? null,
    acts: raw.acts ?? null,
    isFree: raw.isFree ?? null,
    limit: raw.limit ?? DEFAULT_LIMIT,
    futureBound: raw.futureBound ?? DEFAULT_FUTURE_BOUND,
  };
}

/** End of the search range when only a start was given: the start plus the
 *  future bound (e.g. start + 3 months) */
const resolveParsedFutureBound = (
  futureBound: FutureBound,
  from: Date,
): Date => {
  return add(from, { [futureBound.unit]: futureBound.amount });
};

const constructWhereClause = (sqlProps: SqlProps): Prisma.GigWhereInput => {
  const whereClause: Prisma.GigWhereInput = {};

  const now = new Date();

  if (sqlProps.gigDateTimeFrom || sqlProps.gigDateTimeTo) {
    const from = sqlProps.gigDateTimeFrom ?? now;
    const to =
      sqlProps.gigDateTimeTo ??
      resolveParsedFutureBound(sqlProps.futureBound, from);

    whereClause.gigDatetime = { gte: from, lte: to };
  } else {
    // No date or time range in the query: only upcoming gigs, with no upper
    // bound. This is the single place the "assume the future" default lives —
    // the prompt tells the model to leave both bounds null in this case,
    // rather than also asking it to fill in "now" itself.
    whereClause.gigDatetime = { gte: now };
  }

  if (sqlProps.venues && sqlProps.venues.length) {
    // Partial match per venue name, and matches if the gig is at any of the
    // supplied venues — same "any of N, substring not exact" approach as
    // acts below. This adds a top-level OR to the where clause; if another
    // top-level OR condition is ever needed alongside this, they'll need to
    // be merged into one OR array rather than each overwriting the other.
    whereClause.OR = sqlProps.venues.map((venueName) => ({
      venue: { contains: venueName.trim() },
    }));
  }

  if (sqlProps.acts && sqlProps.acts.length) {
    // Partial match per act name (and per &/and spelling variant), rather
    // than requiring an exact string match — e.g. a user-supplied "Georgia"
    // should match a stored actName of "Georgia Mulligan", and "Belle and
    // Sebastian" should match a stored "Belle & Sebastian". MySQL's default
    // collation is already case-insensitive, so no explicit `mode` is
    // needed (and Prisma's `mode: "insensitive"` filter isn't supported on
    // the mysql connector anyway — it only works on Postgres/MongoDB).
    whereClause.acts = {
      some: {
        OR: sqlProps.acts.flatMap((actName) =>
          buildActNameSearchVariants(actName).map((variant) => ({
            actName: { contains: variant },
          })),
        ),
      },
    };
  }

  if (sqlProps.isFree !== null && sqlProps.isFree !== undefined) {
    whereClause.isFree = sqlProps.isFree;
  }

  return whereClause;
};

/** Builds the "who's playing" portion of a gig's entry — the one piece that
 *  branches depending on whether the gig has a single headliner or is a
 *  themed night with no headliner distinction. Returns null for a gig whose
 *  eventTitle/mainAct combination doesn't match either expected shape, so
 *  the caller can skip it from the output rather than guess. */
function formatActs(gig: Gig): string | null {
  if (gig.eventTitle === null && gig.mainAct !== null) {
    // Ordinary headliner + support gig.
    return gig.supportingActs.length > 0
      ? `${gig.mainAct}, with support from ${gig.supportingActs.join(", ")}`
      : gig.mainAct;
  }

  if (gig.eventTitle !== null && gig.mainAct === null) {
    // Themed night — no headliner distinction, every act listed together.
    return gig.lineup.length > 0
      ? `${gig.eventTitle}: ${gig.lineup.join(", ")}`
      : gig.eventTitle;
  }

  // Neither expected shape — both null or both set. This shouldn't happen
  // given how eventTitle/mainAct are set upstream, so log it as a data bug
  // rather than silently guessing at how to display it.
  console.error(
    `Gig ${gig.id} has an unexpected eventTitle/mainAct combination — eventTitle: ${gig.eventTitle}, mainAct: ${gig.mainAct}`,
  );
  return null;
}

/** Formats a single Gig as one top-level bullet with indented detail lines
 *  underneath, e.g.:
 *
 *  - **Friday 14 August 2026, 6:00pm — Heaps Normal Health Club**
 *    - Joe Visser, with support from Georgia Mulligan
 *    - Free entry
 *    - More info: https://example.com
 *
 *  Returns null (and logs, via formatActs) for a gig with an unexpected
 *  eventTitle/mainAct combination, so it can be skipped from the output.
 */
function formatGig(gig: Gig): string | null {
  const actsLine = formatActs(gig);
  if (actsLine === null) {
    return null;
  }

  const heading = `**${gig.dayOfWeek} ${gig.date}, ${gig.time} — ${gig.venue}**`;

  const details: string[] = [actsLine];

  if (gig.isFree) {
    details.push("Free entry");
  }
  if (gig.moreInfoUrl) {
    details.push(`More info: ${gig.moreInfoUrl}`);
  }

  const detailLines = details.map((line) => `  - ${line}`).join("\n");
  return `- ${heading}\n${detailLines}`;
}

/** Formats an array of Gig objects into a single string ready to drop
 *  straight into a bullet list, one
 *  top-level bullet per gig with its details as nested bullets underneath.
 *  Gigs with an unexpected eventTitle/mainAct combination are skipped
 *  (and logged as errors via formatActs) rather than shown malformed. */
function formatGigsAsBulletList(gigs: Gig[]): string {
  return gigs
    .map(formatGig)
    .filter((line): line is string => line !== null)
    .join("\n");
}

const databaseQueryAgent = async (
  agentRequest: AgentRequest,
): Promise<string> => {
  const now = getSydneyDateContext();

  const prompt = `
You specialise in extracting search parameters for looking up gigs in Sydney from the user query according to the structure output.

Unless the user specifically mentions a timezone or location in their query, ALWAYS assume that dates and times mentioned in their queries to be in the Sydney timezone.

The current date and time in Sydney is ${now.dateLong}, ${now.time} ${now.zoneAbbreviation} (${now.utcOffset}). In UTC that is ${now.nowUtcIso}. Use this to resolve relative expressions such as "tonight", "tomorrow", "this weekend" or "next month".

Unless the user explicitly asks about gigs that have already happened, assume they want upcoming gigs:
- If the query doesn't mention any date or time range, leave both "gigDateTimeFrom" and "gigDateTimeTo" null. The system automatically restricts results to upcoming gigs in that case.
- If the user's range has already started (e.g. "tonight", "this weekend", "this week", "this month"), set "gigDateTimeFrom" to the current time (${now.nowUtcIso}) rather than the start of that period.
- Only use a "gigDateTimeFrom" in the past when the user explicitly asks about gigs that already happened.

For extracting the "gigDateTimeFrom" and "gigDateTimeTo" range from the query, output ISO 8601 datetime strings in UTC (ending in "Z"), correctly converted from the Sydney/AEST or AEDT time the user means — remember Sydney observes daylight saving, so the UTC offset is +10:00 in AEST (winter) and +11:00 in AEDT (summer).
Leave either as null if the query does not specify that end of the range.

If the user is asking for gigs on a certain date without specifying an upper bound on the start time, ensure "gigDateTimeTo" is set to no later than 11:59PM in AEST/AEDT.

For acts, add any acts mentioned in the query into the output array.

For venues, add any venue names mentioned into the output array — a query can mention more than one venue.
  `;

  const completion = await openaiClient.chat.completions.parse({
    model: "gpt-5.6-luna",
    messages: [
      {
        role: "system",
        content: prompt,
      },
      { role: "user", content: agentRequest.originalQuery },
    ],
    response_format: zodResponseFormat(sqlSchema, "sqlSchema"),
  });

  const rawSqlProps = completion.choices[0].message.parsed;

  console.log("sqlProps: ", rawSqlProps);

  if (rawSqlProps === null) {
    return `Could not parse user query to SQL props. Refusal message: ${completion.choices[0].message.refusal}`;
  }

  const sqlProps = normalizeSqlProps(rawSqlProps);

  const whereClause = constructWhereClause(sqlProps);

  const gigs = await getGigsBySuppliedWhereClause(whereClause, sqlProps.limit);

  if (gigs.length === 0) {
    return "No gigs found matching your criteria.";
  }

  return formatGigsAsBulletList(gigs);
};

export const gigsDatabaseSearchAgent = async (
  agentRequest: AgentRequest,
): Promise<AgentResponse> => {
  const retrievedGigsContext = await databaseQueryAgent(agentRequest);

  const systemPrompt = `You are a helpful assistant that answers questions about music gigs in Sydney based on the provided context. The context can be any of the following:
  - A bullet list of matching gigs with all of their information.
  - A message stating that the user query could not be parsed to SQL props.
  - A message stating no gigs could be found matching your criteria. 
  
  If the context states the user query could not be parsed, just respond that "An error has occurred and we cannot fetch any gigs for you at this time."
  For all other contexts just use it to answer the user's question.
  `;

  return {
    streamResult: streamText({
      model: openai("gpt-4o"),
      system: systemPrompt,
      prompt: `Context: ${retrievedGigsContext}\n\nUser Query: ${agentRequest.originalQuery}`,
    }),
    sources: [
      {
        title: "Sydney live music information provided by Sydney Music",
        url: "https://sydneymusic.net/",
      },
    ],
  };
};
