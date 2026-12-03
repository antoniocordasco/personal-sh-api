-- Suggestion schedule: the occasion for each day of the week. NULL = day off (no suggestions).
CREATE TYPE "occasion" AS ENUM ('WORK', 'LEISURE');

-- Adding a column with a default also fills it in for existing users,
-- so everyone starts with weekdays = work and the weekend = leisure.
ALTER TABLE "users"
ADD COLUMN "monday_occasion" "occasion" DEFAULT 'WORK',
ADD COLUMN "tuesday_occasion" "occasion" DEFAULT 'WORK',
ADD COLUMN "wednesday_occasion" "occasion" DEFAULT 'WORK',
ADD COLUMN "thursday_occasion" "occasion" DEFAULT 'WORK',
ADD COLUMN "friday_occasion" "occasion" DEFAULT 'WORK',
ADD COLUMN "saturday_occasion" "occasion" DEFAULT 'LEISURE',
ADD COLUMN "sunday_occasion" "occasion" DEFAULT 'LEISURE';
