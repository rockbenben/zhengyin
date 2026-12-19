import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { callAi, redactUrl, sessionHeaderForUrl, type AiConfig } from './protocols.js';
import { AI_PROTOCOLS } from './settings.js';

const msg = [{ role: 'user' as const, content: 'hi' }];
const cfg = (protocol: AiConfig['protocol'], baseUrl: string): AiConfig =>
  ({ protocol, baseUrl, key: 'sk-1', model: 'm1' });

describe('协议适配', () => {
  it('服务端只支持这三家，跟 web 侧的预置表一致', () => {
    expect([...AI_PROTOCOLS]).toEqual(['openai', 'anthropic', 'gemini']);
    const web = readFileSync(
      join(import.meta.dirname, '..', '..', '..', 'web', 'src', 'lib', 'aiPresets.ts'),
      'utf8',
    );
    expect(web).toContain("export const WEB_AI_PROTOCOLS = ['openai', 'anthropic', 'gemini'] as const;");
  });

  it('openai：POST /chat/completions + Bearer，取 content', async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: 'ok' } }],
    }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
    expect(await callAi(cfg('openai', 'https://a.test/v1'), msg, { fetchFn })).toBe('ok');
    const [url, init] = (fetchFn as unknown as { mock: { calls: Array<[string, RequestInit]> } }).mock.calls[0]!;
    expect(url).toBe('https://a.test/v1/chat/completions');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk-1');
  });

  it('anthropic：base 是 /v1 时只补 /messages，不叠成 /v1/v1，且无 system 时省略字段', async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({
      content: [{ type: 'thinking', thinking: '…' }, { type: 'text', text: 'ok' }],
    }), { status: 200 })) as unknown as typeof fetch;
    expect(await callAi(cfg('anthropic', 'https://api.anthropic.com/v1'), msg, { fetchFn })).toBe('ok');
    const [url, init] = (fetchFn as unknown as { mock: { calls: Array<[string, RequestInit]> } }).mock.calls[0]!;
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    expect((init.headers as Record<string, string>)['x-api-key']).toBe('sk-1');
    expect('system' in JSON.parse(String(init.body))).toBe(false);
  });

  it('gemini：走 x-goog-api-key 头且过滤 thought 分片', async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ thought: true, text: 'reasoning' }, { text: 'ok' }] } }],
    }), { status: 200 })) as unknown as typeof fetch;
    expect(await callAi(cfg('gemini', 'https://generativelanguage.googleapis.com/v1beta/models'), msg, { fetchFn })).toBe('ok');
    const [url, init] = (fetchFn as unknown as { mock: { calls: Array<[string, RequestInit]> } }).mock.calls[0]!;
    expect(url).toContain('/v1beta/models/m1:generateContent');
    expect(url).not.toContain('key=');
    expect((init.headers as Record<string, string>)['x-goog-api-key']).toBe('sk-1');
  });

  it('错误映射 + 脱敏', async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ error: { message: 'bad key' } }), { status: 401 })) as unknown as typeof fetch;
    await expect(callAi(cfg('openai', 'https://a.test/v1'), msg, { fetchFn })).rejects.toMatchObject({ status: 401 });
    expect(redactUrl('https://x/y?key=secret&a=1')).not.toContain('secret');
  });

  it('openai：请求体省略 max_tokens（避免 GPT-5/6 推理模型 400）', async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: 'ok' } }],
    }), { status: 200 })) as unknown as typeof fetch;
    await callAi(cfg('openai', 'https://api.openai.com/v1'), msg, { fetchFn, maxTokens: 4096 });
    const [, init] = (fetchFn as unknown as { mock: { calls: Array<[string, RequestInit]> } }).mock.calls[0]!;
    expect('max_tokens' in JSON.parse(String(init.body))).toBe(false);
  });

  it('gemini：光域名会自动补 /v1beta，带 /v1beta/models 时不重复叠路径', async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: 'ok' }] } }],
    }), { status: 200 })) as unknown as typeof fetch;
    await callAi(cfg('gemini', 'https://generativelanguage.googleapis.com'), msg, { fetchFn });
    await callAi(cfg('gemini', 'https://generativelanguage.googleapis.com/v1beta/models'), msg, { fetchFn });
    const calls = (fetchFn as unknown as { mock: { calls: Array<[string, RequestInit]> } }).mock.calls;
    expect(calls[0]![0]).toBe('https://generativelanguage.googleapis.com/v1beta/models/m1:generateContent');
    expect(calls[1]![0]).toBe('https://generativelanguage.googleapis.com/v1beta/models/m1:generateContent');
  });

  it('opencodeGo：带上 x-opencode-session 与 User-Agent，其他端点不带', async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: 'ok' } }],
    }), { status: 200 })) as unknown as typeof fetch;
    await callAi(cfg('openai', 'https://opencode.ai/zen/go/v1'), msg, { fetchFn });
    await callAi(cfg('openai', 'https://opencode.ai/zen/go/v1/chat/completions'), msg, { fetchFn });
    await callAi(cfg('openai', 'https://opencode.ai/zen/go/v1'), msg, { fetchFn, sessionId: 'sess-explicit-1' });
    await callAi(cfg('openai', 'https://opencode.ai/zen/v1'), msg, { fetchFn });

    const headersAt = (i: number) =>
      ((fetchFn as unknown as { mock: { calls: Array<[string, RequestInit]> } }).mock.calls[i]![1].headers as Record<string, string>);
    expect(headersAt(0)['x-opencode-session']).toBeTruthy();
    expect(headersAt(0)['User-Agent']).toBe('zhengyin/1.0');
    expect(headersAt(1)['x-opencode-session']).toBeTruthy();
    expect(headersAt(0)['x-opencode-session']).not.toBe(headersAt(1)['x-opencode-session']);
    expect(headersAt(2)['x-opencode-session']).toBe('sess-explicit-1');
    expect(headersAt(3)['x-opencode-session']).toBeUndefined();
    expect(headersAt(3)['User-Agent']).toBe('zhengyin/1.0');
  });

  it.each([
    ['https://opencode.ai/zen/go/v1', 'https://opencode.ai/zen/go/v1/chat/completions', true],
    ['https://opencode.ai/inference/go/openai/v1', 'https://opencode.ai/inference/go/openai/v1/chat/completions', true],
    ['https://opencode.ai/inference/openai/v1', 'https://opencode.ai/inference/openai/v1/chat/completions', false],
  ])('keeps the configured URL and plan-specific session header: %s', async (savedUrl, target, sendsSession) => {
    const legacy = JSON.parse(JSON.stringify({ ...cfg('openai', savedUrl), model: 'saved-manual-id' })) as AiConfig;
    const fetchFn = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      Response.json({ choices: [{ message: { content: 'ok' } }] }),
    );
    await expect(callAi(legacy, msg, { fetchFn, sessionId: 'saved-session' })).resolves.toBe('ok');
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe(target);
    expect(new Headers(init?.headers).get('x-opencode-session')).toBe(sendsSession ? 'saved-session' : null);
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer sk-1');
    expect(JSON.parse(String(init?.body))).toEqual({ model: 'saved-manual-id', messages: msg });
  });

  it('does not send a Go session header for another protocol on the same stored address', () => {
    expect(sessionHeaderForUrl('https://opencode.ai/zen/go/v1', 'anthropic')).toBeUndefined();
    expect(sessionHeaderForUrl('https://opencode.ai/zen/GO/v1')).toBeUndefined();
    expect(sessionHeaderForUrl('https://opencode.ai/zen/go/v1?custom=1')).toBeUndefined();
  });

  it('ships the same generated catalog to the server and web', () => {
    const readCatalog = (...parts: string[]) => readFileSync(join(import.meta.dirname, ...parts), 'utf8').replace(/\r\n/g, '\n');
    expect(readCatalog('..', 'vendor', 'providerCatalog.generated.ts')).toBe(
      readCatalog('..', '..', '..', 'web', 'src', 'vendor', 'providerCatalog.generated.ts'),
    );
  });
});
