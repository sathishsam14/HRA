-- Reconcile existing migrations with prisma/schema.prisma (Coefficient & horse_run)
-- Preserves all append-only audit/reviewed-race triggers from 20261114063000_audit_append_only.

-- AlterTable
ALTER TABLE "Coefficient" ADD COLUMN     "ratingChange" DOUBLE PRECISION,
ALTER COLUMN "weight" DROP NOT NULL,
ALTER COLUMN "weight" SET DEFAULT 0,
ALTER COLUMN "time" DROP NOT NULL,
ALTER COLUMN "time" SET DEFAULT 0,
ALTER COLUMN "length" DROP NOT NULL,
ALTER COLUMN "length" SET DEFAULT 0,
ALTER COLUMN "penetrometer" DROP NOT NULL,
ALTER COLUMN "penetrometer" SET DEFAULT 0;

-- CreateTable
CREATE TABLE "horse_run" (
    "id" SERIAL NOT NULL,
    "horse_pk" INTEGER NOT NULL,
    "run_date" DATE NOT NULL,
    "race_ref" TEXT NOT NULL,
    "category" TEXT,
    "distance" INTEGER,
    "weight_carried" TEXT,
    "equipment" TEXT,
    "jockey" TEXT,
    "horse_weight" DOUBLE PRECISION,
    "rating_text" TEXT,
    "time_text" TEXT,
    "penetrometer" DOUBLE PRECISION,
    "shoes" TEXT,
    "source" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "horse_run_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "horse_run_horse_pk_idx" ON "horse_run"("horse_pk");

-- CreateIndex
CREATE INDEX "horse_run_run_date_idx" ON "horse_run"("run_date");

-- CreateIndex
CREATE UNIQUE INDEX "horse_run_horse_pk_run_date_race_ref_key" ON "horse_run"("horse_pk", "run_date", "race_ref");

-- AddForeignKey
ALTER TABLE "horse_run" ADD CONSTRAINT "horse_run_horse_pk_fkey" FOREIGN KEY ("horse_pk") REFERENCES "Horse"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
