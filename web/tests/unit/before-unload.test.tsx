/**
 * RV15: closing the tab with unsaved work prompts. The listener is registered
 * once by the app shell, reads the store at event time, and is removed when the
 * owner unmounts; a clean scene never prompts.
 */
import { render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { useBeforeUnloadPrompt } from '@/app/useBeforeUnloadPrompt';
import { useSceneStore } from '@/scene/store';

function Guard() {
  useBeforeUnloadPrompt();
  return null;
}

/** Dispatch beforeunload through the window and return the event. */
function beforeUnload(): Event {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event;
}

afterEach(() => {
  useSceneStore.setState({ revision: 0, savedRevision: 0 });
});

describe('beforeunload prompt (RV15)', () => {
  it('returns the prompt only when the scene is dirty', () => {
    useSceneStore.setState({ revision: 0, savedRevision: 0 });
    const { unmount } = render(<Guard />);

    expect(beforeUnload().defaultPrevented).toBe(false);

    useSceneStore.setState({ revision: 1 });
    expect(beforeUnload().defaultPrevented).toBe(true);

    unmount();
    // The listener is gone: the scene is still dirty but nothing prompts.
    expect(beforeUnload().defaultPrevented).toBe(false);
  });
});
