import { defineConfig } from 'vitest/config';
import path from 'path';

const sharedAliases = {
  '@arc/types': path.resolve(__dirname, 'shared/types/src'),
  '@arc/llm': path.resolve(__dirname, 'shared/llm/src'),
  '@arc/db': path.resolve(__dirname, 'shared/db/src'),
  '@arc/embeddings': path.resolve(__dirname, 'shared/embeddings/src'),
};

/**
 * Each app resolves `@/` to its own `src/` directory (matching its tsconfig
 * `paths`), so app tests run as separate Vitest projects.
 */
function appProject(app: 'sds' | 'mos') {
  return {
    extends: true as const,
    test: {
      name: app,
      include: [`${app}/**/__tests__/**/*.test.ts`],
    },
    resolve: {
      alias: {
        ...sharedAliases,
        '@/': path.resolve(__dirname, `${app}/src`) + '/',
      },
    },
  };
}

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    exclude: ['**/node_modules/**', '**/.next/**'],
    projects: [
      {
        extends: true,
        test: {
          name: 'shared',
          include: ['shared/**/__tests__/**/*.test.ts'],
        },
      },
      appProject('sds'),
      appProject('mos'),
    ],
    coverage: {
      provider: 'v8',
      include: [
        'shared/*/src/**/*.ts',
        'mos/src/lib/**/*.ts',
        'sds/src/lib/**/*.ts',
      ],
      exclude: [
        '**/__tests__/**',
        '**/node_modules/**',
        '**/schema/**',
      ],
    },
  },
  resolve: {
    alias: sharedAliases,
  },
});
