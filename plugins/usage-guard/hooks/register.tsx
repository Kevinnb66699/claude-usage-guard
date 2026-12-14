import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Config, Release, Usage } from '../types'

const PANE = 'usage-guard'
const DEFAULTS: Config = { enabled: true, threshold: 90, step: 5, dirs: [], sessions: [] }
// Claude Code's own model responses carry the weekly (all models) usage in these headers.
const UTILIZATION = 'anthropic-ratelimit-unified-7d-utilization'
const RESET = 'anthropic-ratelimit-unified-7d-reset'
const ALWAYS = '本会话不再拦'
const STOP = '停止'
const CHECK_EVERY = 60_000 // how often an unanswered question checks whether the week has reset

type Releases = Record<string, Release>
type Tone = 'success' | 'warning' | 'error' | 'suggestion' | 'subtle'

// Bumped after each change this session makes, so the pane draws again.
const rev = atom({ plugin: 'usage-guard', key: 'rev' } as const, 0)

const percent = (n: number) => (Number.isInteger(n) ? `${n}%` : `${n.toFixed(1)}%`)
const points = (n: number) => (Number.isInteger(n) ? `${n}` : n.toFixed(1))

function when(ms: number) {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function untilReset(ms: number, now: number) {
  const hours = Math.max(0, Math.round((ms - now) / 3_600_000))
  return `${hours >= 48 ? `${Math.round(hours / 24)} 天` : `${hours} 小时`}后重置（${when(ms)}）`
}

function isUnder(root: string, dirs: readonly string[]) {
  return dirs.some(dir => {
    const d = dir.replace(/\/+$/, '')
    return root === d || root.startsWith(`${d}/`)
  })
}

const basename = (path: string) => path.replace(/\/+$/, '').split('/').pop() || path

const toggle = (list: readonly string[], item: string) =>
  list.includes(item) ? list.filter(x => x !== item) : [...list, item]

// The colour of the usage: green, amber within 10 points of the threshold, red past it.
const levelTone = (u: number, t: number): Tone => (u >= t ? 'error' : u >= t - 10 ? 'warning' : 'success')

// What the guard will do in this session: a badge and the line under the bar.
function sessionState(s: {
  usage: Usage | undefined
  config: Config
  release: Release | undefined
  isSessionAllowed: boolean
  isDirAllowed: boolean
  now: number
}): { label: string; tone: Tone; detail: string } {
  if (!s.config.enabled) return { label: '已关闭', tone: 'subtle', detail: '守卫已关闭，所有会话都不会拦截' }
  if (s.isSessionAllowed) return { label: '白名单', tone: 'subtle', detail: '本会话在白名单里，不会拦截' }
  if (s.isDirAllowed) return { label: '白名单', tone: 'subtle', detail: '本项目在白名单里，不会拦截' }
  if (s.usage === undefined) {
    return { label: '等待数据', tone: 'subtle', detail: '本会话下一次请求模型后显示用量' }
  }
  const u = s.usage.utilization
  const t = s.config.threshold
  if (s.release && u < s.release.until && s.now < s.release.expires) {
    return { label: '已放行', tone: 'suggestion', detail: `用量到 ${percent(s.release.until)} 前不再询问` }
  }
  if (u >= t) return { label: '已到阈值', tone: 'error', detail: '下一次工具调用前会先问你' }
  return {
    label: u >= t - 10 ? '接近阈值' : '正常',
    tone: levelTone(u, t),
    detail: `离阈值还差 ${points(Math.round((t - u) * 10) / 10)} 个百分点`,
  }
}

// Widths (percent) and colours of the bar: the used part, the free part, and the zone past the threshold.
function barSegments(u: number, t: number): [number, string][] {
  const segments: [number, string][] =
    u < t
      ? [[u, levelTone(u, t)], [t - u, 'subtle'], [100 - t, 'diffRemovedDimmed']]
      : [[t, 'warning'], [u - t, 'error'], [100 - u, 'diffRemovedDimmed']]
  return segments.filter(([width]) => width > 0)
}

async function getConfig($: EngineInterface): Promise<Config> {
  return { ...DEFAULTS, ...((await $.store.get('config')) as Partial<Config> | undefined) }
}

// Read, edit and write back a store key that other sessions may be writing at the same time.
async function change<T>($: EngineInterface, key: string, initial: T, edit: (old: T) => T) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const held = await $.store.get(key, { isVersioned: true })
    const value = edit((held.value as T | undefined) ?? initial)
    if ((await $.store.set(key, value, { ifVersion: held.version })).isSet) {
      await update($, rev, n => n + 1)
      return value
    }
  }
  throw new Error(`usage-guard: ${key} kept changing under this write`)
}

