import { useEffect, useId, useRef, useState } from 'react';
import {
  Alert, AutoComplete, Button, Card, Checkbox, Flex, Input, Radio, Select, Space, Spin, Tag, Typography, message,
} from 'antd';
import { api } from '../api';
import type {
  AiCliKind, AiEndpointRecord, AiMode, AiProtocol, AiSettings, AiStatusInfo, AiTestResult,
} from '../types';
import { AI_PRESETS, endpointResourcesFor, visibleAiPresets } from '../lib/aiPresets';
import { clearAiDraft, getAiDraft, setAiDraft } from '../lib/aiDraft';
import { getPreference, setPreference, SHOW_PLANS_KEY } from '../lib/preferences';

const CLI_LABELS: Record<AiCliKind, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  gemini: 'Gemini CLI',
  agy: 'Antigravity',
  custom: '自定义命令',
};

const PROTOCOL_LABELS: Record<AiProtocol, string> = {
  openai: 'OpenAI 兼容',
  anthropic: 'Anthropic',
  gemini: 'Gemini',
};

const URL_HINTS: Record<AiProtocol, string> = {
  openai: '支持 Base URL 或完整的 Chat Completions 地址。',
  anthropic: '支持 Base URL 或完整的 /v1/messages 地址。',
  gemini: '填写 Gemini API 的 Base URL。',
};

/**
 * 推理档位。空串 = 不传这个参数，用命令行工具自己的默认。
 *
 * 与服务端 server/src/ai/settings.ts 的 AI_CLI_EFFORTS 一一对应。
 */
const CLI_EFFORT_OPTIONS: { value: string; label: string }[] = [
  { value: '', label: '用它自己的默认' },
  { value: 'low', label: '低（快）' },
  { value: 'medium', label: '中' },
  { value: 'high', label: '高' },
  { value: 'xhigh', label: '极高' },
  { value: 'max', label: '最大' },
];

const HAS_SUBSCRIPTION_PLANS = AI_PRESETS.some((p) => p.hidden);
const PRESETS_BY_KEY = new Map(AI_PRESETS.map((preset) => [preset.providerKey, preset]));

const hostOf = (url: string): string => {
  try { return new URL(url).host; } catch { return ''; }
};
const originOf = (url: string): string => {
  try { return new URL(url).origin; } catch { return ''; }
};

/**
 * 设置页里的「AI 讲解」。
 *
 * 这一块负责四件事：选服务商、填地址/模型/密钥、切命令行、以及**把同意与否说清楚**。
 * 同意不是形式：勾上之后发音档案、相关笔记和这次的错误会被发到所选的服务，
 * 所以它单独一行、默认不勾，而且不勾时「测试连接」根本不会发请求。
 */
