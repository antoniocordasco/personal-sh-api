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
import type { Outfit } from './suggestions.js';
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
    Today's outfit suggestions. They're written by a job at 00:01 (server time, UK) for the weather
    at the user's last known location (see updateLocation) and the day's occasion. Requires login.
    """
    todaySuggestions: TodaySuggestions!
  }

  enum SuggestionStatus {
    "Today is a day off in the user's schedule: no suggestions"
    OFF
    "None for today: the user had no known location when the job ran (or joined after it)"
    NONE
    "The job is writing them right now (about 1½ minutes per user)"
    PENDING
    READY
    "Writing them failed"
    FAILED
  }

  type TodaySuggestions {
    "The day, YYYY-MM-DD (server time, UK)"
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
    """
    Saves the phone's location, rounded to about 10 km. Only the latest is kept; the 00:01 job
    uses it for the next day's weather. Returns true.
    """
    updateLocation(latitude: Float!, longitude: Float!): Boolean!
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
export function ageOn(dateOfBirth: Date, today: Date): number {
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

/** Today's date, YYYY-MM-DD, in the server's time zone (TZ, Europe/London in docker-compose). */
export function todayLocal(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** A YYYY-MM-DD date as Prisma stores a DATE column (midnight UTC). */
export const dateColumn = (isoDate: string) => new Date(`${isoDate}T00:00:00Z`);

/** The day of the week of a YYYY-MM-DD date. */
export function weekdayOf(isoDate: string): Weekday {
  const mondayFirst = (dateColumn(isoDate).getUTCDay() + 6) % 7;
  return DAYS[mondayFirst][1];
}

/** The occasion for a day of the week (null = day off), falling back to the default schedule. */
export async function occasionOn(userId: number, weekday: Weekday): Promise<Occasion | null> {
  const row = await prisma.scheduleDay.findUnique({
    where: { userId_weekday: { userId, weekday } },
  });
  if (row) return row.occasion;
  const day = DAYS.find(([, w]) => w === weekday)![0];
  return DEFAULT_SCHEDULE[day];
}

type TodaySuggestionsResult = {
  date: string;
  status: 'OFF' | 'NONE' | 'PENDING' | 'READY' | 'FAILED';
  occasion: Occasion | null;
  outfits: Outfit[];
};

/** Today's suggestions for a user, as saved by the 00:01 job (this never starts writing them). */
async function todaySuggestions(user: User): Promise<TodaySuggestionsResult> {
  const date = todayLocal();
  const row: DailySuggestion | null = await prisma.dailySuggestion.findUnique({
    where: { userId_date: { userId: user.id, date: dateColumn(date) } },
  });
  if (row) {
    return {
      date,
      status: row.status,
      occasion: row.occasion,
      outfits: row.status === 'READY' ? (row.outfits as Outfit[]) : [],
    };
  }
  const occasion = await occasionOn(user.id, weekdayOf(date));
  return { date, status: occasion ? 'NONE' : 'OFF', occasion, outfits: [] };
}

/** Rounds a coordinate to 1 decimal place (about 10 km): enough for the weather. */
const round1 = (n: number) => Math.round(n * 10) / 10;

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

    todaySuggestions: async (_parent: unknown, _args: unknown, ctx: Context) => {
      const auth = requireUser(ctx);
      console.log(`  → todaySuggestions for ${auth.sub}`);
      return todaySuggestions(await getOrCreateUser(auth));
    },
  },

  Mutation: {
    updateLocation: async (
      _parent: unknown,
      args: { latitude: number; longitude: number },
      ctx: Context,
    ) => {
      const auth = requireUser(ctx);
      validateCoordinates(args.latitude, args.longitude);
      const user = await getOrCreateUser(auth);
      const location = { latitude: round1(args.latitude), longitude: round1(args.longitude) };
      await prisma.userLocation.upsert({
        where: { userId: user.id },
        create: { userId: user.id, ...location },
        update: location,
      });
      console.log(`  ✓ location saved for user #${user.id}`);
      return true;
    },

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
