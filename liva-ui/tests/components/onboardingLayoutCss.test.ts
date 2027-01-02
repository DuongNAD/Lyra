/**
 * CSS source contract, NOT a layout proof (jsdom does no layout).
 * It only stops the StatusBar size and the onboarding reserve from drifting apart.
 * Real check: serve the built UI and use document.elementFromPoint in a browser.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const source = (name: string): string =>
  readFileSync(resolve(__dirname, '../../src/components/dashboard', name), 'utf8');

const block = (css: string, selector: string): string => {
  const match = new RegExp(`\\n${selector.replace('.', '\\.')} \\{([^}]*)\\}`).exec(css);
  if (!match) throw new Error(`missing CSS rule ${selector}`);
  return match[1];
};

const px = (css: string, pattern: RegExp): number => {
  const match = pattern.exec(css);
  if (!match) throw new Error(`missing CSS value ${pattern}`);
  return Number(match[1]);
};

describe('onboarding layout CSS contract', () => {
  const onboarding = source('OnboardingForm.vue');
  const container = block(onboarding, '.onboarding-container');
  const statusbar = block(source('StatusBar.vue'), '.statusbar');

  it('ends the scroll area above the status bar', () => {
    const height = px(statusbar, /\n\s*height: (\d+)px/);
    const bottomMargin = px(statusbar, /margin: \d+(?:px)? \d+px (\d+)px/);
    expect(px(container, /--statusbar-reserve: (\d+)px/)).toBeGreaterThanOrEqual(height + bottomMargin);
    expect(container).toContain('height: calc(100% - var(--statusbar-reserve))');
    expect(container).toContain('overflow-y: auto');
  });

  it('centres with auto margins so a tall form is not clipped at the top', () => {
    expect(container).not.toMatch(/align-items: center|justify-content: center/);
    expect(block(onboarding, '.onboarding-card')).toContain('margin: auto');
  });

  it('starts the overlay below the title bar so window controls stay usable', () => {
    const app = readFileSync(resolve(__dirname, '../../src/DashboardApp.vue'), 'utf8');
    expect(block(app, '.onboarding-overlay')).toContain('inset: var(--titlebar-height, 38px) 0 0 0');
    expect(block(source('TitleBar.vue'), '.titlebar')).toContain('height: var(--titlebar-height, 38px)');
  });

  it('KD38: aligns Language and Tone columns to the top edge instead of inheriting global align-items: center', () => {
    const formRow = block(onboarding, '.form-row');
    expect(formRow).toMatch(/align-items:\s*(?:start|flex-start)/);
    expect(formRow).toContain('grid-template-columns: repeat(2, minmax(0, 1fr))');
    expect(block(onboarding, '.form-group')).toContain('margin-bottom: 0');
  });
});
