type Keys = Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'isComposing'>;

/** ⌘ ↵ (Ctrl ↵ off macOS): the shortcut the Publish and Save changes buttons show. */
export function isSubmitShortcut(e: Keys): boolean {
  return e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && !e.isComposing;
}
