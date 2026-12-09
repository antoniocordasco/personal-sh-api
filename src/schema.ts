import { GraphQLError } from 'graphql';

import type { AuthUser } from './auth.js';
import { config } from './config.js';
import { prisma } from './db.js';
import {
  Prisma,
  type ClothingStyle,
  type DailySuggestion,
  type Occasion,
  type Sex,
  type User,
  type Weekday,
} from './generated/prisma/client.js';
import {
  generateOutfits,
  OLLAMA_MODEL,
  SuggestionsUnavailableError,
  type Outfit,
} from './suggestions.js';
import { ForecastUnavailableError, getTodayForecast, type Forecast } from './weather.js';

export type Context = {
  user: AuthUser | null;
};

export const typeDefs = /* GraphQL */ `
  type Query {
    hello(name: String): String!
    serverTime: String!
    "The logged-in user (created in the database on first call). Requires a valid Auth0 access token."
    me: User!
    """
    Today's weather forecast for a place (the phone's location). "Today" is in the place's own
    time zone. Coordinates are rounded to about 1 km and not stored. Requires login.
    Weather data by Open-Meteo.com (CC BY 4.0).
    """
    todayForecast(latitude: Float!, longitude: Float!): Forecast!
    """
    Today's outfit suggestions, for the weather at a place (the phone's location) and the day's
    occasion. The first call each day starts writing them and returns PENDING: call again every few
    seconds until the status changes. Requires login.
    """
    todaySuggestions(latitude: Float!, longitude: Float!): TodaySuggestions!
  }

  enum SuggestionStatus {
    "Today is a day off in the user's schedule: no suggestions"
    OFF
    "Being written (takes a minute or two): ask again shortly"
    PENDING
    READY
    "Writing them failed; asking again later retries"
    FAILED
  }

  type TodaySuggestions {
    "The day, YYYY-MM-DD in the place's time zone"
    date: String!
    status: SuggestionStatus!
    "What today is for; null on a day off"
    occasion: Occasion
    "Empty unless the status is READY"
    outfits: [Outfit!]!
  }

  type Outfit {
    title: String!
    top: String!
    "Trousers, a skirt, or a dress"
    bottom: String!
    footwear: String!
    "Coat or jacket, or None"
    outerwear: String!
    "Accessories such as an umbrella or sunglasses, or None"
    extras: String!
    "Why it suits the day"
    reason: String!
  }

  type Mutation {
    "Saves the logged-in user's profile. Fields left out are unchanged; null clears a field."
    updateProfile(input: ProfileInput!): User!
    "Saves the profile answers from onboarding (any subset, or none if skipped) and marks onboarding as done."
    completeOnboarding(input: ProfileInput!): User!
  }

  "Today's forecast, summarised for the whole day"
  type Forecast {
    "The day it's for, YYYY-MM-DD in the place's time zone"
    date: String!
    "IANA time zone, e.g. Europe/London"
    timezone: String!
    "WMO weather code"
    weatherCode: Int!
    "The weather code in words, e.g. Light rain"
    conditions: String!
    temperatureMinC: Float!
    temperatureMaxC: Float!
    feelsLikeMinC: Float!
    feelsLikeMaxC: Float!
    "Highest chance of rain or snow during the day, 0–100 (null where it isn't forecast)"
    precipitationChance: Int
    precipitationMm: Float!
    windSpeedMaxKmh: Float!
    "null where it isn't forecast"
    uvIndexMax: Float
  }

  enum Sex {
    FEMALE
    MALE
    OTHER
  }

  enum ClothingStyle {
    CASUAL
    SMART_CASUAL
    FORMAL
    STREETWEAR
    SPORTY
    MINIMALIST
    CLASSIC
    BOHEMIAN
    VINTAGE
  }

  enum Occasion {
    WORK
    LEISURE
  }

  "The occasion for each day of the week. null = day off (no suggestions that day)."
  type Schedule {
    monday: Occasion
    tuesday: Occasion
    wednesday: Occasion
    thursday: Occasion
    friday: Occasion
    saturday: Occasion
    sunday: Occasion
  }

  "Days left out are unchanged; null switches a day off."
  input ScheduleInput {
    monday: Occasion
    tuesday: Occasion
    wednesday: Occasion
    thursday: Occasion
    friday: Occasion
    saturday: Occasion
    sunday: Occasion
  }

  input ProfileInput {
    "Replaces the whole list; send [] (or null) to clear it"
    styles: [ClothingStyle!]
    sex: Sex
    "Height in centimetres (50–250)"
    heightCm: Int
    "Weight in kilograms (20–300)"
    weightKg: Float
    "Date of birth as YYYY-MM-DD (the user must be 13–120 years old)"
    dateOfBirth: String
    "The occasion for each day of the week"
    schedule: ScheduleInput
  }

  type User {
    "Database id"
    id: ID!
    "Auth0 user id (the token's sub claim)"
    auth0Id: String!
    email: String
    name: String
    "ISO timestamp of when the user first called the API"
    createdAt: String!
    styles: [ClothingStyle!]!
    sex: Sex
    heightCm: Int
    weightKg: Float
    "Date of birth as YYYY-MM-DD"
    dateOfBirth: String
    "The occasion for each day of the week (new users: weekdays work, weekend leisure)"
    schedule: Schedule!
    "False until the user finishes or skips onboarding"
    onboarded: Boolean!
  }
`;

