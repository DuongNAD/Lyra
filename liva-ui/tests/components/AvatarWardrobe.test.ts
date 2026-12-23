import { describe, it, expect, vi } from 'vitest';
import { mount } from '@vue/test-utils';

vi.mock('../../src/composables/useI18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

import AvatarWardrobe from '../../src/components/dashboard/AvatarWardrobe.vue';

const items = [
  { id: 'trang', ten: 'Trắng', tep: 'trang.vrm', nhanVat: 'b', anhNho: 'trang.png' },
  { id: 'den', ten: 'Đen', tep: 'den.vrm', nhanVat: 'b' },
];

describe('AvatarWardrobe.vue', () => {
  it('đánh dấu bộ đang mặc, gắn nhãn đọc màn hình và phát bộ được bấm', async () => {
    const wrapper = mount(AvatarWardrobe, { props: { items, wornId: 'trang' } });
    const [trang, den] = wrapper.findAll('button');

    expect(trang.attributes('aria-pressed')).toBe('true');
    expect(trang.attributes('aria-label')).toBe('Trắng (av_wardrobe_worn)');
    expect(trang.find('.mark').exists()).toBe(true);
    expect(den.attributes('aria-pressed')).toBe('false');
    expect(den.attributes('aria-label')).toBe('Đen');
    expect(den.find('img').exists()).toBe(false);
    expect(wrapper.attributes('aria-label')).toBe('av_wardrobe');

    const img = trang.find('img');
    expect(img.attributes('src')).toBe('/models/vrm/trang.png');
    await img.trigger('error');
    expect((img.element as HTMLImageElement).style.visibility).toBe('hidden');

    await den.trigger('click');
    expect(wrapper.emitted('pick')).toEqual([[items[1]]]);
  });
});
