import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // A fixed fleet for the tests, independent of this copy's instance.json.
    env: { INSTANCE_FILE: 'test/instance.json' },
    // Tests share one Firestore emulator and wipe it between tests.
    fileParallelism: false,
    testTimeout: 20000,
    hookTimeout: 20000,
  },
});
