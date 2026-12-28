import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BbProviderSdk } from '../providers'

const doubles = vi.hoisted(() => ({
  login: vi.fn(async (_id: string) => undefined),
  launch: vi.fn(async (_task: unknown) => undefined),
  prepare: vi.fn(async () => ''),
  install: vi.fn(async (_directory: string, _signal: AbortSignal) => undefined),
}))
vi.mock('../agentLogins', () => ({
  createAgentLogins: () => ({ check: doubles.login, forget: () => {} }),
}))
vi.mock('../signInProcess', () => ({ signInProcess: doubles.launch }))
vi.mock('../../../electron/bbAccountEnv', () => ({ prepareAccountTools: doubles.prepare }))
vi.mock('../../../electron/bbRuntime', () => ({ bbProviderToolsPath: () => '/unused/skaz-audit' }))
vi.mock('../hermesInstaller', () => ({ installPrivateHermes: doubles.install }))
vi.mock('../providerNpmInstallers', () => ({
  installPrivateCodex: doubles.install, installPrivateOpenCode: doubles.install,
  CODEX_VERSION: '0.175.0', OPEN_CODE_VERSION: '2.4.5', supportsPrivateProviderInstall: () => true,
}))

import { createBbProviders } from '../providers'
import { BB_PROVIDER_IDS } from '../../../frontend/src/api/bbProviders'
import { fake } from './fakes'

const turns: Array<ReturnType<typeof createBbProviders>> = []
afterEach(async () => {
  for (const control of turns.splice(0)) { await control.close() }
  vi.clearAllMocks()
})

const item = (id: string, isDefault = false) => ({
  model: id, displayName: 'Модель ' + id, routeProviderId: 'openrouter',
  supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
  defaultReasoningEffort: 'low', isDefault,
})
const catalogReply = (ids: Array<string>) => ({
  models: ids.map((id, i) => item(id, i === 0)), selectedOnlyModels: [], modelLoadError: null,
})
const modelRequest = { action: 'models', providerId: 'acp-opencode' } as const
const fixture = () => {
  let at = 0
  const providers = BB_PROVIDER_IDS.map(id => ({ id, enabled: true, pluginEnabled: true, available: true }))
  const client: BbProviderSdk = {
    system: {
      providerStates: fake(vi.fn(async ({ providerId }: { providerId?: string }) => ({
        providers: providers.filter(p => !providerId || p.id === providerId).map(p => ({
          providerId: p.id, status: p.id === 'codex' ? 'unauthenticated' : 'not_installed',
          canInstall: true, loginCommand: null, installedVersion: null,
        })),
      }))),
    },
    providers: {
      catalog: vi.fn(async () => providers),
      models: vi.fn(async () => catalogReply(['openrouter/first'])),
      setEnabled: vi.fn(async ({ providerId, enabled }) => {
        const row = providers.find(p => p.id === providerId)
        if (row) { row.enabled = enabled }
        return providers
      }),
    },
    terminals: null,
  }
  const control = createBbProviders({
    getContext: () => ({ client, hostId: 'synthetic-host', projectId: 'synthetic-project' }),
    terminalCwd: '/unused/skaz-audit', profileDirectory: '/unused/skaz-audit', now: () => at,
  })
  turns.push(control)
  return { control, client, at: (next: number) => { at = next } }
}

