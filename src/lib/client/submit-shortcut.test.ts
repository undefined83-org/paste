import { describe, expect, it } from 'vitest';
import { isSubmitShortcut } from './submit-shortcut';

const key = (over: Partial<KeyboardEvent> = {}) =>
  ({ key: 'Enter', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false, ...over }) as KeyboardEvent;

describe('isSubmitShortcut', () => {
  it('accepts Cmd+Enter and Ctrl+Enter', () => {
    expect(isSubmitShortcut(key({ metaKey: true }))).toBe(true);
    expect(isSubmitShortcut(key({ ctrlKey: true }))).toBe(true);
  });
  it('ignores a plain Enter, other keys, extra modifiers and IME composition', () => {
    expect(isSubmitShortcut(key())).toBe(false);
    expect(isSubmitShortcut(key({ key: 'a', metaKey: true }))).toBe(false);
    expect(isSubmitShortcut(key({ metaKey: true, shiftKey: true }))).toBe(false);
    expect(isSubmitShortcut(key({ ctrlKey: true, altKey: true }))).toBe(false);
    expect(isSubmitShortcut(key({ metaKey: true, isComposing: true }))).toBe(false);
  });
});
