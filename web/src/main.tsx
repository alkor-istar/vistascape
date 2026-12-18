import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { App } from '@/app/App';
import { installTestBridge } from '@/app/testMode';
import { installDebugHandle } from '@/kernel/singleton';
import { registerPwa } from '@/pwa/register';

installDebugHandle();
// `/?test=1` publishes the parity harness bridge (development only).
installTestBridge();
// Service worker (production builds only; a no-op in dev and tests).
registerPwa();

const container = document.getElementById('root');
if (!container) throw new Error('#root is missing from index.html');

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