const editConfig = ($: EngineInterface, edit: (old: Config) => Config) =>
  change($, 'config', DEFAULTS, old => edit({ ...DEFAULTS, ...old }))

const setEnabled = ($: EngineInterface, enabled: boolean) => editConfig($, c => ({ ...c, enabled }))

// This session's own latest reading is fresher than what the store holds from any session.
async function currentUsage($: EngineInterface, latest: Usage | undefined) {
  return latest ?? ((await $.store.get('usage')) as Usage | undefined)
}

// Asks the user whether this session may go on; true to run the held call.
async function askToGoOn($: EngineInterface, usage: Usage, config: Config) {
  const until = Math.min(100, usage.utilization + config.step)
  const goOn = `继续，到 ${percent(until)} 前不再问`
  let answer = STOP
  try {
    answer = await $.ui.ask(
      `本周用量 ${percent(usage.utilization)}，已到阈值 ${percent(config.threshold)}；` +
        `不回答的话，${when(usage.resetsAt)} 额度重置后会自动继续。要继续吗？`,
      { header: '用量提醒', options: [goOn, ALWAYS, STOP] },
    )
  } catch {
    // The user dismissed the question: treat it as a stop.
  }
  const session = await $.session.id()
  if (answer === goOn) {
    const now = await $.clock.now()
    await change<Releases>($, 'releases', {}, old => ({
      ...Object.fromEntries(Object.entries(old).filter(([, r]) => r.expires > now)),
      [session]: { until, expires: usage.resetsAt },
    }))
    return true
  }
  if (answer === ALWAYS) {
    await editConfig($, c => ({ ...c, sessions: [...new Set([...c.sessions, session])] }))
    return true
  }
  return false
}

