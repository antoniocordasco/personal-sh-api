// Daily outfit suggestions, written by a small language model running locally in Ollama
// (https://ollama.com) on the same server: free, no API key, and profile data never leaves home.
//
// The model runs on the CPU, so a day's suggestions take a minute or two. They are generated in
// the background the first time the user asks for them each day, then read from the database.

import type { ClothingStyle, Occasion, Sex } from './generated/prisma/client.js';
import type { Forecast } from './weather.js';

export const SUGGESTIONS_PER_DAY = 5;

/** One outfit, as the model writes it. */
export type Outfit = {
  /** A short name, e.g. "Rainy commute" */
  title: string;
  top: string;
  bottom: string;
  footwear: string;
  /** Coat or jacket, or "None" */
  outerwear: string;
  /** Accessories such as an umbrella, scarf or sunglasses, or "None" */
  extras: string;
  /** One sentence on why it suits the day */
  reason: string;
};

const OUTFIT_FIELDS = [
  'title',
  'top',
  'bottom',
  'footwear',
  'outerwear',
  'extras',
  'reason',
] as const;

/** What the model is told about the user (no name, email or exact location). */
export type SuggestionProfile = {
  sex: Sex | null;
  age: number | null;
  heightCm: number | null;
  weightKg: number | null;
  styles: ClothingStyle[];
};

export class SuggestionsUnavailableError extends Error {}

const OLLAMA_URL = process.env.OLLAMA_URL ?? 'http://localhost:11434';
export const OLLAMA_MODEL = process.env.OLLAMA_MODEL ?? 'llama3.2:3b';
// generous: an old CPU can take a few minutes, and the user isn't waiting on this request
const GENERATE_TIMEOUT_MS = 10 * 60 * 1000;

const words = (value: string) => value.toLowerCase().replaceAll('_', ' ');

/** The prompt for one user's day. Exported so it can be checked in tests. */
export function buildPrompt(occasion: Occasion, forecast: Forecast, profile: SuggestionProfile) {
  const about = [
    profile.sex === 'FEMALE' ? 'a woman' : profile.sex === 'MALE' ? 'a man' : 'a person',
    profile.age !== null ? `aged ${profile.age}` : null,
    profile.heightCm !== null ? `${profile.heightCm} cm tall` : null,
    profile.weightKg !== null ? `weighing ${Math.round(profile.weightKg)} kg` : null,
  ]
    .filter(Boolean)
    .join(', ');
  const styles =
    profile.styles.length > 0 ? profile.styles.map(words).join(', ') : 'no particular style';
  const rain =
    forecast.precipitationChance !== null
      ? `${forecast.precipitationChance}% chance of rain, `
      : '';

  const rules = weatherRules(forecast);

  return [
    `Suggest ${SUGGESTIONS_PER_DAY} different outfits for today.`,
    '',
    `Who: ${about}. Preferred style: ${styles}.`,
    `What for: ${occasion === 'WORK' ? 'a day at work' : 'a day of leisure'}.`,
    `Weather: ${forecast.conditions.toLowerCase()}, ${Math.round(forecast.temperatureMinC)} to ` +
      `${Math.round(forecast.temperatureMaxC)} °C (feels like ${Math.round(forecast.feelsLikeMinC)} to ` +
      `${Math.round(forecast.feelsLikeMaxC)} °C), ${rain}wind up to ${Math.round(forecast.windSpeedMaxKmh)} km/h.`,
    '',
    'Rules every outfit must follow:',
    ...rules.map((rule) => `- ${rule}`),
    '- Make the outfits clearly different from each other (different tops, colours and shoes).',
    '',
    'For each outfit give a short title, the top, the bottom (or a dress), the footwear, the outerwear ' +
      '(or "None"), any extras such as an umbrella, scarf or hat (or "None"), and one sentence on why it ' +
      'suits the day. Name everyday clothes with a colour, e.g. "navy wool jumper". Keep each item short.',
  ].join('\n');
}

/**
 * Plain rules worked out from the forecast. Small models follow explicit rules much better than
 * they reason about the weather (without them they suggested sunglasses and linen on a cold, wet day).
 */
export function weatherRules(forecast: Forecast): string[] {
  const rules: string[] = [];
  const feelsHigh = forecast.feelsLikeMaxC;
  const wet = (forecast.precipitationChance ?? 0) >= 50 || forecast.precipitationMm >= 1;
  const snow = [71, 73, 75, 77, 85, 86].includes(forecast.weatherCode);

  if (feelsHigh < 10) {
    rules.push(
      'It is cold: include a warm coat or padded jacket and a warm layer such as a wool jumper. ' +
        'No linen, shorts, sandals or T-shirts on their own.',
    );
  } else if (feelsHigh < 17) {
    rules.push('It is cool: include a jacket or a jumper. No shorts or sandals.');
  } else if (feelsHigh > 24) {
    rules.push('It is hot: light, breathable clothes. No coats, jumpers or boots.');
  }
  if (snow) {
    rules.push('Snow is expected: warm waterproof boots and a warm waterproof coat.');
  } else if (wet) {
    rules.push(
      'Rain is likely: the outerwear must be waterproof (e.g. a raincoat or waterproof jacket) and ' +
        'the extras should include an umbrella. Avoid suede shoes.',
    );
  }
  if ((forecast.uvIndexMax ?? 0) >= 6 && !wet) {
    rules.push('The sun is strong: suggest sunglasses or a hat.');
  } else {
    rules.push('Do not suggest sunglasses.');
  }
  if (forecast.windSpeedMaxKmh >= 40) rules.push('It is very windy: avoid loose, floaty clothes.');
  return rules;
}