export default function AiSettingsSection() {
  const [settings, setSettings] = useState<AiSettings | null>(null);
  const [savedEndpointId, setSavedEndpointId] = useState('');
  const [status, setStatus] = useState<AiStatusInfo | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<AiTestResult | null>(null);
  const [showPlans, setShowPlans] = useState(() => getPreference(SHOW_PLANS_KEY) === 'on');
  const originalOrigins = useRef<Record<string, string>>({});
  const providerId = useId();
  const modelId = useId();

  useEffect(() => {
    Promise.all([api.aiSettings(), api.aiStatus()])
      .then(([s, st]) => {
        // 有草稿就用草稿——那是用户自己刚改的、还没保存的那一份。
        setSettings(getAiDraft() ?? s);
        setSavedEndpointId(s.endpointId);
        setStatus(st);
        originalOrigins.current = Object.fromEntries(
          Object.entries(s.endpoints).map(([k, v]) => [k, originOf(v.baseUrl)]),
        );
      })
      .catch((e) => setLoadError(e instanceof Error ? e.message : '读取 AI 设置失败'));
  }, []);

  if (loadError) {
    return <Alert type="error" showIcon message="读取 AI 设置失败" description={loadError} />;
  }
  if (!settings || !status) return <Card><Spin /></Card>;

  /**
   * 改设置 = 改草稿。
   *
   * 草稿写在模块级（见 `lib/aiDraft.ts`），所以切组再切回来，用户的输入还在。
   * 用它统一收口，是为了让「改了东西」只有这一条路——漏一条就等于那份改动会丢。
   */
  const edit = (fn: (s: AiSettings) => AiSettings): void => {
    setSettings((s) => {
      if (!s) return s;
      const next = fn(s);
      setAiDraft(next);
      return next;
    });
  };

  const setMode = (mode: AiMode) => {
    edit((s) => ({ ...s, mode }));
    setErr(null);
    setTestResult(null);
  };

  const patchCli = (patch: Partial<AiSettings['cli']>) => {
    edit((s) => ({ ...s, cli: { ...s.cli, ...patch } }));
    setErr(null);
  };

  const patchActive = (patch: Partial<AiEndpointRecord>) => {
    edit((s) => {
      const cur = s.endpoints[s.endpointId];
      if (!cur) return s;
      return { ...s, endpoints: { ...s.endpoints, [s.endpointId]: { ...cur, ...patch } } };
    });
    setErr(null);
  };

  /** 切过去时保留各家自己的地址/模型/密钥；第一次点某家才按预置填一份。 */
  const selectProvider = (endpointId: string) => {
    const p = PRESETS_BY_KEY.get(endpointId);
    edit((s) => {
      if (s.endpoints[endpointId]) return { ...s, endpointId };
      const endpoint: AiEndpointRecord = p
        ? { protocol: p.protocol, baseUrl: p.base, key: '', model: p.model }
        : { protocol: 'openai', baseUrl: '', key: '', model: '' };
      return {
        ...s,
        endpointId,
        endpoints: { ...s.endpoints, [endpointId]: endpoint },
      };
    });
    setErr(null);
    setTestResult(null);
  };

  async function persist(): Promise<AiSettings> {
    if (!settings) throw new Error('还没加载完');
    const next = await api.saveAiSettings(settings);
    setSettings(next);
    setSavedEndpointId(next.endpointId);
    // 保存过了，草稿就作废——服务端那份才是真的。
    clearAiDraft();
    originalOrigins.current = Object.fromEntries(
      Object.entries(next.endpoints).map(([k, v]) => [k, originOf(v.baseUrl)]),
    );
    setStatus(await api.aiStatus());
    return next;
  }

  async function save() {
    setSaving(true);
    setErr(null);
    try {
      await persist();
      message.success('AI 设置已保存');
    } catch (e) {
      setErr(e instanceof Error ? e.message : '保存失败');
    } finally {
      setSaving(false);
    }
  }

  async function test() {
    if (!settings) return;
    if (!settings.consent) {
      setErr('先勾选下面的同意项，再测试连接——不勾的话正音不会把任何资料发出去。');
      return;
    }
    setTesting(true);
    setErr(null);
    setTestResult(null);
    try {
      await persist();
      setTestResult(await api.aiTest());
    } catch (e) {
      setErr(e instanceof Error ? e.message : '连接失败');
    } finally {
      setTesting(false);
    }
  }

  const active = settings.endpoints[settings.endpointId];
  const preset = PRESETS_BY_KEY.get(settings.endpointId);
  const isCustom = settings.endpointId !== '' && !preset;
  const ready = Boolean(status?.configured && status.consent);
  const switchedMode = status.mode !== settings.mode;
  const switchedProvider = settings.mode === 'api' && settings.endpointId !== savedEndpointId;

  const availableProviders = visibleAiPresets(showPlans, settings.endpointId)
    .map((p) => ({ value: p.providerKey, label: p.label }));
  availableProviders.push({ value: 'custom', label: '自定义' });
  for (const [id, endpoint] of Object.entries(settings.endpoints)) {
    if (id !== 'custom' && !PRESETS_BY_KEY.has(id)) {
      availableProviders.push({ value: id, label: `自定义 · ${hostOf(endpoint.baseUrl) || id}` });
    }
  }
  const savedProviders = availableProviders.filter(({ value }) => Object.hasOwn(originalOrigins.current, value));
  const providerOptions = [
    { label: '已保存', options: savedProviders },
    { label: '服务商目录', options: availableProviders.filter(({ value }) => !Object.hasOwn(originalOrigins.current, value)) },
  ].filter(({ options }) => options.length > 0);
  const resources = active && endpointResourcesFor(active.baseUrl, active.protocol);
  const modelOptions = resources?.models.map((model) => ({ value: model.id, label: model.name })) ?? [];
  const knownModelIds = new Set(modelOptions.map(({ value }) => value.toLowerCase()));

  const originalOrigin = originalOrigins.current[settings.endpointId];
  const originMoved = Boolean(active?.key && originalOrigin && originOf(active.baseUrl) !== originalOrigin);

  return (
    <Card
      title={
        <Space wrap>
          <span>选一个 AI 服务</span>
          {status && (
            <Tag color={ready ? 'success' : status.configured ? 'warning' : 'default'}>
              {ready ? '已就绪' : status.configured ? '还差同意' : '未配置'}
            </Tag>
          )}
        </Space>
      }
    >
      <Space direction="vertical" size="middle" style={{ width: '100%' }}>
        <Typography.Paragraph type="secondary" className="measure" style={{ marginBottom: 0 }}>
          {'配了之后，词条页能讲解「这个音为什么难」，也能把结论写成笔记。不配照样能用：'}
          {'查词、真人发音、逐音素评测和复习都在本机跑。'}
        </Typography.Paragraph>

        <Typography.Text type={ready ? 'success' : 'secondary'}>
          {ready
            ? `已就绪：${status.provider}`
            : status.configured
              ? `已经找到 ${status.provider}，但还没同意把它需要的资料发出去。`
              : `还差一步：${status.reason ?? '还没配好'}`}
        </Typography.Text>

        <Radio.Group aria-label="讲解方式" value={settings.mode} onChange={(e) => setMode(e.target.value as AiMode)}>
          <Radio value="api">调接口</Radio>
          <Radio value="cli">用本机命令行</Radio>
        </Radio.Group>

        {(switchedMode || switchedProvider) && (
          <Typography.Text type="warning" className="measure" style={{ fontSize: 13 }}>
            {switchedMode ? '模式' : '服务商'}已切换，按「保存」之后才生效。
          </Typography.Text>
        )}

        {settings.mode === 'api' ? (
          <Space direction="vertical" size="middle" style={{ width: '100%' }}>
            <div>
              <Flex wrap align="baseline" justify="space-between" gap={8}>
                <Typography.Text strong><label htmlFor={providerId}>服务商</label></Typography.Text>
                {resources?.docs && <Typography.Link underline href={resources.docs} target="_blank" rel="noreferrer">API 文档</Typography.Link>}
              </Flex>
              <Select
                id={providerId}
                value={settings.endpointId || undefined}
                onChange={selectProvider}
                options={providerOptions}
                showSearch={{ optionFilterProp: ['label', 'value'] }}
                virtual={false}
                placeholder="选择或搜索服务商"
                notFoundContent="没有匹配的服务商"
                size="large"
                style={{ width: '100%', marginTop: 8 }}
              />
            </div>

            {!active ? (
              <Alert type="info" showIcon message="先选一家服务商；都不合适就点「自定义」，自己填地址。" />
            ) : (
              <>
                {isCustom && (
                  <div>
                    <Typography.Text strong>协议</Typography.Text>
                    <div style={{ marginTop: 8 }}>
                      <Select
                        aria-label="协议"
                        value={active.protocol}
                        style={{ minWidth: 200 }}
                        onChange={(v) => patchActive({ protocol: v as AiProtocol })}
                        options={Object.entries(PROTOCOL_LABELS).map(([value, label]) => ({ value, label }))}
                      />
                    </div>
                  </div>
                )}

                <div>
                  <Typography.Text strong>接口地址</Typography.Text>
                  <Input
                    aria-label="接口地址"
                    value={active.baseUrl}
                    placeholder="https://api.example.com/v1"
                    onChange={(e) => patchActive({ baseUrl: e.target.value })}
                  />
                  <Typography.Text type="secondary" style={{ fontSize: 13 }}>
                    {URL_HINTS[active.protocol]}
                  </Typography.Text>
                </div>

                <div>
                  <Typography.Text strong><label htmlFor={modelId}>模型</label></Typography.Text>
                  <div style={{ marginTop: 8 }}>
                    {modelOptions.length === 0 ? (
                      <Input
                        id={modelId}
                        value={active.model}
                        placeholder="输入模型 ID"
                        autoComplete="off"
                        spellCheck={false}
                        style={{ flex: 1, minWidth: 0 }}
                        onChange={(e) => patchActive({ model: e.target.value })}
                      />
                    ) : (
                      <AutoComplete
                        id={modelId}
                        value={active.model}
                        placeholder="选择或输入模型 ID"
                        showSearch={{
                          filterOption: (input, option) => {
                            const query = input.trim().toLowerCase();
                            return knownModelIds.has(query) || !!option && (
                              option.value.toLowerCase().includes(query) || option.label.toLowerCase().includes(query)
                            );
                          },
                        }}
                        virtual={false}
                        defaultActiveFirstOption={false}
                        size="large"
                        style={{ width: '100%' }}
                        options={modelOptions}
                        onChange={(model) => patchActive({ model })}
                        optionRender={({ data }) => (
                          <div style={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
                            <span>{data.label}{data.value === resources?.defaultModel && ' · 默认'}</span>
                            {data.label !== data.value && (
                              <Typography.Text type="secondary" style={{ display: 'block', fontSize: 12 }}>
                                {data.value}
                              </Typography.Text>
                            )}
                          </div>
                        )}
                      >
                        <Input spellCheck={false} />
                      </AutoComplete>
                    )}
                    {modelOptions.length > 0 && (
                      <Typography.Text type="secondary" style={{ fontSize: 13 }}>
                        可按名称或 ID 搜索，也可以直接输入模型 ID。
                      </Typography.Text>
                    )}
                  </div>
                </div>

                <div>
                  <Flex wrap align="baseline" gap={8}>
                    <Typography.Text strong>密钥</Typography.Text>
                    {resources?.apiKeyUrl && <Typography.Link underline href={resources.apiKeyUrl} target="_blank" rel="noreferrer">获取密钥</Typography.Link>}
                  </Flex>
                  {/* 普通输入框，不是密码框：服务端只回打码后的值，用密码框会把它整串
                      变成圆点，反而看不到「末四位」——而那句话就写在下面。 */}
                  <Input
                    aria-label="密钥"
                    value={active.key}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="粘贴 API key"
                    onChange={(e) => patchActive({ key: e.target.value })}
                  />
                  <Typography.Text type="secondary" style={{ fontSize: 13 }}>
                    只显示末四位；不动它就保留原来那把。密钥只存在这台机器上。
                  </Typography.Text>
                </div>

                {originMoved && (
                  <Alert
                    type="warning"
                    showIcon
                    message="接口域名、端口或通信协议已变更"
                    description="保存时服务端会清空原来的密钥，避免把旧服务商的 key 发到新地址；需要重填一次。"
                  />
                )}
              </>
            )}
            {HAS_SUBSCRIPTION_PLANS && (
              <details>
                <summary>{showPlans ? '高级选项 · 已显示套餐节点' : '高级选项'}</summary>
                <Checkbox
                  checked={showPlans}
                  onChange={(e) => {
                    setShowPlans(e.target.checked);
                    setPreference(SHOW_PLANS_KEY, e.target.checked ? 'on' : 'off');
                  }}
                >
                  显示订阅套餐接口
                </Checkbox>
                <Typography.Text type="secondary" className="measure" style={{ fontSize: 13 }}>
                  套餐接口仅限在允许的 AI 编程工具中交互式使用。超出使用范围可能导致订阅停用，或账号、密钥被封禁。
                </Typography.Text>
              </details>
            )}
          </Space>
        ) : (
          <Space direction="vertical" size="middle" style={{ width: '100%' }}>
            <div>
              <Typography.Text strong>命令行工具</Typography.Text>
              <div style={{ marginTop: 8 }}>
                <Select
                  aria-label="命令行工具"
                  value={settings.cli.kind}
                  style={{ minWidth: 200 }}
                  onChange={(v) => patchCli({ kind: v as AiCliKind })}
                  options={Object.entries(CLI_LABELS).map(([value, label]) => ({ value, label }))}
                />
              </div>
            </div>

            <div>
              <Typography.Text strong>可执行文件路径</Typography.Text>
              <Input
                aria-label="命令行路径"
                value={settings.cli.path}
                placeholder="留空就用 PATH 上的那个"
                onChange={(e) => patchCli({ path: e.target.value })}
              />
            </div>

            {settings.cli.kind === 'custom' && (
              <div>
                <Typography.Text strong>参数</Typography.Text>
                <Input.TextArea
                  aria-label="自定义参数"
                  value={settings.cli.customArgs}
                  rows={2}
                  placeholder="用 {prompt} 表示提示词要放的位置；不写就追加在最后"
                  onChange={(e) => patchCli({ customArgs: e.target.value })}
                />
              </div>
            )}

            {settings.cli.kind === 'agy' && (
              <>
                <div>
                  <Typography.Text strong>推理档位</Typography.Text>
                  <div style={{ marginTop: 8 }}>
                    <Select
                      aria-label="推理档位"
                      value={settings.cli.effort}
                      style={{ minWidth: 200 }}
                      onChange={(v) => patchCli({ effort: v })}
                      options={CLI_EFFORT_OPTIONS}
                    />
                  </div>
                  <Typography.Text type="secondary" style={{ fontSize: 13 }}>
                    {'Antigravity 默认拿的是带思考的档——回一句「OK」也要先想一遍（实测要等近十秒）。'}
                    {'调到「低」会快一些，讲解的质量也会差一点。'}
                  </Typography.Text>
                </div>
                <div>
                  <Typography.Text strong>模型</Typography.Text>
                  <Input
                    aria-label="命令行模型"
                    value={settings.cli.model}
                    placeholder="留空就用它自己配的模型"
                    onChange={(e) => patchCli({ model: e.target.value })}
                  />
                </div>
              </>
            )}

            <Typography.Text type="secondary" className="measure" style={{ fontSize: 13 }}>
              走的是本机已经装好、已经登录的工具；正音只把提示词交给它，不保存你的登录凭证。
            </Typography.Text>
          </Space>
        )}

        <Checkbox
          checked={settings.consent}
          onChange={(e) => edit((s) => ({ ...s, consent: e.target.checked }))}
        >
          我同意把发音档案、相关笔记和这次的错误发给我选的 AI 服务
        </Checkbox>

        <Space wrap>
          <Button type="primary" loading={saving} onClick={() => void save()}>
            保存
          </Button>
          <Button loading={testing} onClick={() => void test()}>
            测试连接
          </Button>
        </Space>
        <Typography.Text type="secondary" style={{ fontSize: 13 }}>
          {'改完按「保存」生效；「测试连接」会先保存再测。'}
          {settings.mode === 'cli' && '命令行模式下它用最轻的配置跑一句（不套用你上面设的模型和档位），只验这条命令行能不能连上。'}
        </Typography.Text>

        {err && <Alert type="error" showIcon message={err} />}
        {testResult?.ok && (
          <Alert
            type="success"
            showIcon
            message={`连接成功（${testResult.latencyMs ?? 0} ms）· ${testResult.provider ?? ''}`}
            description={testResult.sample ? `它回了一句：${testResult.sample}` : undefined}
          />
        )}
      </Space>
    </Card>
  );
}
