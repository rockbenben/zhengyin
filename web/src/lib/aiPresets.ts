import { findCatalogEndpointMatch, PROVIDER_CATALOG, type CatalogProvider } from '../vendor/providerCatalog.generated.js';

export const WEB_AI_PROTOCOLS = ['openai', 'anthropic', 'gemini'] as const;
export type WebAiProtocol = typeof WEB_AI_PROTOCOLS[number];

export interface AiPreset {
  label: string;
  /** 去掉动作路径的 base */
  base: string;
  /** 设置里这条记录用的键（目录 provider key，或 custom:<地址>） */
  providerKey: string;
  protocol: WebAiProtocol;
  model: string;
  hidden?: true;
}

const DISPLAY: Record<string, string> = {
  siliconflow: '硅基流动',
  volcengine: '字节方舟 Coding Plan',
  alibaba: '阿里百炼 Token Plan',
};

/** 上游为「只讲 Chat Completions 的消费方」合成的 OpenAI 兼容面；本仓有原生 Gemini */
const SKIP = new Set(['gemini-openai']);
const isLocal = (url: string) => /^https?:\/\/(127\.0\.0\.1|localhost)([:/]|$)/.test(url);

const supported = (p: CatalogProvider): p is CatalogProvider & { protocol: WebAiProtocol } =>
  (WEB_AI_PROTOCOLS as readonly string[]).includes(p.protocol) && p.endpoints.length > 0;

function preset(label: string, provider: CatalogProvider & { protocol: WebAiProtocol }, endpoint: CatalogProvider['endpoints'][number], providerKey: string): AiPreset {
  return {
    label: isLocal(endpoint.url) ? `${label}（本机）` : label,
    base: endpoint.baseUrl,
    providerKey,
    protocol: provider.protocol,
    model: provider.defaultModel ?? '',
    ...(provider.hidden ? { hidden: true as const } : {}),
  };
}

/**
 * 服务商预置。一家一条记录，默认取目录里的第一个端点。
 * 当前配置实际使用的地址由目录解析；旧地址仍可使用，但不另建预置。
 * 例外：端点自己带 docs 的（目录里 `llm` 那组本机运行时）每一个都是独立产品，
 * 各自建一条记录，键用 `custom:<地址>`。
 */
export const AI_PRESETS: readonly AiPreset[] = PROVIDER_CATALOG
  .filter(supported)
  .filter((p) => !SKIP.has(p.key))
  .flatMap((p) => {
    if (p.endpoints.length > 1 && p.endpoints.every((e) => !!e.docs)) {
      return p.endpoints.map((e) => preset(e.label, p, e, `custom:${e.url}`));
    }
    return [preset(DISPLAY[p.key] ?? p.label, p, p.endpoints[0]!, p.key)];
  });

export function visibleAiPresets(showHidden: boolean, currentProviderKey?: string): readonly AiPreset[] {
  if (showHidden) return AI_PRESETS;
  return AI_PRESETS.filter((p) => !p.hidden || p.providerKey === currentProviderKey);
}

function localEndpointMatch(url: string, protocol: WebAiProtocol) {
  if (protocol !== 'openai' || !isLocal(url.trim())) return undefined;
  const provider = PROVIDER_CATALOG.find((p) => p.key === 'llm');
  const norm = (value: string) => value.trim().replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
  const endpoint = provider?.endpoints.find((ep) => isLocal(ep.url) && norm(ep.url) === norm(url));
  return provider && endpoint ? { provider, endpoint } : undefined;
}

/** Resolve docs and models against the active address/protocol, not the saved preset ID. */
export function endpointResourcesFor(url: string, protocol: WebAiProtocol) {
  const match = findCatalogEndpointMatch(url, protocol) ?? localEndpointMatch(url, protocol);
  if (!match || SKIP.has(match.provider.key)) return undefined;
  const { provider, endpoint } = match;
  return {
    providerKey: provider.key,
    docs: endpoint?.docs ?? provider.docs,
    apiKeyUrl: endpoint?.apiKeyUrl ?? provider.apiKeyUrl,
    defaultModel: provider.defaultModel,
    models: provider.models,
  };
}
