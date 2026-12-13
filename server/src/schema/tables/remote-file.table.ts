import {
  Column,
  CreateDateColumn,
  ForeignKeyColumn,
  PrimaryGeneratedColumn,
  Table,
  Timestamp,
  Unique,
  type Generated,
} from '@immich/sql-tools';
import { AssetTable } from 'src/schema/tables/asset.table.js';

/** Tracks files that have been copied (and verified) to the remote S3-compatible bucket. */
@Table('remote_file')
@Unique({ name: 'UQ_remote_file_path', columns: ['path'] })
export class RemoteFileTable {
  @PrimaryGeneratedColumn()
  id!: Generated<string>;

  @ForeignKeyColumn(() => AssetTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', index: true })
  assetId!: string;

  /** Local path of the file, as stored in `asset.originalPath` / `asset_file.path` */
  @Column({ type: 'character varying' })
  path!: string;

  @Column({ type: 'character varying' })
  kind!: 'original' | 'encoded_video';

  @Column({ type: 'character varying' })
  key!: string;

  @Column({ type: 'bigint' })
  size!: string;

  @CreateDateColumn()
  uploadedAt!: Generated<Timestamp>;

  /** Set when the local copy has been removed to free disk space */
  @Column({ type: 'timestamp with time zone', nullable: true })
  evictedAt!: Timestamp | null;

  /** Set when the local copy was restored from the bucket (e.g. for transcoding) */
  @Column({ type: 'timestamp with time zone', nullable: true })
  rehydratedAt!: Timestamp | null;
}
