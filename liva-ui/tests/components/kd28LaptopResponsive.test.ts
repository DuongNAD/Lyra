import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const UI_ROOT = path.resolve(__dirname, '../..');
const REPO_ROOT = path.resolve(UI_ROOT, '..');

const read = (relFromRepo: string) =>
  fs.readFileSync(path.join(REPO_ROOT, relFromRepo), 'utf8');

describe('KD28 — Khả năng hiển thị trên màn hình laptop (1366×768 & 1920×1080 tỉ lệ 125%/150%)', () => {
  it('cửa sổ Dashboard trong tauri.conf.json mở vừa màn 1920×1080@150% (1280×720) và thu gọn được cho 1366×768@150% (911×512)', () => {
    const conf = JSON.parse(read('liva-desktop/src-tauri/tauri.conf.json'));
    const dash = conf.app.windows.find((w: { label: string }) => w.label === 'dashboard');
    expect(dash).toBeDefined();
    expect(dash.width).toBeLessThanOrEqual(1120);
    expect(dash.height).toBeLessThanOrEqual(700);
    expect(dash.minWidth).toBeLessThanOrEqual(800);
    expect(dash.minHeight).toBeLessThanOrEqual(480);
  });

  it('setup.css ghim thanh nút hành động (.hang) trên màn hình thấp để nút Tải và Bỏ qua không bị đẩy khuất', () => {
    const css = read('liva-ui/public/setup.css');
    expect(css).toMatch(/@media\s*\(max-height:\s*700px\)/);
    expect(css).toMatch(/\.hang\s*\{[^}]*position:\s*sticky;[^}]*bottom:\s*0;/s);
  });

  it('OnboardingForm.vue, StatusBar.vue, Sidebar.vue và dashboard.css có điểm ngắt gọn cho chiều cao <= 680px', () => {
    const onboarding = read('liva-ui/src/components/dashboard/OnboardingForm.vue');
    const statusbar = read('liva-ui/src/components/dashboard/StatusBar.vue');
    const sidebar = read('liva-ui/src/components/dashboard/Sidebar.vue');
    const dashCss = read('liva-ui/src/dashboard.css');

    expect(onboarding).toMatch(/@media\s*\(max-height:\s*680px\)/);
    expect(onboarding).toContain('--statusbar-reserve: 36px');
    expect(statusbar).toMatch(/@media\s*\(max-height:\s*680px\)/);
    expect(statusbar).toContain('text-overflow: ellipsis');
    expect(sidebar).toContain('white-space: normal');
    expect(sidebar).toMatch(/@media\s*\(max-height:\s*680px\)/);
    expect(dashCss).toContain('--titlebar-height: 32px');
  });

  it('MemoryViewer, SkillsView và SystemView xử lý tràn ngang / dính chữ trên màn hình laptop hẹp', () => {
    const memory = read('liva-ui/src/components/dashboard/MemoryViewer.vue');
    const skills = read('liva-ui/src/components/dashboard/SkillsView.vue');
    const system = read('liva-ui/src/components/dashboard/SystemView.vue');

    expect(memory).toMatch(/\.facts-toolbar\s+\.search-box\s*\{[^}]*flex:\s*1\s+1\s+260px/s);
    expect(skills).toMatch(/\.skill-store-list\s+li\s*\{[^}]*gap:/s);
    expect(system).toMatch(/@media\s*\(max-width:\s*1024px\)/);
  });
});
