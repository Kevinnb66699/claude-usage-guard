import { expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

type Ctx = Parameters<TestBody>

const ROOT = '/work/app'
const NOW = 1_000_000_000 // ms
const RESETS_AT = 2_000_000_000 // ms; the week resets long after NOW
const GO_ON_96 = '继续，到 96% 前不再问'

// $.store in memory, with versions, as the engine keeps a plugin's own (shared by sessions).
function memoryStore(on: Ctx[1], entries: Record<string, unknown>) {
  const data = new Map(Object.entries(entries).map(([k, value]) => [k, { value, version: 1 }]))
  const put = (key: string, value: unknown) =>
    data.set(key, { value, version: (data.get(key)?.version ?? 0) + 1 })
  on('store.get', (_, e) => {
    const held = data.get(e.key)
    return e.isVersioned ? { value: held?.value, version: held?.version ?? 0 } : { value: held?.value }
  })
  on('store.set', (_, e) => {
    const version = data.get(e.key)?.version ?? 0
    if (e.ifVersion === undefined) {
      put(e.key, e.value)
      return { value: undefined }
    }
    if (e.ifVersion !== version) return { value: { isSet: false, version } }
    put(e.key, e.value)
    return { value: { isSet: true, version: version + 1 } }
  })
  return { put }
}

// One session on the desktop app, with the engine underneath played by the test.
async function start([$, on]: Ctx, opts: { config?: object; surfaces?: ('desktop' | 'terminal')[] } = {}) {
  const world = {
    // Which option the user picks: 0 go on, 1 not this session again, 2 stop; undefined
    // dismisses; 'away' never answers.
    pick: 0 as number | 'away' | undefined,
    asked: 0,
    ran: 0,
    labels: [] as string[],
    question: '',
  }
  const store = memoryStore(on, opts.config ? { config: opts.config } : {})
  const clock = mock.clock(on, { now: NOW })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: { command: 'usage-guard' } }))
  on('session.id', () => ({ value: 'sess-1' }))
  on('session.root', () => ({ value: ROOT }))
  on('session.surfaces', () => ({ value: opts.surfaces ?? ['desktop'] }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  // The engine runs tools; $.ui.ask reaches it as an AskUserQuestion call the user answers.
  on('tool.call', (_, e) => {
    if (e.tool !== 'AskUserQuestion') {
      world.ran += 1
      return { result: {} }
    }
    world.asked += 1
    const question = e.questions[0]
    world.labels = question?.options.map(o => o.label) ?? []
    world.question = question?.question ?? ''
    if (world.pick === 'away') return new Promise<never>(() => {})
    if (question === undefined || world.pick === undefined) {
      return { deny: 'The user dismissed the question.' }
    }
    const answer = question.options[world.pick]?.label ?? ''
    return { result: { questions: e.questions, answers: { [question.question]: answer } } }
  })
  // The desktop app drives Claude Code through the SDK: no surface at start, not interactive.
  await $.session.start({ cwd: ROOT, surface: null, isInteractive: false })
  // The weekly usage as the last model response reported it.
  const usage = (utilization: number, resetsAt = RESETS_AT) =>
    store.put('usage', { utilization, resetsAt, at: NOW })
  const bash = () => $.tool.call({ tool: 'Bash', command: 'ls' })
  // The shared settings, as another session (or the user's command) might write them.
  const settings = (config: object) => store.put('config', config)
  return { world, clock, usage, bash, settings }
}

test('below the threshold a tool call runs without a question', async ($, on) => {
  const { world, usage, bash } = await start([$, on])
  usage(13)
  await bash()
  expect(world).toMatchObject({ asked: 0, ran: 1 })
})

test('at the threshold it asks; going on frees the session for one step', async ($, on) => {
  const { world, usage, bash } = await start([$, on])
  usage(91)
  await bash()
  expect(world.labels).toEqual([GO_ON_96, '本会话不再拦', '停止'])
  expect(world.question).toContain('本周用量 91%，已到阈值 90%')
  expect(world.question).toContain('额度重置后会自动继续')
  expect(world.question.endsWith('要继续吗？')).toBe(true)
  await bash()
  expect(world).toMatchObject({ asked: 1, ran: 2 })
  usage(96)
  await bash()
  expect(world).toMatchObject({ asked: 2, ran: 3 })
})

test('stop refuses the call', async ($, on) => {
  const { world, usage, bash } = await start([$, on])
  world.pick = 2
  usage(95)
  const result = await bash()
  expect(world).toMatchObject({ asked: 1, ran: 0 })
  expect(JSON.stringify(result)).toContain('暂停')
})

test('an unanswered question lets the held call run once the week resets', async ($, on) => {
  const { world, usage, clock, bash } = await start([$, on])
  world.pick = 'away'
  usage(95, NOW + 90_000) // the week resets a minute and a half from now
  const held = bash()
  await clock.advance(60_000)
  expect(world).toMatchObject({ asked: 1, ran: 0 }) // still held
  await clock.advance(60_000)
  await held
  expect(world).toMatchObject({ asked: 1, ran: 1 }) // ran, with nothing sent to Claude
})

test('a guard that is turned off never asks', async ($, on) => {
  const { world, usage, bash } = await start([$, on], { config: { enabled: false } })
  usage(99)
  await bash()
  expect(world).toMatchObject({ asked: 0, ran: 1 })
})

test('turning the guard off in another session lets a held call go ahead within a minute', async ($, on) => {
  const { world, usage, clock, bash, settings } = await start([$, on])
  world.pick = 'away'
  usage(95)
  const held = bash()
  await clock.advance(30_000)
  expect(world).toMatchObject({ asked: 1, ran: 0 })
  settings({ enabled: false })
  await clock.advance(30_000)
  await held
  expect(world).toMatchObject({ asked: 1, ran: 1 })
})

test('a dismissed question counts as stop', async ($, on) => {
  const { world, usage, bash } = await start([$, on])
  world.pick = undefined
  usage(95)
  await bash()
  expect(world).toMatchObject({ asked: 1, ran: 0 })
})

test('"not this session again" lets it run from then on', async ($, on) => {
  const { world, usage, bash } = await start([$, on])
  world.pick = 1
  usage(95)
  await bash()
  usage(99)
  await bash()
  expect(world).toMatchObject({ asked: 1, ran: 2 })
})

test('parallel calls share one question', async ($, on) => {
  const { world, usage, bash } = await start([$, on])
  usage(92)
  await Promise.all([bash(), bash(), bash()])
  expect(world).toMatchObject({ asked: 1, ran: 3 })
})

test('a whitelisted project is never asked', async ($, on) => {
  const { world, usage, bash } = await start([$, on], { config: { dirs: ['/work'] } })
  usage(99)
  await bash()
  expect(world).toMatchObject({ asked: 0, ran: 1 })
})

test('a run that draws nowhere (claude -p, an SDK app) is left alone', async ($, on) => {
  const { world, usage, bash } = await start([$, on], { surfaces: [] })
  usage(99)
  await bash()
  expect(world).toMatchObject({ asked: 0, ran: 1 })
})

test('usage from a week that has reset is not acted on', async ($, on) => {
  const { world, usage, bash } = await start([$, on])
  usage(99, NOW - 1) // the week this reading belongs to has already reset
  await bash()
  expect(world).toMatchObject({ asked: 0, ran: 1 })
})

for (const surface of ['desktop', 'terminal'] as const) {
  test(`the pane shows the usage and its buttons change the guard (${surface})`, async ($, on) => {
    const { world, usage, bash } = await start([$, on])
    usage(91)
    const ui = await $.ui.mount({
      plugin: 'usage-guard',
      component: 'Pane',
      requestId: 'usage-guard',
      surface,
      props: {
        title: '用量守卫',
        isFocused: false,
        bodyColumns: 60,
        placement: 'dock',
        scroll: { offset: 0, bodyRows: 20 },
        view: {},
      },
    })
    const badge = async () => (await ui.find({ type: 'Text', text: /●/ }))?.text
    expect(await badge()).toContain('已到阈值')
    expect((await ui.find({ type: 'Text', text: /已用/ }))?.text).toBe('已用')
    expect((await ui.find({ type: 'Text', text: /▲/ }))?.text).toContain('阈值 90%')

    await ui.press({ key: 'up' }) // threshold 90 -> 95: 91% no longer asks
    expect(await badge()).toContain('接近阈值')
    await bash()
    expect(world).toMatchObject({ asked: 0, ran: 1 })

    await ui.press({ key: 'down' })
    await ui.press({ key: 'project' }) // whitelist /work/app
    expect(await badge()).toContain('白名单')
    expect((await ui.find({ type: 'Button', key: 'project' }))?.props.label).toBe('移出')
    await bash()
    expect(world).toMatchObject({ asked: 0, ran: 2 })
    await ui.unmount()
  })

  test(`turning the guard off in the pane lets the held call go ahead (${surface})`, async ($, on) => {
    const { world, usage, bash } = await start([$, on])
    world.pick = 'away'
    usage(95)
    const held = bash()
    const ui = await $.ui.mount({
      plugin: 'usage-guard',
      component: 'Pane',
      requestId: 'usage-guard',
      surface,
      props: {
        title: '用量守卫',
        isFocused: false,
        bodyColumns: 60,
        placement: 'dock',
        scroll: { offset: 0, bodyRows: 20 },
        view: {},
      },
    })
    expect((await ui.find({ type: 'Button', key: 'power' }))?.props.label).toBe('关闭')
    await ui.press({ key: 'power' })
    await held
    expect(world).toMatchObject({ asked: 1, ran: 1 })
    expect((await ui.find({ type: 'Text', text: /●/ }))?.text).toContain('已关闭')
    expect((await ui.find({ type: 'Button', key: 'power' }))?.props.label).toBe('开启')
    await bash()
    expect(world).toMatchObject({ asked: 1, ran: 2 }) // off: no new question
    await ui.unmount()
  })
}
