import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { App } from '@/app/App';
import { installTestBridge } from '@/app/testMode';
import { installDebugHandle } from '@/kernel/singleton';

installDebugHandle();
// `/?test=1` publishes the parity harness bridge (development only).
installTestBridge();

const container = document.getElementById('root');
if (!container) throw new Error('#root is missing from index.html');

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