type ProfileInput = {
  styles?: ClothingStyle[] | null;
  sex?: Sex | null;
  heightCm?: number | null;
  weightKg?: number | null;
  dateOfBirth?: string | null;
  schedule?: ScheduleInput | null;
};

// GraphQL's day names, Monday first, and the database's Weekday value for each.
const WEEKDAYS = {
  monday: 'MONDAY',
  tuesday: 'TUESDAY',
  wednesday: 'WEDNESDAY',
  thursday: 'THURSDAY',
  friday: 'FRIDAY',
  saturday: 'SATURDAY',
  sunday: 'SUNDAY',
} as const satisfies Record<string, Weekday>;
type DayName = keyof typeof WEEKDAYS;
type ScheduleInput = Partial<Record<DayName, Occasion | null>>;
const DAYS = Object.entries(WEEKDAYS) as [DayName, Weekday][];

// New users' week (the migration gave existing users the same): weekdays = work, weekend = leisure.
const DEFAULT_SCHEDULE: Record<DayName, Occasion | null> = {
  monday: 'WORK',
  tuesday: 'WORK',
  wednesday: 'WORK',
  thursday: 'WORK',
  friday: 'WORK',
  saturday: 'LEISURE',
  sunday: 'LEISURE',
};

/** The 7 schedule_days rows a new user starts with. */
const defaultScheduleRows = () =>
  DAYS.map(([day, weekday]) => ({ weekday, occasion: DEFAULT_SCHEDULE[day] }));

/**
 * A nested write that saves the days that were sent (days left out are unchanged).
 * Upsert rather than update, so a missing row is created instead of failing.
 */
function scheduleWrite(schedule: ScheduleInput | null | undefined, userId: number) {
  if (!schedule) return undefined;
  const upsert = DAYS.filter(([day]) => schedule[day] !== undefined).map(([day, weekday]) => {
    const occasion = schedule[day] ?? null;
    return {
      where: { userId_weekday: { userId, weekday } },
      create: { weekday, occasion },
      update: { occasion },
    };
  });
  return upsert.length > 0 ? { upsert } : undefined;
}

// Allowed ranges for the numeric profile fields (inclusive).
const PROFILE_LIMITS = {
  heightCm: { min: 50, max: 250, label: 'Height' },
  weightKg: { min: 20, max: 300, label: 'Weight' },
} as const;

// Allowed age range, checked against the date of birth.
const MIN_AGE = 13;
const MAX_AGE = 120;

function badInput(message: string, field: string): GraphQLError {
  return new GraphQLError(message, { extensions: { code: 'BAD_USER_INPUT', field } });
}

/** Parses a strict YYYY-MM-DD calendar date as midnight UTC, or returns null if it isn't one. */
function parseIsoDate(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const [year, month, day] = match.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  // reject dates that rolled over, e.g. 2001-02-30 → 2001-03-02
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? date : null;
}

/** Whole years between a date of birth and today (both as UTC calendar dates). */
function ageOn(dateOfBirth: Date, today: Date): number {
  const age = today.getUTCFullYear() - dateOfBirth.getUTCFullYear();
  const birthdayPassed =
    today.getUTCMonth() > dateOfBirth.getUTCMonth() ||
    (today.getUTCMonth() === dateOfBirth.getUTCMonth() &&
      today.getUTCDate() >= dateOfBirth.getUTCDate());
  return birthdayPassed ? age : age - 1;
}

