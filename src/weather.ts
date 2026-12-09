// Today's weather forecast from Open-Meteo (https://open-meteo.com): free, no API key.
// The free tier is for non-commercial use only, and the app must credit Open-Meteo (CC BY 4.0).

const FORECAST_URL = 'https://api.open-meteo.com/v1/forecast';

const DAILY_FIELDS = [
  'weather_code',
  'temperature_2m_max',
  'temperature_2m_min',
  'apparent_temperature_max',
  'apparent_temperature_min',
  'precipitation_sum',
  'precipitation_probability_max',
  'wind_speed_10m_max',
  'uv_index_max',
] as const;
type DailyField = (typeof DAILY_FIELDS)[number];

/** Today's forecast for one place, summarised for the whole day. */
export type Forecast = {
  /** The day the forecast is for, YYYY-MM-DD in the place's own time zone */
  date: string;
  /** IANA time zone of the place, e.g. "Europe/London" */
  timezone: string;
  /** WMO weather code (https://open-meteo.com/en/docs#weather_variable_documentation) */
  weatherCode: number;
  /** The weather code in words, e.g. "Light rain" */
  conditions: string;
  temperatureMinC: number;
  temperatureMaxC: number;
  feelsLikeMinC: number;
  feelsLikeMaxC: number;
  /** Highest chance of rain or snow during the day, 0–100 (null where it isn't forecast) */
  precipitationChance: number | null;
  precipitationMm: number;
  windSpeedMaxKmh: number;
  /** null where it isn't forecast */
  uvIndexMax: number | null;
};

// WMO weather codes as used by Open-Meteo.
const CONDITIONS: Record<number, string> = {
  0: 'Clear sky',
  1: 'Mainly clear',
  2: 'Partly cloudy',
  3: 'Overcast',
  45: 'Fog',
  48: 'Freezing fog',
  51: 'Light drizzle',
  53: 'Drizzle',
  55: 'Heavy drizzle',
  56: 'Light freezing drizzle',
  57: 'Freezing drizzle',
  61: 'Light rain',
  63: 'Rain',
  65: 'Heavy rain',
  66: 'Light freezing rain',
  67: 'Freezing rain',
  71: 'Light snow',
  73: 'Snow',
  75: 'Heavy snow',
  77: 'Snow grains',
  80: 'Light showers',
  81: 'Showers',
  82: 'Heavy showers',
  85: 'Light snow showers',
  86: 'Snow showers',
  95: 'Thunderstorm',
  96: 'Thunderstorm with hail',
  99: 'Thunderstorm with heavy hail',
};

export const describeWeatherCode = (code: number) => CONDITIONS[code] ?? 'Unknown';

// Forecasts are cached per place for an hour: they barely change in that time, and it keeps us
// well under Open-Meteo's free limits. Coordinates are rounded to 2 decimal places (about 1 km)
// both for the cache key and before they're sent, so we never pass on an exact location.
const CACHE_TTL_MS = 60 * 60 * 1000;
const CACHE_MAX_ENTRIES = 1000;
const cache = new Map<string, { forecast: Forecast; expires: number }>();

const round2 = (n: number) => Math.round(n * 100) / 100;

export class ForecastUnavailableError extends Error {}

/** Today's date, YYYY-MM-DD, in an IANA time zone such as "Europe/London". */
export function todayIn(timeZone: string, now = new Date()): string {
  // en-CA formats dates as YYYY-MM-DD
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/** Today's forecast for a place. Throws ForecastUnavailableError if Open-Meteo can't be used. */
export async function getTodayForecast(latitude: number, longitude: number): Promise<Forecast> {
  const lat = round2(latitude);
  const lon = round2(longitude);
  const key = `${lat},${lon}`;

  const cached = cache.get(key);
  // also check the day: a forecast cached at 23:30 is yesterday's by 00:01
  if (
    cached &&
    cached.expires > Date.now() &&
    cached.forecast.date === todayIn(cached.forecast.timezone)
  ) {
    return cached.forecast;
  }

  const forecast = await fetchForecast(lat, lon);
  cache.delete(key); // re-insert so the Map's order is oldest first
  cache.set(key, { forecast, expires: Date.now() + CACHE_TTL_MS });
  if (cache.size > CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value!);
  return forecast;
}

async function fetchForecast(lat: number, lon: number): Promise<Forecast> {
  const url = new URL(FORECAST_URL);
  url.search = new URLSearchParams({
    latitude: String(lat),
    longitude: String(lon),
    daily: DAILY_FIELDS.join(','),
    timezone: 'auto', // "today" in the place's own time zone
    forecast_days: '1',
  }).toString();

  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  } catch (e) {
    throw new ForecastUnavailableError(`Open-Meteo request failed: ${String(e)}`);
  }
  if (!res.ok) throw new ForecastUnavailableError(`Open-Meteo returned ${res.status}`);

  const body = (await res.json()) as {
    timezone?: string;
    daily?: Partial<Record<DailyField | 'time', (number | string | null)[]>>;
  };
  const daily = body.daily;
  const first = (field: DailyField) => {
    const value = daily?.[field]?.[0];
    if (typeof value !== 'number') {
      throw new ForecastUnavailableError(`Open-Meteo response is missing ${field}`);
    }
    return value;
  };
  // a few fields aren't forecast everywhere
  const optional = (field: DailyField) => {
    const value = daily?.[field]?.[0];
    return typeof value === 'number' ? value : null;
  };
  const date = daily?.time?.[0];
  if (typeof date !== 'string' || !body.timezone) {
    throw new ForecastUnavailableError('Open-Meteo response is missing the date or time zone');
  }

  const weatherCode = first('weather_code');
  return {
    date,
    timezone: body.timezone,
    weatherCode,
    conditions: describeWeatherCode(weatherCode),
    temperatureMinC: first('temperature_2m_min'),
    temperatureMaxC: first('temperature_2m_max'),
    feelsLikeMinC: first('apparent_temperature_min'),
    feelsLikeMaxC: first('apparent_temperature_max'),
    precipitationChance: optional('precipitation_probability_max'),
    precipitationMm: first('precipitation_sum'),
    windSpeedMaxKmh: first('wind_speed_10m_max'),
    uvIndexMax: optional('uv_index_max'),
  };
}
