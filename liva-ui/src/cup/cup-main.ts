import { createApp } from 'vue';
import CupApp from './CupApp.vue';
import { installCupFpsMonitorIfEnabled } from './cupFpsMonitor';
import { installCupPageHideTeardown } from './cupLifecycle';

// Chỉ bật bộ nghe thụ động FPS_METRICS của avatarWorker khi URL có `?fps=1` (mặc định tắt).
installCupFpsMonitorIfEnabled();

const app = createApp(CupApp);
app.mount('#app');

// KA24: Tháo ứng dụng Vue khi trang rời/nạp lại (`pagehide`) để chạy đầy đủ `onUnmounted`
// (dừng face tracking, mic, WebSocket, và giải phóng ngữ cảnh WebGL + avatarWorker).
installCupPageHideTeardown(() => {
  app.unmount();
});
