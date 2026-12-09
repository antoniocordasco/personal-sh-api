// Runs the daily suggestions job once, now, instead of waiting for 00:01. On the server:
//   docker compose exec api npm run suggestions:now
// Users who already have today's suggestions are skipped.

import { writeDailySuggestions } from './daily-suggestions.js';
import { prisma } from './db.js';

await writeDailySuggestions();
await prisma.$disconnect();
