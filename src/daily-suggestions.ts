// The daily job: write every user's outfit suggestions for the day, for the weather at their last
// known location. Users without a known location get none that day.
//
// It's run at 00:01 UK time by cron on the server (installed by scripts/deploy.sh), which calls
// `npm run suggestions:now` (src/run-daily-suggestions.ts) inside the api container.
// The model runs on the CPU, about 1½ minutes per user, so users are done one after another.

import { prisma } from './db.js';
import { Prisma, type User, type UserLocation } from './generated/prisma/client.js';
import { ageOn, dateColumn, occasionOn, todayLocal, weekdayOf } from './schema.js';
import { generateOutfits, OLLAMA_MODEL } from './suggestions.js';
import { getTodayForecast } from './weather.js';

type Outcome = 'written' | 'failed' | 'day off' | 'already done';

let running = false;

/**
 * Writes the day's suggestions for every user with a known location. Safe to run more than once:
 * users who already have suggestions for the day are skipped, and failed ones are tried again.
 */
export async function writeDailySuggestions(date = todayLocal()): Promise<void> {
  if (running) {
    console.log('Daily suggestions: already running, skipped');
    return;
  }
  running = true;
  const started = Date.now();
  try {
    const users = await prisma.user.findMany({
      where: { location: { isNot: null } },
      include: { location: true },
      orderBy: { id: 'asc' },
    });
    console.log(`Daily suggestions for ${date}: ${users.length} users with a known location`);

    const counts: Record<Outcome, number> = {
      written: 0,
      failed: 0,
      'day off': 0,
      'already done': 0,
    };
    for (const user of users) {
      counts[await writeForUser(user, user.location!, date)]++;
    }
    const minutes = Math.round((Date.now() - started) / 60_000);
    console.log(
      `Daily suggestions for ${date} done in ${minutes} min: ` +
        Object.entries(counts)
          .map(([outcome, n]) => `${n} ${outcome}`)
          .join(', '),
    );
  } catch (e) {
    console.error('Daily suggestions: the job failed', e);
  } finally {
    running = false;
  }
}

async function writeForUser(user: User, location: UserLocation, date: string): Promise<Outcome> {
  const occasion = await occasionOn(user.id, weekdayOf(date));
  if (!occasion) return 'day off';

  const key = { userId_date: { userId: user.id, date: dateColumn(date) } };
  const existing = await prisma.dailySuggestion.findUnique({ where: key });
  if (existing && existing.status !== 'FAILED') return 'already done';

  await prisma.dailySuggestion.upsert({
    where: key,
    create: { userId: user.id, date: dateColumn(date), occasion },
    update: { status: 'PENDING', occasion, outfits: Prisma.DbNull, error: null },
  });

  try {
    const forecast = await getTodayForecast(location.latitude, location.longitude);
    const outfits = await generateOutfits(occasion, forecast, {
      sex: user.sex,
      age: user.dateOfBirth ? ageOn(user.dateOfBirth, new Date()) : null,
      heightCm: user.heightCm,
      weightKg: user.weightKg,
      styles: user.styles,
    });
    await prisma.dailySuggestion.update({
      where: key,
      data: { status: 'READY', outfits, model: OLLAMA_MODEL },
    });
    console.log(`  ✓ user #${user.id}: ${outfits.length} outfits`);
    return 'written';
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.warn(`  ! user #${user.id}: ${message}`);
    await prisma.dailySuggestion.update({
      where: key,
      data: { status: 'FAILED', error: message.slice(0, 1000) },
    });
    return 'failed';
  }
}

/**
 * Called once when the server starts: catches up on today in case the server was down at 00:01
 * (or restarted while the job was running).
 */
export async function catchUpDailySuggestions(): Promise<void> {
  // anything still PENDING was being written when the server stopped
  const interrupted = await prisma.dailySuggestion.updateMany({
    where: { status: 'PENDING' },
    data: { status: 'FAILED', error: 'Interrupted: the server restarted' },
  });
  if (interrupted.count > 0) {
    console.log(`Daily suggestions: ${interrupted.count} interrupted, writing them again`);
  }
  await writeDailySuggestions();
}