/** Turns a YYYY-MM-DD string from the client into a Date, or throws BAD_USER_INPUT. */
function parseDateOfBirth(value: string): Date {
  const date = parseIsoDate(value);
  if (!date) throw badInput('Date of birth must be a valid date (YYYY-MM-DD)', 'dateOfBirth');
  const age = ageOn(date, new Date());
  if (age < MIN_AGE || age > MAX_AGE) {
    throw badInput(`You must be between ${MIN_AGE} and ${MAX_AGE} years old`, 'dateOfBirth');
  }
  return date;
}

/**
 * Turns profile input into Prisma update data for the user `userId`.
 * undefined = leave unchanged, null = clear (a list can't be null, so it becomes []).
 */
function profileData(input: ProfileInput, userId: number) {
  const { styles, sex, heightCm, weightKg, dateOfBirth, schedule } = input;
  return {
    styles: styles === undefined ? undefined : [...new Set(styles ?? [])],
    sex,
    heightCm,
    weightKg,
    dateOfBirth: dateOfBirth == null ? dateOfBirth : parseDateOfBirth(dateOfBirth),
    scheduleDays: scheduleWrite(schedule, userId),
  };
}

/** Throws a BAD_USER_INPUT error if a field is outside its allowed range or not a valid date. */
function validateProfile(input: ProfileInput): void {
  for (const [field, { min, max, label }] of Object.entries(PROFILE_LIMITS)) {
    const value = input[field as keyof typeof PROFILE_LIMITS];
    if (value == null) continue; // not sent, or being cleared
    if (!Number.isFinite(value) || value < min || value > max) {
      throw badInput(`${label} must be between ${min} and ${max}`, field);
    }
  }
  if (input.dateOfBirth != null) parseDateOfBirth(input.dateOfBirth);
}

/** Throws BAD_USER_INPUT unless the coordinates are a real place. */
function validateCoordinates(latitude: number, longitude: number): void {
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
    throw badInput('Latitude must be between -90 and 90', 'latitude');
  }
  if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    throw badInput('Longitude must be between -180 and 180', 'longitude');
  }
}

/** Today's forecast, or a FORECAST_UNAVAILABLE error. */
async function forecastOrThrow(latitude: number, longitude: number): Promise<Forecast> {
  try {
    return await getTodayForecast(latitude, longitude);
  } catch (e) {
    if (!(e instanceof ForecastUnavailableError)) throw e;
    console.warn(`  ! ${e.message}`);
    throw new GraphQLError('The weather forecast is unavailable right now', {
      extensions: { code: 'FORECAST_UNAVAILABLE' },
    });
  }
}

function requireUser(ctx: Context): AuthUser {
  if (!ctx.user) {
    console.log('  ✗ rejected: not logged in');
    throw new GraphQLError('You must be logged in', {
      extensions: { code: 'UNAUTHENTICATED', http: { status: 401 } },
    });
  }
  return ctx.user;
}

// Access tokens for a custom API don't carry email/name, so ask Auth0's /userinfo endpoint
// (works because the app requests the "openid profile email" scopes).
async function fetchAuth0Profile(token: string): Promise<{ email?: string; name?: string }> {
  const res = await fetch(`https://${config.auth0Domain}/userinfo`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    console.warn(`  ! /userinfo returned ${res.status}`);
    return {};
  }
  return (await res.json()) as { email?: string; name?: string };
}

// How long the email/name copied from Auth0 are trusted before being refreshed.
const PROFILE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function isStale(user: User): boolean {
  return !user.email || Date.now() - user.updatedAt.getTime() > PROFILE_MAX_AGE_MS;
}

/**
 * Finds the user's row, creating it (with their Auth0 profile) the first time they call the API.
 * Auth0 is the source of truth for email/name; our copy is refreshed when it's over a day old.
 */
async function getOrCreateUser(auth: AuthUser): Promise<User> {
  const existing = await prisma.user.findUnique({ where: { auth0Id: auth.sub } });

  if (existing) {
    if (!isStale(existing)) return existing;

    const profile = await fetchAuth0Profile(auth.token);
    if (!profile.email && !profile.name) return existing; // Auth0 unreachable — keep what we have

    const refreshed = await prisma.user.update({
      where: { id: existing.id },
      // always write, so updatedAt moves forward even when nothing changed
      data: { email: profile.email ?? existing.email, name: profile.name ?? existing.name },
    });
    console.log(`  ↻ refreshed profile for user #${refreshed.id}`);
    return refreshed;
  }

  const profile = await fetchAuth0Profile(auth.token);
  let created: User;
  try {
    created = await prisma.user.create({
      data: {
        auth0Id: auth.sub,
        email: profile.email ?? null,
        name: profile.name ?? null,
        scheduleDays: { create: defaultScheduleRows() },
      },
    });
  } catch (e) {
    // two simultaneous first requests: the other one created the row, so use theirs.
    // (Prisma's upsert doesn't prevent this: with a nested create it isn't a single statement.)
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
      return prisma.user.findUniqueOrThrow({ where: { auth0Id: auth.sub } });
    }
    throw e;
  }
  console.log(`  + created user #${created.id} for ${auth.sub}`);
  return created;
}

