import tsconfigPaths from 'vite-tsconfig-paths';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    tsconfigPaths({
      projects: ['tsconfig.spec.json'],
      ignoreConfigErrors: true,
    }),
  ],
  test: {
    include: ['src/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov', 'json-summary'],
      reportsDirectory: './coverage',
      include: ['src/**/*.ts'],
      exclude: [
        'src/**/__tests__/**',
        'src/**/*.test.ts',
        'src/**/*.integration-test.ts',
        'src/**/*.d.ts',
        'src/ui/**',
        'src/application-config.ts',
        'src/default-role.ts',
        'src/constants/**',
        'src/command-menu-items/**',
        'src/navigation-menu-items/**',
        'src/page-layouts/**',
        'src/page-layout-tabs/**',
        'src/settings-menu-items/**',
        'src/timeline-activity-types/**',
        'src/logic-functions/*.event.ts',
        'src/logic-functions/*.worker.ts',
        'src/logic-functions/*.cron.ts',
        'src/logic-functions/health-check.ts',
        'src/logic-functions/send-email.route.ts',
        'src/logic-functions/subscribe-to-list.ts',
        'src/sync/runtime.ts',
        'src/notifuse/types.ts',
      ],
    },
  },
});
