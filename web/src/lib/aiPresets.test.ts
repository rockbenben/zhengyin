import { describe, it, expect } from 'vitest';
import { AI_PRESETS, endpointResourcesFor, visibleAiPresets, WEB_AI_PROTOCOLS } from './aiPresets.js';

describe('AI 预置', () => {
  it('只暴露本应用支持的协议', () => {
    for (const p of AI_PRESETS) expect(WEB_AI_PROTOCOLS).toContain(p.protocol);
  });

  it('不展示 gemini-openai（跟原生 Gemini 重复）', () => {
    expect(AI_PRESETS.some((p) => p.providerKey === 'gemini-openai')).toBe(false);
  });

  it('hidden 的订阅套餐默认藏起来，当前仍选中该服务商时留住', () => {
    expect(visibleAiPresets(false)).toEqual(AI_PRESETS.filter((p) => !p.hidden));
    for (const hidden of AI_PRESETS.filter((p) => p.hidden)) {
      expect(visibleAiPresets(false, hidden.providerKey)).toContain(hidden);
    }
  });

  it('recognizes the saved OpenCode Go URL only for the matching protocol', () => {
    const legacy = 'https://opencode.ai/zen/go/v1';
    expect(endpointResourcesFor(legacy, 'openai')?.providerKey).toBe('opencodeGo');
    expect(endpointResourcesFor(legacy, 'anthropic')).toBeUndefined();
  });

  it('only suggests models for the actual endpoint and protocol', () => {
    expect(endpointResourcesFor('https://api.anthropic.com/v1', 'openai')).toBeUndefined();
    expect(endpointResourcesFor('https://opencode.ai/zen/GO/v1', 'openai')).toBeUndefined();
    expect(endpointResourcesFor('https://proxy.invalid/v1', 'openai')).toBeUndefined();
  });
});

import { PROVIDER_CATALOG } from '../vendor/providerCatalog.generated.js';

it('uses the selected endpoint credentials rather than the default region', () => {
  const provider = PROVIDER_CATALOG.find(p => p.protocol === 'openai' && p.endpoints.some(e => e.apiKeyUrl))!;
  const endpoint = provider.endpoints.find(e => e.apiKeyUrl)!;
  expect(endpointResourcesFor(endpoint.baseUrl, 'openai')?.apiKeyUrl).toBe(endpoint.apiKeyUrl);
});