// A day's suggestions are written again if the last try failed this long ago, or if they're
// still PENDING after this long (e.g. the server restarted while writing them).
const RETRY_FAILED_AFTER_MS = 10 * 60 * 1000;
const PENDING_TIMEOUT_MS = 20 * 60 * 1000;

/** The day of the week of a YYYY-MM-DD date. */
function weekdayOf(isoDate: string): Weekday {
  const sundayFirst = [7, 1, 2, 3, 4, 5, 6][new Date(`${isoDate}T00:00:00Z`).getUTCDay()];
  return DAYS[sundayFirst - 1][1];
}

/** The occasion for a day of the week (null = day off), falling back to the default schedule. */
async function occasionOn(userId: number, weekday: Weekday): Promise<Occasion | null> {
  const row = await prisma.scheduleDay.findUnique({
    where: { userId_weekday: { userId, weekday } },
  });
  if (row) return row.occasion;
  const day = DAYS.find(([, w]) => w === weekday)![0];
  return DEFAULT_SCHEDULE[day];
}

type TodaySuggestionsResult = {
  date: string;
  status: 'OFF' | 'PENDING' | 'READY' | 'FAILED';
  occasion: Occasion | null;
  outfits: Outfit[];
};

function toResult(row: DailySuggestion, date: string): TodaySuggestionsResult {
  return {
    date,
    status: row.status,
    occasion: row.occasion,
    outfits: row.status === 'READY' ? (row.outfits as Outfit[]) : [],
  };
}

/** Whether a saved row should be written again rather than returned as it is. */
function needsRewrite(row: DailySuggestion, occasion: Occasion): boolean {
  const age = Date.now() - row.updatedAt.getTime();
  if (row.occasion !== occasion) return true; // the user changed today's occasion
  if (row.status === 'FAILED') return age > RETRY_FAILED_AFTER_MS;
  if (row.status === 'PENDING') return age > PENDING_TIMEOUT_MS;
  return false;
}

/**
 * Today's suggestions for a user: the saved ones, or a PENDING result while they're written in
 * the background. Only one request starts the writing, even if several arrive at once.
 */
async function todaySuggestions(user: User, forecast: Forecast): Promise<TodaySuggestionsResult> {
  const date = forecast.date;
  const occasion = await occasionOn(user.id, weekdayOf(date));
  if (!occasion) return { date, status: 'OFF', occasion: null, outfits: [] };

  const key = { userId_date: { userId: user.id, date: new Date(`${date}T00:00:00Z`) } };
  const existing = await prisma.dailySuggestion.findUnique({ where: key });

  if (existing && !needsRewrite(existing, occasion)) return toResult(existing, date);

  if (existing) {
    // claim the row only if nobody else has touched it since we read it
    const claimed = await prisma.dailySuggestion.updateMany({
      where: { userId: user.id, date: key.userId_date.date, updatedAt: existing.updatedAt },
      data: { status: 'PENDING', occasion, outfits: Prisma.DbNull, error: null },
    });
    if (claimed.count === 0) {
      return toResult((await prisma.dailySuggestion.findUnique({ where: key }))!, date);
    }
  } else {
    try {
      await prisma.dailySuggestion.create({
        data: { userId: user.id, date: key.userId_date.date, occasion },
      });
    } catch (e) {
      // another request created it first: return theirs
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        return toResult((await prisma.dailySuggestion.findUnique({ where: key }))!, date);
      }
      throw e;
    }
  }

  console.log(`  … writing ${date} suggestions for user #${user.id}`);
  void writeSuggestions(user, forecast, occasion, key);
  return { date, status: 'PENDING', occasion, outfits: [] };
}

