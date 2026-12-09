-- CreateEnum
CREATE TYPE "suggestion_status" AS ENUM ('PENDING', 'READY', 'FAILED');

-- CreateTable
CREATE TABLE "daily_suggestions" (
    "user_id" INTEGER NOT NULL,
    "date" DATE NOT NULL,
    "occasion" "occasion" NOT NULL,
    "status" "suggestion_status" NOT NULL DEFAULT 'PENDING',
    "outfits" JSONB,
    "model" TEXT,
    "error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "daily_suggestions_pkey" PRIMARY KEY ("user_id","date")
);

-- AddForeignKey
ALTER TABLE "daily_suggestions" ADD CONSTRAINT "daily_suggestions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

