import { getViteConfig } from 'astro/config';

export default getViteConfig({
  // vitest 5 的 test 键不在 vite 的 UserConfig 类型里，断言一层（运行时 vitest 认它，astro check 只查类型）。
  test: { include: ['tests/**/*.test.ts'] },
} as Parameters<typeof getViteConfig>[0] & { test: { include: string[] } });
