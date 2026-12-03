-- Suggestion schedule: one row per user per day of the week.
-- occasion NULL = day off (no suggestions that day).
CREATE TYPE "weekday" AS ENUM ('MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY');
CREATE TYPE "occasion" AS ENUM ('WORK', 'LEISURE');

CREATE TABLE "schedule_days" (
    "user_id" INTEGER NOT NULL,
    "weekday" "weekday" NOT NULL,
    "occasion" "occasion",

    CONSTRAINT "schedule_days_pkey" PRIMARY KEY ("user_id", "weekday")
);

ALTER TABLE "schedule_days" ADD CONSTRAINT "schedule_days_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Give existing users the default week: weekdays = work, weekend = leisure.
-- (New users get the same 7 rows from the API when their account is created.)
INSERT INTO "schedule_days" ("user_id", "weekday", "occasion")
SELECT u."id", d."weekday"::"weekday", d."occasion"::"occasion"
FROM "users" u
CROSS JOIN (VALUES
    ('MONDAY', 'WORK'),
    ('TUESDAY', 'WORK'),
    ('WEDNESDAY', 'WORK'),
    ('THURSDAY', 'WORK'),
    ('FRIDAY', 'WORK'),
    ('SATURDAY', 'LEISURE'),
    ('SUNDAY', 'LEISURE')
) AS d("weekday", "occasion");
