// @ts-check
import { defineConfig } from 'astro/config';
import remarkBrand from './src/lib/remark-brand.ts';

// 站点地址：正式站点默认 www，允许独立部署指定地址，用于 canonical / OG / sitemap 里的绝对地址。
const site = process.env.SITE_URL || 'https://www.quetail.com';

export default defineConfig({
  site,
  output: 'static',
  trailingSlash: 'ignore',
  build: { format: 'directory', inlineStylesheets: 'auto' },
  // 国内访问：不引任何境外字体 / 统计 / CDN，全部随站点走 OSS + CDN。
  devToolbar: { enabled: false },
  // 法务 Markdown 里的品牌名占位（{productName} 等）在构建时填上，见 src/brand.ts。
  markdown: { remarkPlugins: [remarkBrand] },
});