describe('Локальный API провайдеров Electron (подставной SDK)', () => {
  it('переиспользует ответ до истечения его TTL, обновляет по истечении и не кеширует отказ SDK', async () => {
    const { client, control, at } = fixture()
    await control.dispatch(modelRequest)
    at(599_999)
    await control.dispatch(modelRequest)
    expect(client.providers.models).toHaveBeenCalledTimes(1)
    at(600_000)
    vi.mocked(client.providers.models).mockResolvedValueOnce({ ...catalogReply([]), modelLoadError: {} })
    expect(await control.dispatch(modelRequest)).toMatchObject({ ok: false })
    expect(await control.dispatch(modelRequest)).toMatchObject({ ok: true })
    expect(client.providers.models).toHaveBeenCalledTimes(3)
  })

  it('объединяет параллельные холодные запросы одного каталога для двух чатов', async () => {
    const { client, control } = fixture()
    const result = catalogReply(Array.from({ length: 1200 }, (_, i) => 'openrouter/model-' + i))
    vi.mocked(client.providers.models).mockResolvedValue(result)
    const [first, second] = await Promise.all([control.dispatch(modelRequest), control.dispatch(modelRequest)])
    expect(first).toEqual(second)
    expect(client.providers.models).toHaveBeenCalledTimes(1)
  })

  it('не восстанавливает старый список, если аккаунты сменились во время получения моделей', async () => {
    const { client, control } = fixture()
    let completeOld!: (value: ReturnType<typeof catalogReply>) => void
    vi.mocked(client.providers.models)
      .mockImplementationOnce(() => new Promise(resolve => { completeOld = resolve }))
      .mockResolvedValue(catalogReply(['openrouter/new-account']))
    const old = control.dispatch(modelRequest)
    expect(await control.dispatch({ action: 'forget' })).toMatchObject({ ok: true })
    const fresh = await control.dispatch(modelRequest)
    expect(fresh).toMatchObject({ models: [{ id: 'openrouter/new-account' }] })
    completeOld(catalogReply(['openrouter/old-account']))
    await old
    const afterOld = await control.dispatch(modelRequest)
    expect(afterOld).toEqual(fresh)
  })

  it('не вызывает утилиты входа для отсутствующих Hermes и OpenCode', async () => {
    const { control } = fixture()
    const first = await control.dispatch({ action: 'statuses' })
    expect(first).toMatchObject({ ok: true, providers: [{ health: 'unauthenticated' }, { health: 'not_installed' }, { health: 'not_installed' }] })
    expect(doubles.login).not.toHaveBeenCalled()
  })

  it('изолирует selected-only записи в SDK, добавляет их к списку, убирает дубли', async () => {
    const { client, control } = fixture()
    vi.mocked(client.providers.models).mockResolvedValueOnce({
      ...catalogReply(['openrouter/first']),
      selectedOnlyModels: [item('openrouter/retired'), item('openrouter/first')],
    })
    const withSelection = await control.dispatch({ ...modelRequest, selectedModel: 'openrouter/retired' })
    const withoutSelection = await control.dispatch(modelRequest)
    expect(withSelection).toMatchObject({ models: [{ id: 'openrouter/retired' }, { id: 'openrouter/first', isDefault: true }] })
    expect(withoutSelection).toMatchObject({ models: [{ id: 'openrouter/first' }] })
  })

  it('блокирует вход Codex до согласия и отклоняет неподходящий тип аккаунта', async () => {
    const { control } = fixture()
    expect(await control.dispatch({ action: 'startSignIn', providerId: 'codex', consent: false })).toMatchObject({ ok: false })
    expect(await control.dispatch({ action: 'startSignIn', providerId: 'acx', consent: true })).toMatchObject({ ok: false })
    expect(await control.dispatch({ action: 'startSignIn', providerId: 'codex', account: 'nous', consent: true })).toMatchObject({ ok: false })
    expect(doubles.launch).not.toHaveBeenCalled()
  })
})

it('повторяет пустой каталог после Reload, когда модели уже появились', async () => {
  const { client, control } = fixture()
  vi.mocked(client.providers.models).mockResolvedValueOnce(catalogReply([]))
  expect(await control.dispatch(modelRequest)).toMatchObject({ ok: true, models: [] })
  // Paper reloads through the same action. The current IPC request has no refresh flag.
  const retry = await control.dispatch(modelRequest)
  expect(retry).toMatchObject({ ok: true, models: [{ id: 'openrouter/first' }] })
})

it('сохраняет статусы других агентов, когда один запрос SDK завершился с ошибкой', async () => {
  const { client, control } = fixture()
  vi.mocked(client.system.providerStates).mockRejectedValueOnce(new Error('Codex state timed out'))
  const response = await control.dispatch({ action: 'statuses' })
  expect(response).toMatchObject({ ok: true, providers: [
    { id: 'codex', health: 'unknown' }, { id: 'acp-hermes-agent', health: 'not_installed' },
    { id: 'acp-opencode', health: 'not_installed' },
  ] })
})

it('различает сбой до публикации и необходимость перезапуска после неё', async () => {
  const { control } = fixture()
  const action = {action:'install',providerId:'acp-opencode',kind:'install'} as const
  const status = {action:'installStatus',providerId:'acp-opencode'} as const
  doubles.install.mockRejectedValueOnce(new Error('Fixture staging failed'))
  expect(await control.dispatch(action)).toMatchObject({ install:{status:'running'} })
  expect(await control.dispatch(status)).toMatchObject({ install:{status:'failed'} })
  doubles.prepare.mockRejectedValueOnce(new Error('Fixture wrapper refresh failed'))
  await control.dispatch(action)
  await vi.waitFor(async () => {
    expect(await control.dispatch(status)).toMatchObject({ install:{status:'restart_required'} })
  })
  expect(await control.dispatch(action)).toMatchObject({ install:{status:'restart_required'} })
  expect(doubles.install).toHaveBeenCalledTimes(2)
  expect(await control.dispatch({...action, kind:'update'})).toMatchObject({ ok:false })
})
