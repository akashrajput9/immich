import { describe, expect, it, vi } from 'vitest';
import { RemoteStorageService } from 'src/services/remote-storage.service.js';

const env = (overrides = {}) => ({
  storage: { mediaLocation: '/data' },
  remoteStorage: { enabled: true, bucket: 'b', prefix: 'immich', presignTtlSeconds: 600, ...overrides },
});

const build = (remoteStorage = {}) => {
  const config = { getEnv: () => env(remoteStorage) };
  const repository = { getByPath: vi.fn() };
  const logger = { setContext: vi.fn(), log: vi.fn(), warn: vi.fn(), debug: vi.fn() };
  const service = new RemoteStorageService(logger as any, config as any, repository as any);
  return { service, repository };
};

describe(RemoteStorageService.name, () => {
  it('maps local paths to prefixed bucket keys', () => {
    const { service } = build();
    expect(service.toKey('/data/upload/u1/ab/cd/file.jpg')).toBe('immich/upload/u1/ab/cd/file.jpg');
  });

  it('refuses paths outside the media location', () => {
    const { service } = build();
    expect(() => service.toKey('/etc/passwd')).toThrow();
  });

  it('never redirects when disabled', async () => {
    const { service, repository } = build({ enabled: false });
    await expect(service.getRedirectUrl({ path: '/data/upload/x.jpg' })).resolves.toBeNull();
    expect(repository.getByPath).not.toHaveBeenCalled();
  });

  it('does not redirect when the file is still local', async () => {
    const { service, repository } = build();
    (service as any).presigner = {};
    await expect(service.getRedirectUrl({ path: import.meta.filename })).resolves.toBeNull();
    expect(repository.getByPath).not.toHaveBeenCalled();
  });

  it('does not redirect files unknown to the bucket', async () => {
    const { service, repository } = build();
    (service as any).presigner = {};
    repository.getByPath.mockResolvedValue(undefined);
    await expect(service.getRedirectUrl({ path: '/data/upload/missing.jpg' })).resolves.toBeNull();
  });
});
