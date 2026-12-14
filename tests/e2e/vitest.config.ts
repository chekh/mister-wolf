import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['tests/e2e/**/*.e2e.ts', 'tests/integration/**/*.concurrency.test.ts'],
    // F16: тот же tmp-XDG setup; путь от корня проекта (ран e2e идёт из репо-рута)
    setupFiles: ['./tests/setup.ts'],
    testTimeout: 120_000,
    hookTimeout: 180_000,
    pool: 'forks',
    // singleFork: concurrency tests (WAL worker_threads + sync Atomics.wait)
    // must not starve vitest RPC — a fork busy >10s fails with onTaskUpdate
    // timeouts under the parallel main pool; here the run is sequential.
    poolOptions: { forks: { singleFork: true } },
  },
});
