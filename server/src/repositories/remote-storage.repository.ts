import { Injectable } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { AssetFileType, AssetStatus } from 'src/enum.js';
import { DB } from 'src/schema/index.js';

@Injectable()
export class RemoteStorageRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  getByPath(path: string) {
    return this.db.selectFrom('remote_file').selectAll().where('path', '=', path).executeTakeFirst();
  }

  /** Originals of internal (non-external-library) assets that have been fully processed but not yet uploaded. */
  getUnuploadedOriginals(graceMinutes: number, limit: number) {
    return this.db
      .selectFrom('asset')
      .innerJoin('asset_job_status', 'asset_job_status.assetId', 'asset.id')
      .leftJoin('remote_file', 'remote_file.path', 'asset.originalPath')
      .select(['asset.id as assetId', 'asset.originalPath as path'])
      .where('asset.libraryId', 'is', null)
      .where('asset.status', '!=', AssetStatus.Deleted)
      .where('asset_job_status.metadataExtractedAt', 'is not', null)
      .where('remote_file.id', 'is', null)
      .where(sql<boolean>`"asset"."createdAt" < now() - make_interval(mins => ${graceMinutes})`)
      .orderBy('asset.createdAt', 'asc')
      .limit(limit)
      .execute();
  }

  getUnuploadedEncodedVideos(graceMinutes: number, limit: number, type: AssetFileType) {
    return this.db
      .selectFrom('asset_file')
      .innerJoin('asset', 'asset.id', 'asset_file.assetId')
      .leftJoin('remote_file', 'remote_file.path', 'asset_file.path')
      .select(['asset.id as assetId', 'asset_file.path as path'])
      .where('asset_file.type', '=', type)
      .where('asset.libraryId', 'is', null)
      .where('asset.status', '!=', AssetStatus.Deleted)
      .where('remote_file.id', 'is', null)
      .where(sql<boolean>`"asset_file"."updatedAt" < now() - make_interval(mins => ${graceMinutes})`)
      .limit(limit)
      .execute();
  }

  /** Uploaded files whose asset is older than the retention window and that still exist locally. */
  getEvictable(retentionDays: number, rehydrateGraceHours: number, limit: number) {
    return this.db
      .selectFrom('remote_file')
      .innerJoin('asset', 'asset.id', 'remote_file.assetId')
      .select(['remote_file.assetId as assetId', 'remote_file.path as path', 'remote_file.kind as kind'])
      .where('remote_file.evictedAt', 'is', null)
      .where(sql<boolean>`"asset"."createdAt" < now() - make_interval(days => ${retentionDays})`)
      .where(
        sql<boolean>`("remote_file"."rehydratedAt" is null or "remote_file"."rehydratedAt" < now() - make_interval(hours => ${rehydrateGraceHours}))`,
      )
      .orderBy('asset.createdAt', 'asc')
      .limit(limit)
      .execute();
  }

  async upsert(values: {
    assetId: string;
    path: string;
    kind: 'original' | 'encoded_video';
    key: string;
    size: string;
  }) {
    await this.db
      .insertInto('remote_file')
      .values(values)
      .onConflict((oc) =>
        oc.column('path').doUpdateSet({
          key: values.key,
          size: values.size,
          kind: values.kind,
          uploadedAt: sql`now()`,
          evictedAt: null,
          rehydratedAt: null,
        }),
      )
      .execute();
  }

  async markEvicted(id: string) {
    await this.db
      .updateTable('remote_file')
      .set({ evictedAt: sql`now()` })
      .where('id', '=', id)
      .execute();
  }

  async markNotEvicted(id: string) {
    await this.db.updateTable('remote_file').set({ evictedAt: null }).where('id', '=', id).execute();
  }

  async markRehydrated(id: string) {
    await this.db
      .updateTable('remote_file')
      .set({ rehydratedAt: sql`now()`, evictedAt: null })
      .where('id', '=', id)
      .execute();
  }

  async delete(id: string) {
    await this.db.deleteFrom('remote_file').where('id', '=', id).execute();
  }
}
