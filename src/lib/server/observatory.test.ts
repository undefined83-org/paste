import { describe, expect, it } from 'vitest';
import {
  parseObservatoryConfig,
  renderObservatoryScriptTag,
  validateObservatory,
} from './observatory';

describe('observatory config', () => {
  it('defaults to disabled with no script tag emitted', () => {
    const cfg = parseObservatoryConfig({});
    expect(cfg).toEqual({ endpoint: '', appKey: '' });
    expect(() => validateObservatory({ observatory: cfg })).not.toThrow();
    expect(renderObservatoryScriptTag(cfg)).toBe('');
  });

  it('rejects partial config and non-https endpoints', () => {
    expect(() =>
      validateObservatory({ observatory: { endpoint: 'https://obs.example/v1', appKey: '' } }),
    ).toThrow(/OBSERVATORY_ENDPOINT/);
    expect(() =>
      validateObservatory({ observatory: { endpoint: '', appKey: 'pa-test' } }),
    ).toThrow(/OBSERVATORY_APP_KEY/);
    expect(() =>
      validateObservatory({ observatory: { endpoint: 'http://obs.example/v1', appKey: 'pa-test' } }),
    ).toThrow(/https/);
  });

  it('emits escaped collector script tag when both vars are set', () => {
    const cfg = parseObservatoryConfig({
      OBSERVATORY_ENDPOINT: 'https://obs.example/v1/collect/batches',
      OBSERVATORY_APP_KEY: 'pa-test"<>',
    });
    expect(() => validateObservatory({ observatory: cfg })).not.toThrow();
    expect(renderObservatoryScriptTag(cfg)).toBe(
      '<script src="/observatory/collector.iife.js" defer data-banner="off" ' +
        'data-app-key="pa-test&quot;&lt;&gt;" ' +
        'data-endpoint="https://obs.example/v1/collect/batches"></script>',
    );
  });
});