const SYSTEM_PROMPT =
  'You are a practical personal stylist. You suggest outfits made of ordinary clothes that suit ' +
  'the weather and the occasion. Reply only with JSON in the requested format.';

// JSON schema the model's reply must follow (Ollama structured outputs).
const RESPONSE_FORMAT = {
  type: 'object',
  properties: {
    outfits: {
      type: 'array',
      minItems: SUGGESTIONS_PER_DAY,
      maxItems: SUGGESTIONS_PER_DAY,
      items: {
        type: 'object',
        properties: Object.fromEntries(OUTFIT_FIELDS.map((field) => [field, { type: 'string' }])),
        required: [...OUTFIT_FIELDS],
      },
    },
  },
  required: ['outfits'],
};

/** Checks the model's reply and keeps only well-formed outfits (trimmed, at most 5). */
export function parseOutfits(content: string): Outfit[] {
  let body: unknown;
  try {
    body = JSON.parse(content);
  } catch {
    throw new SuggestionsUnavailableError('The model did not reply with JSON');
  }
  const list = (body as { outfits?: unknown })?.outfits;
  if (!Array.isArray(list)) throw new SuggestionsUnavailableError('The reply has no outfits list');

  const outfits = list
    .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
    .map((item) => {
      const text = (value: unknown) =>
        typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
      const fields = OUTFIT_FIELDS.map((field) => [field, text(item[field])]);
      return Object.fromEntries(fields) as Outfit;
    })
    .filter((outfit) => outfit.top && outfit.bottom && outfit.footwear)
    .slice(0, SUGGESTIONS_PER_DAY);

  if (outfits.length === 0)
    throw new SuggestionsUnavailableError('The reply had no usable outfits');
  return outfits;
}

// The model uses all the CPU it gets, so generate one day's suggestions at a time.
let queue: Promise<unknown> = Promise.resolve();

/** Asks the local model for today's outfits. Throws SuggestionsUnavailableError on failure. */
export function generateOutfits(
  occasion: Occasion,
  forecast: Forecast,
  profile: SuggestionProfile,
): Promise<Outfit[]> {
  const run = queue.then(() => callOllama(buildPrompt(occasion, forecast, profile)));
  queue = run.catch(() => undefined);
  return run;
}

/**
 * Reads Ollama's streamed reply: one JSON object per line. Streaming matters because Node's fetch
 * gives up on a request whose reply hasn't started after 5 minutes (and slow steps, like
 * downloading the model, take longer than that); with streaming, Ollama replies straight away.
 */
async function* ollamaLines(res: Response): AsyncGenerator<Record<string, unknown>> {
  if (!res.body) return;
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop()!;
    for (const line of lines) if (line.trim()) yield JSON.parse(line) as Record<string, unknown>;
  }
  if (buffer.trim()) yield JSON.parse(buffer) as Record<string, unknown>;
}

async function callOllama(prompt: string): Promise<Outfit[]> {
  const started = Date.now();
  let content = '';
  try {
    const res = await fetch(`${OLLAMA_URL}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: OLLAMA_MODEL,
        stream: true,
        format: RESPONSE_FORMAT,
        options: { temperature: 0.8 },
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: prompt },
        ],
      }),
      signal: AbortSignal.timeout(GENERATE_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new SuggestionsUnavailableError(`Ollama returned ${res.status}: ${await res.text()}`);
    }
    for await (const part of ollamaLines(res)) {
      if (typeof part.error === 'string') throw new SuggestionsUnavailableError(part.error);
      const message = part.message as { content?: string } | undefined;
      content += message?.content ?? '';
    }
  } catch (e) {
    if (e instanceof SuggestionsUnavailableError) throw e;
    throw new SuggestionsUnavailableError(`Ollama request failed: ${String(e)}`);
  }
  const outfits = parseOutfits(content);
  console.log(
    `  ✓ ${outfits.length} outfits from ${OLLAMA_MODEL} in ${Math.round((Date.now() - started) / 1000)}s`,
  );
  return outfits;
}

/** Downloads the model into Ollama if it isn't there yet (a few GB, so only once). */
export async function ensureModel(): Promise<void> {
  try {
    const tags = await fetch(`${OLLAMA_URL}/api/tags`, { signal: AbortSignal.timeout(5000) });
    const { models = [] } = (await tags.json()) as { models?: { name: string }[] };
    if (models.some((m) => m.name === OLLAMA_MODEL)) return;
  } catch (e) {
    console.warn(`! Ollama not reachable at ${OLLAMA_URL}: ${String(e)}`);
    return;
  }

  console.log(`Downloading ${OLLAMA_MODEL} into Ollama (first start only)…`);
  try {
    const res = await fetch(`${OLLAMA_URL}/api/pull`, {
      method: 'POST',
      body: JSON.stringify({ model: OLLAMA_MODEL, stream: true }),
    });
    if (!res.ok) throw new Error(`Ollama returned ${res.status}`);
    let lastLogged = -1;
    for await (const part of ollamaLines(res)) {
      if (typeof part.error === 'string') throw new Error(part.error);
      if (part.status === 'success') {
        console.log(`✓ ${OLLAMA_MODEL} ready`);
        return;
      }
      // log every 10% of each layer, not every progress line
      if (typeof part.total === 'number' && typeof part.completed === 'number' && part.total > 0) {
        const tenth = Math.floor((part.completed / part.total) * 10);
        if (tenth !== lastLogged) {
          lastLogged = tenth;
          console.log(`  … ${OLLAMA_MODEL}: ${tenth * 10}% of ${Math.round(part.total / 1e6)} MB`);
        }
      }
    }
    throw new Error('the download ended without finishing');
  } catch (e) {
    console.warn(`! downloading ${OLLAMA_MODEL} failed: ${String(e)}`);
  }
}
