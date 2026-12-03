-- Replace age (in years) with date of birth, so the age stays correct over time.
-- An age can't be turned into an exact date, so existing ages are dropped and users re-enter
-- their date of birth on the Profile page.
ALTER TABLE "users" ADD COLUMN "date_of_birth" DATE;
ALTER TABLE "users" DROP COLUMN "age";
