import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mount } from '@vue/test-utils';
import fs from 'node:fs';
import path from 'node:path';
import PrivacyNoticePanel, { PRIVACY_NETWORK_ITEMS } from '../../src/components/PrivacyNoticePanel.vue';
import { useI18n } from '../../src/composables/useI18n';
import { a11yEnUS, a11yViVN } from '../../src/composables/a11yLabels';
import { diagnoseCupNetwork } from '../../src/components/dashboard/cup/cupOnboarding';

const VI_DIACRITIC_RE =
  /[àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđ]/i;

const TECHNICAL_JARGON_RE =
  /\b(?:LIVA_[A-Z0-9_]+|TELEGRAM_BOT_TOKEN|mcp_config\.json|127\.0\.0\.1:\d+|--remote-debugging-port)\b/;

describe('KD41 — Plain-language Privacy table & English mode parity', () => {
  beforeEach(() => {
    const { setPreviewLanguage } = useI18n();
    setPreviewLanguage('vi-VN');
  });

  afterEach(() => {
    const { setPreviewLanguage } = useI18n();
    setPreviewLanguage(null);
  });

  it('PrivacyNoticePanel shows plain-language table by default (0 env vars/filenames/ports) and keeps all 9 technical paths inside collapsed <details>', () => {
    const { setPreviewLanguage } = useI18n();

    for (const lang of ['vi-VN', 'en-US'] as const) {
      setPreviewLanguage(lang);
      const wrapper = mount(PrivacyNoticePanel);

      const plainTable = wrapper.get('[data-testid="privacy-network-plain-table"]');
      const plainRows = plainTable.findAll('tbody tr');
      expect(plainRows).toHaveLength(PRIVACY_NETWORK_ITEMS.length);
      expect(plainRows.length).toBe(9);

      const plainText = plainTable.text();
      expect(plainText).not.toMatch(TECHNICAL_JARGON_RE);

      const techDetails = wrapper.get('[data-testid="privacy-network-tech-details"]');
      expect(techDetails.attributes('open')).toBeUndefined();

      const techRows = techDetails.findAll('tbody tr');
      expect(techRows).toHaveLength(PRIVACY_NETWORK_ITEMS.length);
      const techText = techDetails.text();
      for (const expected of [
        'huggingface.co',
        'api.open-meteo.com',
        'ipwho.is',
        'api.telegram.org',
        'mcp_config.json',
        'LIVA_OPENAI_PORT',
        'LIVA_CUP_ENABLE',
        'www.messenger.com',
      ]) {
        expect(techText).toContain(expected);
      }

      if (lang === 'en-US') {
        expect(wrapper.text()).not.toMatch(VI_DIACRITIC_RE);
      }
      wrapper.unmount();
    }
  });

  it('en-US dictionary (useI18n.ts + a11yLabels.ts) has 0 Vietnamese diacritic leaks and 100% key parity with vi-VN', () => {
    const i18nPath = path.resolve(__dirname, '../../src/composables/useI18n.ts');
    const src = fs.readFileSync(i18nPath, 'utf8');
    const enStart = src.indexOf('const enUS = {');
    const viStart = src.indexOf('const viVN = {');
    const dictStart = src.indexOf('const dictionaries:');
    expect(enStart).toBeGreaterThan(-1);
    expect(viStart).toBeGreaterThan(enStart);
    expect(dictStart).toBeGreaterThan(viStart);

    const enBlock = src.slice(enStart, viStart);
    const viBlock = src.slice(viStart, dictStart);
    const keyRe = /^\s*([a-zA-Z0-9_]+)\s*:/gm;
    const enKeys = new Set([...enBlock.matchAll(keyRe)].map((m) => m[1]));
    const viKeys = new Set([...viBlock.matchAll(keyRe)].map((m) => m[1]));

    expect(enKeys.size).toBeGreaterThan(800);
    expect([...viKeys].filter((k) => !enKeys.has(k))).toEqual([]);
    expect([...enKeys].filter((k) => !viKeys.has(k))).toEqual([]);

    const enLeaks: string[] = [];
    for (const line of enBlock.split(/\r?\n/)) {
      const code = line.replace(/\/\/.*$/, '');
      if (!code.trim()) continue;
      // Exclude intentional Vietnamese language name option ("Tiếng Việt")
      const cleaned = code.replace(/Tiếng Việt/g, '');
      if (VI_DIACRITIC_RE.test(cleaned)) {
        enLeaks.push(code.trim());
      }
    }
    for (const [k, v] of Object.entries(a11yEnUS)) {
      if (VI_DIACRITIC_RE.test(v)) {
        enLeaks.push(`a11yEnUS.${k}: ${v}`);
      }
    }
    expect(Object.keys(a11yViVN).filter((k) => !(k in a11yEnUS))).toEqual([]);
    expect(enLeaks).toEqual([]);
  });

  it('diagnoseCupNetwork renders clean English without Vietnamese diacritics when en-US is active', () => {
    const { setPreviewLanguage, t } = useI18n();
    setPreviewLanguage('en-US');

    const cases = [
      diagnoseCupNetwork(null, t),
      diagnoseCupNetwork({ enabled: false, running: false, bindAddr: null, serverFingerprint: null, connected: false, activeDeviceId: null, activeDeviceName: null, pairingOpen: false, pairedDevices: [], lastPresence: null }, t),
      diagnoseCupNetwork({ enabled: true, running: false, bindAddr: null, serverFingerprint: null, connected: false, activeDeviceId: null, activeDeviceName: null, pairingOpen: false, pairedDevices: [], lastPresence: null, startupError: 'Network profile is Public' }, t),
      diagnoseCupNetwork({ enabled: true, running: true, bindAddr: '127.0.0.1:9443', serverFingerprint: null, connected: false, activeDeviceId: null, activeDeviceName: null, pairingOpen: false, pairedDevices: [], lastPresence: null }, t),
      diagnoseCupNetwork({ enabled: true, running: true, bindAddr: '192.168.1.42:9443', serverFingerprint: null, connected: false, activeDeviceId: null, activeDeviceName: null, pairingOpen: false, pairedDevices: [], lastPresence: null }, t),
    ];

    for (const diag of cases) {
      const joined = [diag.headline, diag.detail, ...diag.fixSteps].join('\n');
      expect(joined).not.toMatch(VI_DIACRITIC_RE);
    }
  });
});
