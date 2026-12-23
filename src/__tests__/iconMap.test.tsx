import { expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { EmojiIcon, EMOJI_ICONS, replaceEmoji } from '../iconMap';

it('keeps mixed interface icons in text order, accepts variation selectors and preserves unknown text', () => {
  const html = renderToStaticMarkup(<>{replaceEmoji('📊 成本 ⚠️ 待核对 ✅ 完成 📊 明细 🐈 原文')}</>);
  expect([...html.matchAll(/data-ui-icon="([^"]+)"/g)].map(match => match[1])).toEqual(['📊', '⚠', '✅', '📊']);
  expect(html.replace(/<svg\b[\s\S]*?<\/svg>/g, '').replace(/<[^>]*>/g, '')).toBe(' 成本  待核对  完成  明细 🐈 原文');
  expect(renderToStaticMarkup(<>{replaceEmoji('不含图标的界面说明')}</>)).toBe('不含图标的界面说明');
  for (const key of Object.keys(EMOJI_ICONS)) {
    const icon = renderToStaticMarkup(<EmojiIcon e={`${key}\uFE0F`} />);
    expect(icon).toContain('<svg');
    expect(icon).toContain(`data-ui-icon="${key}"`);
    expect(icon).toContain('aria-hidden="true"');
  }
});
