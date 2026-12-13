type EnsureLocal = (path: string) => Promise<void>;

let ensurer: EnsureLocal | undefined;

/** Registered by RemoteStorageService when an S3-compatible bucket is configured. */
export const registerEnsureLocal = (fn: EnsureLocal | undefined) => {
  ensurer = fn;
};

/**
Make sure a media file is present on local disk, restoring it from the bucket if it was evicted.
A no-op (one `stat`) when remote storage is disabled or the file is already local.
*/
export const ensureLocal = async (path: string | Buffer): Promise<void> => {
  if (ensurer && typeof path === 'string') {
    await ensurer(path);
  }
};
