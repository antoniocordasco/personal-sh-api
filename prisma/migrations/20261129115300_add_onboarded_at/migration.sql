-- When the user finished (or skipped) onboarding; null = show onboarding after login.
ALTER TABLE "users" ADD COLUMN "onboarded_at" TIMESTAMP(3);

-- Users who already filled in any of their profile don't need onboarding.
UPDATE "users"
SET "onboarded_at" = CURRENT_TIMESTAMP
WHERE cardinality("styles") > 0
   OR "sex" IS NOT NULL
   OR "height_cm" IS NOT NULL
   OR "weight_kg" IS NOT NULL
   OR "age" IS NOT NULL;