/** Runs in the background: asks the model for outfits and saves the result. */
async function writeSuggestions(
  user: User,
  forecast: Forecast,
  occasion: Occasion,
  key: { userId_date: { userId: number; date: Date } },
): Promise<void> {
  const profile = {
    sex: user.sex,
    age: user.dateOfBirth ? ageOn(user.dateOfBirth, new Date()) : null,
    heightCm: user.heightCm,
    weightKg: user.weightKg,
    styles: user.styles,
  };
  try {
    const outfits = await generateOutfits(occasion, forecast, profile);
    // only if the row is still waiting for these (the occasion may have changed meanwhile)
    await prisma.dailySuggestion.updateMany({
      where: { ...key.userId_date, occasion, status: 'PENDING' },
      data: { status: 'READY', outfits, model: OLLAMA_MODEL, error: null },
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (!(e instanceof SuggestionsUnavailableError)) console.error(e);
    console.warn(`  ! suggestions for user #${user.id} failed: ${message}`);
    await prisma.dailySuggestion
      .updateMany({
        where: { ...key.userId_date, occasion, status: 'PENDING' },
        data: { status: 'FAILED', error: message.slice(0, 1000) },
      })
      .catch((err: unknown) => console.error('  ! could not save the failure', err));
  }
}

export const resolvers = {
  Query: {
    hello: (_parent: unknown, args: { name?: string | null }) =>
      `Hello ${args.name ?? 'world'} from personal-sh-api!`,
    serverTime: () => new Date().toISOString(),

    me: async (_parent: unknown, _args: unknown, ctx: Context) => {
      const auth = requireUser(ctx);
      console.log(`  → me query for ${auth.sub}`);

      const user = await getOrCreateUser(auth);
      console.log(
        `  ✓ returning user #${user.id} (${user.email ?? user.name ?? 'no profile info'})`,
      );
      return user;
    },

    todayForecast: async (
      _parent: unknown,
      args: { latitude: number; longitude: number },
      ctx: Context,
    ) => {
      const auth = requireUser(ctx); // keeps this from being a free public proxy to Open-Meteo
      validateCoordinates(args.latitude, args.longitude);
      console.log(`  → todayForecast for ${auth.sub}`);
      return forecastOrThrow(args.latitude, args.longitude);
    },

    todaySuggestions: async (
      _parent: unknown,
      args: { latitude: number; longitude: number },
      ctx: Context,
    ) => {
      const auth = requireUser(ctx);
      validateCoordinates(args.latitude, args.longitude);
      console.log(`  → todaySuggestions for ${auth.sub}`);
      const forecast = await forecastOrThrow(args.latitude, args.longitude);
      const user = await getOrCreateUser(auth);
      return todaySuggestions(user, forecast);
    },
  },

  Mutation: {
    updateProfile: async (_parent: unknown, args: { input: ProfileInput }, ctx: Context) => {
      const auth = requireUser(ctx);
      console.log(`  → updateProfile for ${auth.sub}`);
      validateProfile(args.input);

      // make sure the row exists (e.g. the very first request is a save)
      const user = await getOrCreateUser(auth);
      const updated = await prisma.user.update({
        where: { id: user.id },
        data: profileData(args.input, user.id),
      });
      console.log(`  ✓ profile saved for user #${updated.id}`);
      return updated;
    },

    completeOnboarding: async (_parent: unknown, args: { input: ProfileInput }, ctx: Context) => {
      const auth = requireUser(ctx);
      console.log(`  → completeOnboarding for ${auth.sub}`);
      validateProfile(args.input);

      const user = await getOrCreateUser(auth);
      const updated = await prisma.user.update({
        where: { id: user.id },
        // keep the original date if onboarding is somehow completed twice
        data: { ...profileData(args.input, user.id), onboardedAt: user.onboardedAt ?? new Date() },
      });
      console.log(`  ✓ onboarding completed for user #${updated.id}`);
      return updated;
    },
  },

  User: {
    createdAt: (user: User) => user.createdAt.toISOString(),
    // stored as a DATE, which Prisma returns as midnight UTC
    dateOfBirth: (user: User) => user.dateOfBirth?.toISOString().slice(0, 10) ?? null,
    onboarded: (user: User) => user.onboardedAt !== null,
    schedule: async (user: User) => {
      const rows = await prisma.scheduleDay.findMany({ where: { userId: user.id } });
      const saved = new Map(rows.map((row) => [row.weekday, row.occasion]));
      // every user should have all 7 rows; fall back to the default for any that are missing
      return Object.fromEntries(
        DAYS.map(([day, weekday]) => [
          day,
          saved.has(weekday) ? saved.get(weekday) : DEFAULT_SCHEDULE[day],
        ]),
      );
    },
  },
};
