import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

describe('Cron Trigger Isolation and Import Seams', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('runs the generator assembly on every cron tick', async () => {
    vi.setSystemTime(new Date(2026, 6, 13, 12, 10, 0));
    const generatorScheduler = await import('../src/generators/core/scheduler.js');
    const genSpy = vi.spyOn(generatorScheduler, 'runDueGenerators')
      .mockResolvedValue({ attempted: 0, succeeded: 0, failed: 0, errorsRedacted: [] });

    const app = (await import('../src/index.js')).default;
    const env = { DB: {} };
    const ctx = { waitUntil: vi.fn(async (promise) => await promise) };

    await app.scheduled({ cron: '* * * * *' }, env, ctx);

    expect(genSpy).toHaveBeenCalledTimes(1);
    expect(genSpy.mock.calls[0][2]).toMatchObject({ concurrency: 3 });
  });

  it('passes REFRESH_CONCURRENCY from the environment into the scheduler', async () => {
    vi.setSystemTime(new Date(2026, 6, 13, 12, 10, 0));
    const generatorScheduler = await import('../src/generators/core/scheduler.js');
    const genSpy = vi.spyOn(generatorScheduler, 'runDueGenerators')
      .mockResolvedValue({ attempted: 0, succeeded: 0, failed: 0, errorsRedacted: [] });

    const app = (await import('../src/index.js')).default;
    const env = { DB: {}, REFRESH_CONCURRENCY: '4', REFRESH_PLATFORM_CONCURRENCY: '2' };
    const ctx = { waitUntil: vi.fn(async (promise) => await promise) };

    await app.scheduled({ cron: '* * * * *' }, env, ctx);

    expect(genSpy).toHaveBeenCalledTimes(1);
    expect(genSpy.mock.calls[0][2]).toMatchObject({
      concurrency: 4,
      perPlatformConcurrency: 2
    });
  });

  it('isolates generator failure so the scheduled handler resolves', async () => {
    vi.setSystemTime(new Date(2026, 6, 13, 12, 10, 0));
    const generatorScheduler = await import('../src/generators/core/scheduler.js');
    const genSpy = vi.spyOn(generatorScheduler, 'runDueGenerators')
      .mockRejectedValue(new Error('generator boom'));

    const app = (await import('../src/index.js')).default;
    const env = { DB: {} };
    const ctx = { waitUntil: vi.fn(async (promise) => await promise) };

    await expect(app.scheduled({ cron: '*/10 * * * *' }, env, ctx)).resolves.toBeUndefined();
    expect(genSpy).toHaveBeenCalledTimes(1);
  });
});
