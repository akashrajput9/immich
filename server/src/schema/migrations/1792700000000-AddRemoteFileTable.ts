import { Kysely, sql } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE TABLE "remote_file" (
  "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
  "assetId" uuid NOT NULL,
  "path" character varying NOT NULL,
  "kind" character varying NOT NULL,
  "key" character varying NOT NULL,
  "size" bigint NOT NULL,
  "uploadedAt" timestamp with time zone NOT NULL DEFAULT now(),
  "evictedAt" timestamp with time zone,
  "rehydratedAt" timestamp with time zone,
  CONSTRAINT "remote_file_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "UQ_remote_file_path" UNIQUE ("path"),
  CONSTRAINT "remote_file_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "asset" ("id") ON UPDATE CASCADE ON DELETE CASCADE
);`.execute(db);
  await sql`CREATE INDEX "remote_file_assetId_idx" ON "remote_file" ("assetId");`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE "remote_file";`.execute(db);
}
