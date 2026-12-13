/**
 * K188 DASHBOARD-CUON — Kiểm CSS tính toán & hợp đồng 1 vùng cuộn / cột
 *
 * Bảo vệ sửa lỗi Dashboard bị cắt đầu Sidebar ("Avatar") và mất phần trên trang
 * Cốc Lyra (không thể lăn chuột lên được) ở cửa sổ thấp (1280x720, 1024x640):
 *  - Sidebar có đúng 1 vùng cuộn là `.sidebar-nav` (`flex: 1`, `min-height: 0`, `overflow-y: auto`),
 *    nút không bị co (`flex-shrink: 0`), `.sidebar-footer` cố định ở đáy.
 *  - Các khung bọc `.dashboard-layout`, `.dashboard-body`, `.dashboard-content`, `.sidebar`, `body`
 *    dùng `overflow: clip` (không tạo hộp cuộn ngầm `overflow: hidden` bị `focus`/`scrollIntoView`
 *    cuộn lệch) và đặt `min-height: 0` cho mọi flex child.
 *  - Mọi trang trong Dashboard đều tự cuộn đúng 1 lớp (`overflow-y: auto`), không cuộn lồng hai lớp.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mount } from "@vue/test-utils";
import { ref, defineComponent, h } from "vue";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("url", async (importOriginal) => {
  const actual = await importOriginal<typeof import("url")>();
  return {
    ...actual,
    fileURLToPath: (u: string | URL) => {
      try {
        return actual.fileURLToPath(u);
      } catch {
        return "C:\\dummy_path";
      }
    },
  };
});

vi.mock("/liva-logo.png", () => ({ default: "liva-logo.png" }));

vi.mock("../../src/composables/useGateway", () => ({
  useGateway: () => ({
    init: vi.fn(),
    destroy: vi.fn(),
    sendMsg: vi.fn(),
    sendMsgAsync: vi.fn().mockResolvedValue({}),
    isConnected: ref(true),
    isProfileLoading: ref(false),
    gpuSetupStatus: ref(null),
    systemStatus: ref({ healthChecks: {} }),
    configData: ref({ ai: { provider: "local" } }),
    userProfile: ref({ name: "Minh" }),
    avatarModels: ref({ models3d: [], models2d: [] }),
    tasks: ref([]),
    skillsList: ref([]),
    memoryData: ref({ l0: [], l0_5: "", facts: [], events: [], vectors: [] }),
    voiceProfiles: ref([]),
    voiceStatus: ref({}),
    vieneuVoices: ref([]),
    vieneuCurrent: ref(""),
    vieneuEnabled: ref(false),
    vieneuNotice: ref(""),
  }),
}));

import Sidebar from "../../src/components/dashboard/Sidebar.vue";
import DashboardApp from "../../src/DashboardApp.vue";
import UnderDevelopmentView from "../../src/components/dashboard/UnderDevelopmentView.vue";

const SRC_ROOT = resolve(__dirname, "../../src");

function readStyleBlock(relPath: string): string {
  const raw = readFileSync(resolve(SRC_ROOT, relPath), "utf8");
  const match = raw.match(/<style[^>]*>([\s\S]*?)<\/style>/);
  return match ? match[1] : raw;
}

function normalizeCssForJsdom(css: string): string {
  // Bỏ cú pháp `:deep(...)` riêng của Vue SFC để jsdom parse sạch các rule còn lại.
  return css.replace(/:deep\(([^)]+)\)/g, "$1");
}

function getCssRuleDeclarations(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?:^|[\\r\\n}])\\s*${escaped}\\s*\\{([^}]*)\\}`, "m");
  const match = css.match(re);
  return match ? match[1] : "";
}

const DASHBOARD_VIEW_FILES = [
  "components/dashboard/AvatarGallery.vue",
  "components/dashboard/AISettings.vue",
  "components/dashboard/ApiManagementView.vue",
  "components/dashboard/VoiceManagementView.vue",
  "components/dashboard/TaskManager.vue",
  "components/dashboard/UnderDevelopmentView.vue",
  "components/dashboard/MemoryViewer.vue",
  "components/dashboard/SkillsView.vue",
  "components/dashboard/SystemView.vue",
  "components/dashboard/VisionView.vue",
  "components/dashboard/ReportsView.vue",
  "components/dashboard/CupView.vue",
  "components/dashboard/UserProfile.vue",
  "components/dashboard/SettingsView.vue",
];

describe("K188 DASHBOARD-CUON — hợp đồng vùng cuộn và CSS tính toán", () => {
  const injectedStyles: HTMLStyleElement[] = [];

  function injectCss(css: string) {
    const el = document.createElement("style");
    el.textContent = normalizeCssForJsdom(css);
    document.head.appendChild(el);
    injectedStyles.push(el);
  }

  beforeEach(() => {
    document.body.innerHTML = "";
  });

  afterEach(() => {
    for (const el of injectedStyles.splice(0)) {
      el.remove();
    }
    document.body.innerHTML = "";
  });

  it("Sidebar.vue tính toán đúng overflow-y: auto, min-height: 0 cho .sidebar-nav và flex-shrink: 0 cho nút & footer", () => {
    const sidebarCss = readStyleBlock("components/dashboard/Sidebar.vue");
    injectCss(sidebarCss);

    const wrapper = mount(Sidebar, {
      props: { activePage: "cup" },
      attachTo: document.body,
    });

    const sidebarEl = wrapper.find(".sidebar").element as HTMLElement;
    const navEl = wrapper.find(".sidebar-nav").element as HTMLElement;
    const footerEl = wrapper.find(".sidebar-footer").element as HTMLElement;
    const firstBtn = wrapper.find(".sidebar-nav .sidebar-btn").element as HTMLElement;

    const sidebarCS = window.getComputedStyle(sidebarEl);
    const navCS = window.getComputedStyle(navEl);
    const footerCS = window.getComputedStyle(footerEl);
    const btnCS = window.getComputedStyle(firstBtn);

    // Khung sidebar: flex cột, min-height: 0, không tạo hộp cuộn ngầm overflow: hidden
    expect(sidebarCS.display).toBe("flex");
    expect(sidebarCS.flexDirection).toBe("column");
    expect(sidebarCS.minHeight).toBe("0px");
    expect(getCssRuleDeclarations(sidebarCss, ".sidebar")).toMatch(/overflow:\s*clip\b/);

    // Vùng cuộn duy nhất của cột trái: .sidebar-nav
    expect(navCS.overflowY).toBe("auto");
    expect(navCS.overflowX).toBe("hidden");
    expect(navCS.minHeight).toBe("0px");
    expect(navCS.flexGrow).toBe("1");

    // Nút điều hướng giữ nguyên chiều cao (không bị co ép khi viewport thấp) và tràn đúng 100% chiều rộng cột
    expect(btnCS.flexShrink).toBe("0");
    expect(btnCS.width).toBe("100%");

    // Nút Cài đặt ở chân sidebar luôn cố định, không bị đẩy khuất
    expect(footerCS.flexShrink).toBe("0");

    wrapper.unmount();
  });

  it("DashboardApp.vue & dashboard.css đặt min-height: 0 và overflow: clip (không dùng overflow: hidden gây cuộn ngầm)", () => {
    const appCss = readStyleBlock("DashboardApp.vue");
    const baseCss = readFileSync(resolve(SRC_ROOT, "dashboard.css"), "utf8");
    injectCss(baseCss);
    injectCss(appCss);

    const EmptyStub = defineComponent({ render: () => h("div", { class: "stub-view" }) });
    const wrapper = mount(DashboardApp, {
      attachTo: document.body,
      global: {
        stubs: {
          TitleBar: EmptyStub,
          Sidebar: EmptyStub,
          StatusBar: EmptyStub,
          ToastContainer: EmptyStub,
          AvatarGallery: EmptyStub,
          OnboardingForm: EmptyStub,
        },
      },
    });

    const layoutEl = wrapper.find(".dashboard-layout").element as HTMLElement;
    const bodyEl = wrapper.find(".dashboard-body").element as HTMLElement;
    const contentEl = wrapper.find(".dashboard-content").element as HTMLElement;

    const layoutCS = window.getComputedStyle(layoutEl);
    const bodyCS = window.getComputedStyle(bodyEl);
    const contentCS = window.getComputedStyle(contentEl);

    // Kiểm CSS tính toán qua getComputedStyle
    expect(layoutCS.display).toBe("flex");
    expect(layoutCS.flexDirection).toBe("column");
    expect(bodyCS.display).toBe("flex");
    expect(bodyCS.minHeight).toBe("0px");
    expect(bodyCS.minWidth).toBe("0px");
    expect(contentCS.display).toBe("flex");
    expect(contentCS.flexDirection).toBe("column");
    expect(contentCS.minHeight).toBe("0px");
    expect(contentCS.minWidth).toBe("0px");

    // Chặn tuyệt đối hồi quy overflow: hidden (tạo hộp cuộn ngầm) và overflow-y: auto trên .dashboard-content (cuộn lồng 2 lớp)
    for (const sel of [".dashboard-layout", ".dashboard-body", ".dashboard-content"]) {
      const decl = getCssRuleDeclarations(appCss, sel);
      expect(decl, `${sel} phải dùng overflow: clip`).toMatch(/overflow:\s*clip\b/);
      expect(decl, `${sel} không được dùng overflow: hidden`).not.toMatch(/overflow(?:-y)?:\s*hidden\b/);
      expect(decl, `${sel} không được tự cuộn để tránh cuộn lồng 2 lớp`).not.toMatch(/overflow(?:-y)?:\s*(?:auto|scroll)\b/);
    }

    const bodyRule = getCssRuleDeclarations(baseCss, "body");
    expect(bodyRule).toMatch(/overflow:\s*clip\b/);
    expect(bodyRule).not.toMatch(/overflow:\s*hidden\b/);

    wrapper.unmount();
  });

  it("UnderDevelopmentView và toàn bộ 14 trang Dashboard đều khai báo đúng 1 lớp cuộn overflow-y: auto ở gốc", () => {
    const underDevCss = readStyleBlock("components/dashboard/UnderDevelopmentView.vue");
    injectCss(underDevCss);

    const wrapper = mount(UnderDevelopmentView, {
      props: { titleKey: "nav_bi" },
      attachTo: document.body,
    });
    const rootEl = wrapper.find(".page-content").element as HTMLElement;
    const cs = window.getComputedStyle(rootEl);
    expect(cs.overflowY).toBe("auto");
    expect(cs.height).toBe("100%");
    wrapper.unmount();

    for (const relPath of DASHBOARD_VIEW_FILES) {
      const styleBlock = readStyleBlock(relPath);
      expect(styleBlock, `${relPath} phải có overflow-y: auto ở vùng cuộn gốc`).toMatch(/overflow-y:\s*auto\b/);
      expect(styleBlock, `${relPath} phải đặt height: 100% để cuộn trong khung .dashboard-content`).toMatch(/height:\s*100%/);
    }
  });
});