export const register: Register = on => {
  let latest: Usage | undefined // from this session's own responses
  let mainTurn: string | undefined
  let asking: Promise<boolean> | undefined // parallel tool calls share one question
  let askingUntil: number | undefined // when the week the open question is about resets
  let releaseHeld: (() => void) | undefined // lets the held calls run once the week resets

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'usage-guard',
      description: '打开用量守卫面板；on/off 开关守卫；threshold <N> 设阈值',
      argumentHint: '[on | off | threshold <N>]',
      immediate: true,
    })
    // Once a minute: when a question has waited past the weekly reset, or the guard was
    // turned off (from any session), let the held calls run as if the user had said go on.
    // Nothing is added to the conversation.
    $.clock.every(CHECK_EVERY, () => {
      void (async () => {
        if (releaseHeld === undefined || askingUntil === undefined) return
        const isOff = !(await getConfig($)).enabled
        if (isOff || (await $.clock.now()) >= askingUntil) releaseHeld()
      })().catch(() => undefined)
    })
    return next(e)
  })

  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined) mainTurn = e.turnId
    return next(e)
  })

  // Read the weekly usage off every model response Claude Code itself receives.
  on('http.fetch', async ($, e, next) => {
    const r = await next(e)
    try {
      const headers = r.value?.headers
      if (next.origin.plugin !== 'engine' || headers?.[UTILIZATION] === undefined) return r
      const utilization = Math.round(Number(headers[UTILIZATION]) * 1000) / 10
      const resetsAt = Number(headers[RESET]) * 1000
      if (!Number.isFinite(utilization) || !Number.isFinite(resetsAt)) return r
      const isNew = latest?.utilization !== utilization || latest?.resetsAt !== resetsAt
      latest = { utilization, resetsAt, at: await $.clock.now() }
      if (isNew) {
        await $.store.set('usage', latest)
        await update($, rev, n => n + 1)
      }
    } catch {
      // Reading the usage must never break Claude Code's own request.
    }
    return r
  }).catch(($, e, next) => next(e))

  // Hold a tool call once usage reaches the threshold, until the user answers.
  on('tool.call', async ($, e, next) => {
    if (e.tool === 'AskUserQuestion' || next.origin.plugin === $.plugin.name) return next(e)
    // Nobody to ask where nothing draws: a claude -p run or an Agent SDK app.
    if ((await $.session.surfaces()).length === 0) return next(e)
    const config = await getConfig($)
    if (!config.enabled) return next(e)
    const usage = await currentUsage($, latest)
    const now = await $.clock.now()
    if (usage === undefined || now >= usage.resetsAt) return next(e)
    if (usage.utilization < config.threshold) return next(e)
    const session = await $.session.id()
    if (config.sessions.includes(session) || isUnder(await $.session.root(), config.dirs)) {
      return next(e)
    }
    const release = ((await $.store.get('releases')) as Releases | undefined)?.[session]
    if (release && usage.utilization < release.until && now < release.expires) return next(e)

    if (asking === undefined) {
      askingUntil = usage.resetsAt
      const weekReset = new Promise<boolean>(resolve => {
        releaseHeld = () => resolve(true)
      })
      // Whichever comes first: the user's answer, or the week resetting.
      asking = Promise.race([askToGoOn($, usage, config), weekReset]).finally(() => {
        asking = undefined
        askingUntil = undefined
        releaseHeld = undefined
      })
    }
    if (await asking) return next(e)
    if (mainTurn !== undefined) await $.turn.abort({ turnId: mainTurn }).catch(() => undefined)
    return { deny: '用户因本周用量接近上限暂停了这次操作。请停下，等用户的下一条消息。' }
  }).catch(($, e, next) => next(e)) // if the guard itself breaks, let the call through

  on('command.run', { command: 'usage-guard' }, async ($, e) => {
    const [verb, value] = e.args.trim().split(/\s+/)
    if (verb === 'on' || verb === 'off') {
      await setEnabled($, verb === 'on')
      if (verb === 'off') releaseHeld?.() // a call held in this session goes ahead now
      $.ui.toast(verb === 'on' ? '用量守卫已开启' : '用量守卫已关闭，所有会话都不会拦截')
      return {}
    }
    if (verb === 'threshold') {
      const n = Number(value)
      if (!(n > 0 && n <= 100)) {
        $.ui.toast('用法：/usage-guard threshold 85（1 到 100）')
        return {}
      }
      await editConfig($, c => ({ ...c, threshold: n }))
      $.ui.toast(`阈值已设为 ${percent(n)}`)
      return {}
    }
    await $.ui.open({ id: PANE, title: '用量守卫' })
    return {}
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    await read($, rev)
    const [usage, config, session, root, releases, now] = await Promise.all([
      currentUsage($, latest),
      getConfig($),
      $.session.id(),
      $.session.root(),
      $.store.get('releases') as Promise<Releases | undefined>,
      $.clock.now(),
    ])
    const t = config.threshold
    const u = usage && Math.min(100, Math.max(0, usage.utilization))
    const isSessionAllowed = config.sessions.includes(session)
    const isProjectAllowed = config.dirs.includes(root)
    const state = sessionState({
      usage,
      config,
      release: releases?.[session],
      isSessionAllowed,
      isDirAllowed: isUnder(root, config.dirs),
      now,
    })

    const whitelistRow = (key: string, title: string, detail: string, isOn: boolean, onPress: () => unknown) => (
      <Box key={`row:${key}`} justifyContent="space-between" alignItems="center" gap={2}>
        <Box flexDirection="column" flexShrink={1}>
          <Text color={isOn ? 'success' : undefined}>{isOn ? `✓ ${title}` : title}</Text>
          <Text size="caption" color="subtle">
            {detail}
          </Text>
        </Box>
        <Button key={key} label={isOn ? '移出' : '加入'} onPress={onPress} />
      </Box>
    )

    return (
      <Box flexDirection="column" gap={2} padding={1}>
        <Box flexDirection="column" gap={1}>
          <Box justifyContent="space-between" alignItems="center">
            <Text weight="semibold">本周用量</Text>
            <Box borderStyle="round" borderColor={state.tone} paddingX={1}>
              <Text size="caption" color={state.tone}>
                ● {state.label}
              </Text>
            </Box>
          </Box>
          {u === undefined ? (
            <Text size="title" weight="bold" color="subtle">
              --
            </Text>
          ) : (
            <Box flexDirection="column" gap={1}>
              <Box alignItems="flex-end" gap={1}>
                <Text size="title" weight="bold" tabular color={levelTone(u, t)}>
                  {percent(u)}
                </Text>
                <Text color="subtle">已用</Text>
              </Box>
              <Box flexDirection="column">
                <Box width="100%" height={1}>
                  {barSegments(u, t).map(([width, color], i) => (
                    <Box key={`bar:${i}`} width={`${width}%`} height={1} backgroundColor={color} />
                  ))}
                </Box>
                {t <= 50 ? (
                  <Box width="100%">
                    <Box width={`${t}%`} />
                    <Text size="caption" color="error">
                      ▲ 阈值 {percent(t)}
                    </Text>
                  </Box>
                ) : (
                  <Box width={`${t}%`} justifyContent="flex-end">
                    <Text size="caption" color="error">
                      阈值 {percent(t)} ▲
                    </Text>
                  </Box>
                )}
              </Box>
            </Box>
          )}
          <Text size="caption" color="subtle">
            {state.detail}
            {usage ? ` · ${untilReset(usage.resetsAt, now)}` : ''}
          </Text>
        </Box>

        <Box flexDirection="column" gap={1}>
          <Text size="footnote" color="subtle">
            守卫
          </Text>
          <Box justifyContent="space-between" alignItems="center" gap={2}>
            <Text color={config.enabled ? 'success' : 'subtle'}>
              {config.enabled ? '已开启：到阈值会先问你' : '已关闭：所有会话都不会拦截'}
            </Text>
            <Button
              key="power"
              label={config.enabled ? '关闭' : '开启'}
              onPress={async () => {
                await setEnabled($, !config.enabled)
                if (config.enabled) releaseHeld?.() // turned off: a call held here goes ahead now
              }}
            />
          </Box>
        </Box>

        <Box flexDirection="column" gap={1}>
          <Text size="footnote" color="subtle">
            拦截阈值
          </Text>
          <Box alignItems="center" gap={1}>
            <Button
              key="down"
              label="−5"
              onPress={() => editConfig($, c => ({ ...c, threshold: Math.max(5, c.threshold - 5) }))}
            />
            <Text weight="semibold" tabular>
              {percent(t)}
            </Text>
            <Button
              key="up"
              label="+5"
              onPress={() => editConfig($, c => ({ ...c, threshold: Math.min(100, c.threshold + 5) }))}
            />
            <Text size="caption" color="subtle">
              批准一次放行 {config.step} 个百分点
            </Text>
          </Box>
        </Box>

        <Box flexDirection="column" gap={1}>
          <Text size="footnote" color="subtle">
            白名单：里面的会话不会被拦
          </Text>
          {whitelistRow('session', '本会话', `会话 ${session.slice(0, 8)}`, isSessionAllowed, () =>
            editConfig($, c => ({ ...c, sessions: toggle(c.sessions, session) })),
          )}
          {whitelistRow('project', '本项目', root, isProjectAllowed, () =>
            editConfig($, c => ({ ...c, dirs: toggle(c.dirs, root) })),
          )}
          {config.dirs
            .filter(dir => dir !== root)
            .map(dir =>
              whitelistRow(`remove:${dir}`, basename(dir), dir, true, () =>
                editConfig($, c => ({ ...c, dirs: c.dirs.filter(d => d !== dir) })),
              ),
            )}
        </Box>
      </Box>
    )
  })
}
