import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  S3Client,
  type S3ClientConfig,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Injectable, Optional } from '@nestjs/common';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, stat, unlink } from 'node:fs/promises';
import { dirname, relative, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { OnEvent, OnJob } from 'src/decorators.js';
import { AssetFileType, ImmichWorker, JobName, JobStatus, QueueName } from 'src/enum.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { CronRepository } from 'src/repositories/cron.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { RemoteStorageRepository } from 'src/repositories/remote-storage.repository.js';
import type { JobOf } from 'src/types.js';
import { handlePromiseError } from 'src/utils/misc.js';
import { registerEnsureLocal } from 'src/utils/remote-file.js';

const SYNC_CRON = '*/10 * * * *';
const SYNC_BATCH_SIZE = 200;
/** Wait this long after the asset was created, so processing (thumbnails, metadata) is finished. */
const UPLOAD_GRACE_MINUTES = 10;
/** A file restored from the bucket stays local at least this long before it can be evicted again. */
const REHYDRATE_GRACE_HOURS = 24;

export type RemoteResolveInput = { path: string; fileName?: string; contentType?: string };

@Injectable()
export class RemoteStorageService {
  /** Process-wide handle, used by services that cannot take an extra constructor dependency. */
  static instance?: RemoteStorageService;

  private s3?: S3Client;
  private presigner?: S3Client;
  private inflight = new Map<string, Promise<void>>();

  constructor(
    private logger: LoggingRepository,
    private configRepository: ConfigRepository,
    private repository: RemoteStorageRepository,
    @Optional() private cronRepository?: CronRepository,
    @Optional() private jobRepository?: JobRepository,
  ) {
    this.logger.setContext(RemoteStorageService.name);
  }

  get enabled() {
    return this.configRepository.getEnv().remoteStorage.enabled;
  }

  private get config() {
    return this.configRepository.getEnv().remoteStorage;
  }

  @OnEvent({ name: 'AppBootstrap' })
  onBootstrap() {
    if (!this.enabled) {
      return;
    }

    const { endpoint, presignEndpoint, region, accessKeyId, secretAccessKey, forcePathStyle, bucket } = this.config;
    const base: S3ClientConfig = {
      region,
      credentials: { accessKeyId, secretAccessKey },
      forcePathStyle,
      // Backblaze B2 / other S3-compatible stores do not support the newer default CRC32 trailers
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    };
    this.s3 = new S3Client({ ...base, endpoint });
    this.presigner = presignEndpoint ? new S3Client({ ...base, endpoint: presignEndpoint }) : this.s3;
    RemoteStorageService.instance = this;
    registerEnsureLocal((path) => this.ensureLocal(path));
    this.logger.log(`Remote storage enabled (bucket=${bucket}, endpoint=${endpoint ?? 'aws'})`);
  }

  @OnEvent({ name: 'AppBootstrap', workers: [ImmichWorker.Microservices] })
  onBootstrapCron() {
    if (!this.enabled || !this.cronRepository || !this.jobRepository) {
      return;
    }

    this.cronRepository.create({
      name: 'remoteStorageSync',
      expression: SYNC_CRON,
      onTick: () => handlePromiseError(this.jobRepository!.queue({ name: JobName.RemoteStorageSync }), this.logger),
    });
  }

  // ---------------------------------------------------------------------------------------------
  // key mapping
  // ---------------------------------------------------------------------------------------------

  toKey(path: string): string {
    const mediaLocation = this.configRepository.getEnv().storage.mediaLocation ?? '';
    const rel = relative(mediaLocation, path);
    if (!rel || rel.startsWith('..')) {
      throw new Error(`Path ${path} is outside of the media location`);
    }
    const key = rel.split(sep).join('/');
    return this.config.prefix ? `${this.config.prefix}/${key}` : key;
  }

  // ---------------------------------------------------------------------------------------------
  // serving
  // ---------------------------------------------------------------------------------------------

  /**
  If the file is not on local disk but exists in the bucket, return a short-lived presigned URL.
  Callers MUST have performed their authorization checks first.
  */
  async getRedirectUrl({ path, fileName, contentType }: RemoteResolveInput): Promise<string | null> {
    if (!this.enabled || !this.presigner) {
      return null;
    }

    if (await this.existsLocally(path)) {
      return null;
    }

    const row = await this.repository.getByPath(path);
    if (!row) {
      return null;
    }

    return getSignedUrl(
      this.presigner,
      new GetObjectCommand({
        Bucket: this.config.bucket,
        Key: row.key,
        ResponseContentType: contentType,
        ResponseContentDisposition: fileName ? `inline; filename*=UTF-8''${encodeURIComponent(fileName)}` : undefined,
      }),
      { expiresIn: this.config.presignTtlSeconds },
    );
  }

  // ---------------------------------------------------------------------------------------------
  // rehydration (jobs that need the real file on disk: transcoding, metadata, zip downloads, ...)
  // ---------------------------------------------------------------------------------------------

  /** True when the file is absent locally only because it lives in the bucket (so it is not "missing"). */
  static async hasRemoteCopy(path: string): Promise<boolean> {
    const service = RemoteStorageService.instance;
    return !!service && !!(await service.repository.getByPath(path));
  }

  static async ensureLocal(path: string): Promise<void> {
    await RemoteStorageService.instance?.ensureLocal(path);
  }

  async ensureLocal(path: string): Promise<void> {
    if (!this.enabled || (await this.existsLocally(path))) {
      return;
    }

    const existing = this.inflight.get(path);
    if (existing) {
      return existing;
    }

    const task = this.download(path).finally(() => this.inflight.delete(path));
    this.inflight.set(path, task);
    return task;
  }

  private async download(path: string) {
    const row = await this.repository.getByPath(path);
    if (!row) {
      return;
    }

    this.logger.log(`Restoring ${path} from bucket`);
    const { Body, ContentLength } = await this.s3!.send(
      new GetObjectCommand({ Bucket: this.config.bucket, Key: row.key }),
    );
    if (!(Body instanceof Readable)) {
      throw new TypeError('Unexpected response body from bucket');
    }

    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.remote-${process.pid}.tmp`;
    try {
      await pipeline(Body, createWriteStream(tmp));
      const { size } = await stat(tmp);
      if (size !== Number(row.size) || (ContentLength !== undefined && ContentLength !== size)) {
        throw new Error(`Size mismatch restoring ${path}: expected ${row.size}, got ${size}`);
      }
      await rename(tmp, path);
    } catch (error) {
      await unlink(tmp).catch(() => null);
      throw error;
    }

    await this.repository.markRehydrated(row.id);
  }

  // ---------------------------------------------------------------------------------------------
  // deletion
  // ---------------------------------------------------------------------------------------------

  static async deleteForPaths(paths: string[]): Promise<void> {
    await RemoteStorageService.instance?.deleteForPaths(paths);
  }

  async deleteForPaths(paths: string[]): Promise<void> {
    if (!this.enabled) {
      return;
    }

    for (const path of paths) {
      try {
        await this.s3!.send(new DeleteObjectCommand({ Bucket: this.config.bucket, Key: this.toKey(path) }));
      } catch (error: any) {
        // keep going; an orphaned object is preferable to a failed asset deletion
        this.logger.warn(`Unable to delete ${path} from bucket: ${error?.message ?? error}`);
      }
    }
  }

  // ---------------------------------------------------------------------------------------------
  // jobs
  // ---------------------------------------------------------------------------------------------

  @OnJob({ name: JobName.RemoteStorageSync, queue: QueueName.BackgroundTask })
  async handleSync(): Promise<JobStatus> {
    if (!this.enabled) {
      return JobStatus.Skipped;
    }

    const { localRetentionDays } = this.config;

    const originals = await this.repository.getUnuploadedOriginals(UPLOAD_GRACE_MINUTES, SYNC_BATCH_SIZE);
    const videos = await this.repository.getUnuploadedEncodedVideos(
      UPLOAD_GRACE_MINUTES,
      SYNC_BATCH_SIZE,
      AssetFileType.EncodedVideo,
    );
    const toEvict = await this.repository.getEvictable(localRetentionDays, REHYDRATE_GRACE_HOURS, SYNC_BATCH_SIZE);

    await this.jobRepository!.queueAll([
      ...originals.map((x) => ({
        name: JobName.RemoteStorageUpload as const,
        data: { assetId: x.assetId, path: x.path, kind: 'original' as const },
      })),
      ...videos.map((x) => ({
        name: JobName.RemoteStorageUpload as const,
        data: { assetId: x.assetId, path: x.path, kind: 'encoded_video' as const },
      })),
      ...toEvict.map((x) => ({
        name: JobName.RemoteStorageEvict as const,
        data: { assetId: x.assetId, path: x.path, kind: x.kind },
      })),
    ]);

    this.logger.log(
      `Queued ${originals.length + videos.length} upload(s) and ${toEvict.length} eviction(s) for remote storage`,
    );
    return JobStatus.Success;
  }

  @OnJob({ name: JobName.RemoteStorageUpload, queue: QueueName.BackgroundTask })
  async handleUpload({ assetId, path, kind }: JobOf<JobName.RemoteStorageUpload>): Promise<JobStatus> {
    if (!this.enabled) {
      return JobStatus.Skipped;
    }

    let size: number;
    try {
      ({ size } = await stat(path));
    } catch {
      // file vanished (deleted or already evicted without a record)
      return JobStatus.Skipped;
    }

    const key = this.toKey(path);
    const bucket = this.config.bucket;

    const upload = new Upload({
      client: this.s3!,
      params: { Bucket: bucket, Key: key, Body: createReadStream(path), Metadata: { 'immich-asset-id': assetId } },
      queueSize: 4,
      partSize: 16 * 1024 * 1024,
      leavePartsOnError: false,
    });
    await upload.done();

    // Verify: the object must exist with exactly the size of the local file.
    const head = await this.s3!.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    if (head.ContentLength !== size) {
      throw new Error(
        `Upload verification failed for ${path}: local ${size} bytes, bucket ${head.ContentLength} bytes`,
      );
    }

    // File might have changed while uploading (e.g. edited): do not record a stale copy.
    const after = await stat(path);
    if (after.size !== size) {
      throw new Error(`File ${path} changed during upload`);
    }

    await this.repository.upsert({ assetId, path, kind, key, size: String(size) });
    this.logger.debug(`Uploaded ${path} (${size} bytes) to ${key}`);
    return JobStatus.Success;
  }

  @OnJob({ name: JobName.RemoteStorageEvict, queue: QueueName.BackgroundTask })
  async handleEvict({ path }: JobOf<JobName.RemoteStorageEvict>): Promise<JobStatus> {
    if (!this.enabled) {
      return JobStatus.Skipped;
    }

    const row = await this.repository.getByPath(path);
    if (!row || row.evictedAt) {
      return JobStatus.Skipped;
    }

    // Re-verify the remote copy right before deleting the only other copy.
    const head = await this.s3!.send(new HeadObjectCommand({ Bucket: this.config.bucket, Key: row.key }));
    if (head.ContentLength !== Number(row.size)) {
      this.logger.warn(`Refusing to evict ${path}: bucket copy has unexpected size, will re-upload`);
      await this.repository.delete(row.id);
      return JobStatus.Failed;
    }

    await this.repository.markEvicted(row.id);
    try {
      await unlink(path);
    } catch (error: any) {
      if (error?.code !== 'ENOENT') {
        await this.repository.markNotEvicted(row.id);
        throw error;
      }
    }

    this.logger.debug(`Evicted ${path} (kept in bucket as ${row.key})`);
    return JobStatus.Success;
  }

  private async existsLocally(path: string) {
    try {
      await stat(path);
      return true;
    } catch {
      return false;
    }
  }
}
