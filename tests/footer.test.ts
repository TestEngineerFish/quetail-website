import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { LAYERS } from '../src/scripts/sky/layers';

// 页脚标题只有 12px，按普通文字校验。读取实际主题值，避免换色后测试仍然沿用旧色板。
const css = readFileSync('src/components/Footer.astro', 'utf8');
const tokens = readFileSync('src/styles/tokens.css', 'utf8');

function luminance(hex: string) {
  const channel = (start: number) => {
    const value = parseInt(hex.slice(start, start + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function contrast(a: string, b: string) {
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

it('明暗主题的页脚分组标题对比度都达到 4.5', () => {
  expect(css).toMatch(/^\s*\.group h2\s*\{[^}]*color:\s*var\(--muted\)/m);
  const themes = tokens.split('}').filter(block => block.includes('--bg:'));
  expect(themes.length).toBeGreaterThanOrEqual(2);
  for (const block of themes) {
    const bg = block.match(/--bg:\s*(#[\da-f]{6})/i)![1]!;
    const muted = block.match(/--muted:\s*(#[\da-f]{6})/i)![1]!;
    expect(contrast(bg, muted)).toBeGreaterThanOrEqual(4.5);
  }
});

it('首页页脚在最后一段天空的三个渐变色上都达到 4.5', () => {
  const ink = css.match(/\.sky \.group h2\s*\{\s*color:\s*(#[\da-f]{6})/i)![1]!;
  for (const bg of LAYERS.find(layer => layer.id === 'branch')!.sky) {
    expect(contrast(bg, ink)).toBeGreaterThanOrEqual(4.5);
  }
});
