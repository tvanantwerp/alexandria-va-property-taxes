import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['prisma/__tests__/**/*.test.ts'],
    environment: 'node',
  },
});
