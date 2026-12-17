import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import ts from 'typescript'

const sourcePath = process.env.LAUNCHER_TEST_SOURCE || fileURLToPath(new URL('../src/main.ts', import.meta.url))
const source = readFileSync(sourcePath, 'utf8')
const parsed = ts.createSourceFile(sourcePath, source, ts.ScriptTarget.Latest, true)

function launcherFunction(name, globals) {
  const declaration = parsed.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name)
  assert.ok(declaration, `launcher function ${name} is missing`)
  const js = ts.transpileModule(declaration.getText(parsed), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  runInNewContext(`${js}\nthis.testFunction = ${name}`, globals)
  return globals.testFunction
}

test('locked NVIDIA settings retain a usable clear control', () => {
  const globals = {
    config: { launch: { useMfgUnlocker: true } },
    isLaunchModified: () => true,
    getFieldDimState: () => ({ disabled: true }),
    NVIDIA_ONLY_FIELD_KEYS: new Set(['useMfgUnlocker']),
    canUseNvidiaOnlySettings: () => false,
    t: (s, ...args) => s.replace('{0}', args[0]),
    esc: String,
    icons: { revert: 'reset' },
  }
  const render = launcherFunction('renderLaunchFieldRow', globals)
  const html = render({ key: 'useMfgUnlocker', label: 'MFG-Unlocker', description: '', control: 'toggle' })
  assert.match(html, /is-nvidia-clearable/)
  assert.match(html, /data-revert-key="useMfgUnlocker"[^>]*aria-label="Reset MFG-Unlocker">/)
  assert.match(html, /data-option="useMfgUnlocker" checked disabled/)
  const css = readFileSync(new URL('../src/style.css', import.meta.url), 'utf8')
  assert.match(css, /\.setting-row\.is-nvidia-clearable \.revert-btn\s*\{[^}]*pointer-events:\s*auto/s)
})

test('explicit DLSS action honors the AMD opt-in without changing recommended AMD preset', () => {
  const globals = {
    gpuDetectionComplete: true,
    isNvidiaGpu: () => false,
    canUseNvidiaOnlySettings: () => true,
    config: { launch: { useMfgUnlocker: false } },
    pendingSettingWrites: {},
    values: {},
    saveConfig: async () => {},
    flushSettingWrites: async () => {},
    refreshSettingsViewPreservingFocus: () => {},
    setNotice: () => {},
    t: s => s,
  }
  const apply = launcherFunction('applyBestPreset', globals)
  apply(true)
  assert.equal(globals.pendingSettingWrites.frame_generator, 'dlss')
  assert.equal(globals.pendingSettingWrites.upscaler, 'dlss')
  globals.pendingSettingWrites = {}
  apply()
  assert.equal(globals.pendingSettingWrites.upscaler, 'fsr')
})

test('a stale recommendation cannot apply a preset while GPU detection is pending', () => {
  let saved = false
  const globals = {
    gpuDetectionComplete: false,
    isNvidiaGpu: () => true,
    canUseNvidiaOnlySettings: () => false,
    config: { launch: { useMfgUnlocker: false } },
    pendingSettingWrites: {},
    values: {},
    saveConfig: async () => { saved = true },
    flushSettingWrites: async () => { saved = true },
    refreshSettingsViewPreservingFocus: () => {},
    setNotice: () => {},
    t: s => s,
  }
  launcherFunction('applyBestPreset', globals)()
  assert.equal(saved, false)
  assert.equal(globals.config.launch.useMfgUnlocker, false)
})

test('a stale segmented control cannot enable NVIDIA settings but can clear them', () => {
  const globals = {
    NVIDIA_ONLY_FIELD_KEYS: new Set(['useMfgUnlocker', 'dlssInt8']),
    canUseNvidiaOnlySettings: () => false,
    config: { launch: { useMfgUnlocker: true, dlssInt8: 'off' } },
    launchFields: [],
    saveConfig: async () => {},
    formatChoiceLabel: String,
    refreshSettingsViewPreservingFocus: () => {},
    setNotice: () => {},
    t: s => s,
  }
  const set = launcherFunction('setLaunchOptionValue', globals)
  set('dlssInt8', 'on')
  assert.equal(globals.config.launch.dlssInt8, 'off')
  set('useMfgUnlocker', false)
  assert.equal(globals.config.launch.useMfgUnlocker, false)
})

test('driver action opens the explicit PC Setup link, not a title-derived vendor', async () => {
  const opened = []
  const globals = {
    setupBusy: null,
    tab: 'Play',
    setupChecks: [{ id: 'driver', title: 'Renamed driver check', fixLink: 'amd-driver' }],
    setupResults: {},
    hardware: { gameVendorId: null },
    invoke: async (_command, args) => opened.push(args.name),
    t: s => s,
  }
  const apply = launcherFunction('applySetupFix', globals)
  assert.equal(await apply('driver'), true)
  assert.deepEqual(opened, ['amd-driver'])
})

test('mixed-vendor AMD hardware keeps the driver gate when the game GPU is unknown', () => {
  const globals = {
    hardware: {
      gameVendorId: null,
      vendorId: 0x10de,
      amdAdapterPresent: true,
      amdDriverOk: false,
    },
  }
  const isBlocked = launcherFunction('isDriverBlocked', globals)
  assert.equal(isBlocked(), true)
  globals.hardware.gameVendorId = 0x10de
  assert.equal(isBlocked(), false)
})

test('mixed-vendor NVIDIA hardware offers opt-in only after explicit acknowledgement', () => {
  const globals = {
    gpuDetectionComplete: true,
    hardware: { gameVendorId: null, nvidiaAdapterPresent: true },
    isNvidiaGpu: () => false,
    isAmdGpu: () => false,
    dangerousNvidiaSettingsEnabled: false,
  }
  const offer = launcherFunction('canOfferNvidiaOptIn', globals)
  const canUse = launcherFunction('canUseNvidiaOnlySettings', globals)
  assert.equal(offer(), true)
  assert.equal(canUse(), false)
  globals.dangerousNvidiaSettingsEnabled = true
  assert.equal(canUse(), true)
  globals.hardware.nvidiaAdapterPresent = false
  assert.equal(offer(), false)
  assert.equal(canUse(), false)
})

test('NVIDIA launch activation includes DLSS preset and only active MFG overrides', () => {
  const globals = {
    config: {
      launch: {
        dlssPreset: 'default',
        dlssInt8: 'off',
        useMfgUnlocker: false,
        mfgUnlocker: 'custom-mfg.dll',
      },
    },
    values: {},
    pendingSettingWrites: {},
  }
  globals.isNvidiaOnlySettingActivation = launcherFunction('isNvidiaOnlySettingActivation', globals)
  const hasEnabled = launcherFunction('hasEnabledNvidiaOnlySettings', globals)
  assert.equal(hasEnabled(), false)
  globals.config.launch.dlssPreset = 'K'
  assert.equal(hasEnabled(), true)
  globals.config.launch.dlssPreset = 'default'
  globals.config.launch.useMfgUnlocker = true
  assert.equal(hasEnabled(), true)
})

test('Play and shader preparation refuse saved NVIDIA settings on an unverified GPU', async () => {
  for (const kind of ['play', 'shaders']) {
    let started = false
    let notice
    const globals = {
      isBusyProcess: () => false,
      runtimeBusy: false,
      isGpuSafetyReady: () => true,
      canUseNvidiaOnlySettings: () => false,
      hasEnabledNvidiaOnlySettings: () => true,
      ready: true,
      commitCustomEnvInput: async () => 'saved',
      starting: false,
      resetLiveMetrics: () => {},
      updateChrome: () => {},
      setNotice: value => { notice = value },
      flushSettingWrites: async () => {},
      configQueue: Promise.resolve(),
      settingsQueue: Promise.resolve(),
      bindingsQueue: Promise.resolve(),
      refreshHardware: async () => true,
      isDriverBlocked: () => false,
      invoke: async () => { started = true },
      config: {},
      telemetry: {},
      t: s => s,
    }
    await launcherFunction('launchProcess', globals)(kind)
    assert.equal(started, false)
    assert.match(notice, /not confirmed as NVIDIA/)
  }
})

test('GPU refresh replaces stale hardware and clears dangerous opt-in', async () => {
  const globals = {
    hardwareRequest: 0,
    gpuViewRenderedDuringDetection: false,
    config: { paths: { larpExe: 'vodka.exe' }, launch: { cpuOptimized: true } },
    gpuDetectionComplete: true,
    dangerousNvidiaSettingsEnabled: true,
    hardware: { gameVendorId: 0x1002, gameGpu: 'AMD' },
    invoke: async () => ({ gameVendorId: null, gameGpu: null }),
    tab: 'Play',
    updateChrome: () => {},
    updateFactsBar: () => {},
    updateQuickGraphics: () => {},
    hasKnownGameGpu: () => false,
    settingsLoadFailure: undefined,
    setNotice: () => {},
    t: s => s,
  }
  const refresh = launcherFunction('refreshHardware', globals)
  assert.equal(await refresh(true), true)
  assert.equal(globals.hardware.gameVendorId, null)
  assert.equal(globals.dangerousNvidiaSettingsEnabled, false)
  assert.equal(globals.gpuDetectionComplete, true)
})

test('Play rechecks the GPU and stops if detection fails', async () => {
  const calls = []
  const globals = {
    isBusyProcess: () => false,
    runtimeBusy: false,
    isGpuSafetyReady: () => true,
    canUseNvidiaOnlySettings: () => true,
    ready: true,
    commitCustomEnvInput: async () => 'saved',
    starting: false,
    resetLiveMetrics: () => {},
    updateChrome: () => {},
    notice: undefined,
    setNotice: () => {},
    flushSettingWrites: async () => {},
    configQueue: Promise.resolve(),
    settingsQueue: Promise.resolve(),
    bindingsQueue: Promise.resolve(),
    refreshHardware: async () => { calls.push('refresh'); return false },
    invoke: async () => calls.push('start'),
    config: {},
    telemetry: {},
    t: s => s,
  }
  await launcherFunction('launchProcess', globals)('play')
  assert.deepEqual(calls, ['refresh'])
  assert.equal(globals.starting, false)
})

test('initial settings load failure reports the error and offers retry', async () => {
  let observed
  const globals = {
    savingCount: 0,
    pendingSettingWrites: {},
    config: { paths: { dataDir: 'data' } },
    settingsRequest: 0,
    initialSettingsLoaded: false,
    settingsLoadFailure: undefined,
    updateChrome: () => {},
    invoke: async () => { throw new Error('access denied') },
    setNotice: (...args) => { observed = args },
    t: (s, ...args) => s.replace('{0}', args[0]),
  }
  await launcherFunction('refreshSettings', globals)()
  assert.match(observed[0], /access denied/)
  assert.equal(observed[1], true)
  assert.equal(observed[2][0].action, 'reload-settings')
  assert.equal(globals.initialSettingsLoaded, false)
})

test('a late GPU result cannot overwrite a newer detection', async () => {
  const pending = []
  const globals = {
    hardwareRequest: 0,
    gpuViewRenderedDuringDetection: false,
    config: { paths: { larpExe: 'vodka.exe' }, launch: { cpuOptimized: true } },
    gpuDetectionComplete: true,
    dangerousNvidiaSettingsEnabled: false,
    hardware: { gameVendorId: 0x10de, gameGpu: 'NVIDIA' },
    invoke: () => new Promise(resolve => pending.push(resolve)),
    tab: 'Play',
    updateChrome: () => {},
    updateFactsBar: () => {},
    updateQuickGraphics: () => {},
    hasKnownGameGpu: () => true,
    settingsLoadFailure: undefined,
    setNotice: () => {},
    t: s => s,
  }
  const refresh = launcherFunction('refreshHardware', globals)
  const older = refresh()
  const newer = refresh()
  pending[1]({ gameVendorId: 0x1002, gameGpu: 'AMD' })
  assert.equal(await newer, true)
  pending[0]({ gameVendorId: 0x10de, gameGpu: 'NVIDIA' })
  assert.equal(await older, false)
  assert.equal(globals.hardware.gameVendorId, 0x1002)
})

test('background detection locks NVIDIA actions until the result arrives', async () => {
  let finish
  const globals = {
    hardwareRequest: 0,
    gpuViewRenderedDuringDetection: false,
    config: { paths: { larpExe: 'vodka.exe' }, launch: { cpuOptimized: true } },
    gpuDetectionComplete: true,
    dangerousNvidiaSettingsEnabled: false,
    hardware: { gameVendorId: 0x10de, gameGpu: 'NVIDIA' },
    invoke: () => new Promise(resolve => { finish = resolve }),
    tab: 'Play',
    updateChrome: () => {},
    updateFactsBar: () => {},
    updateQuickGraphics: () => {},
    hasKnownGameGpu: () => true,
    settingsLoadFailure: undefined,
    setNotice: () => {},
    t: s => s,
  }
  const pending = launcherFunction('refreshHardware', globals)(true)
  assert.equal(globals.gpuDetectionComplete, false)
  finish({ gameVendorId: 0x1002, gameGpu: 'AMD' })
  assert.equal(await pending, true)
  assert.equal(globals.gpuDetectionComplete, true)
  assert.equal(globals.hardware.gameVendorId, 0x1002)
})

test('a view rendered during unchanged background detection unlocks after completion', async () => {
  let finish
  const pane = { innerHTML: '', setAttribute: () => {} }
  const canvas = { classList: { toggle: () => {} } }
  const gpu = { gameVendorId: 0x10de, gameGpu: 'NVIDIA' }
  const globals = {
    hardwareRequest: 0,
    config: { paths: { larpExe: 'vodka.exe' }, launch: { cpuOptimized: true } },
    gpuDetectionComplete: true,
    gpuViewRenderedDuringDetection: false,
    dangerousNvidiaSettingsEnabled: false,
    hardware: gpu,
    invoke: () => new Promise(resolve => { finish = resolve }),
    tab: 'Play',
    el: id => id === 'pane' ? pane : canvas,
    renderPlay: () => globals.gpuDetectionComplete ? 'enabled' : 'disabled',
    updateChrome: () => {},
    updateFactsBar: () => {},
    updateQuickGraphics: () => { pane.innerHTML = globals.renderPlay() },
    hasKnownGameGpu: () => true,
    settingsLoadFailure: undefined,
    setNotice: () => {},
    t: s => s,
  }
  const refresh = launcherFunction('refreshHardware', globals)
  const render = launcherFunction('renderPane', globals)
  const pending = refresh(true)
  render()
  assert.equal(pane.innerHTML, 'disabled')
  finish(gpu)
  assert.equal(await pending, true)
  assert.equal(pane.innerHTML, 'enabled')
})

test('settings refresh preserves unsubmitted custom environment inputs', () => {
  class Input {
    constructor(id, value) { this.id = id; this.type = 'text'; this.value = value; this.dataset = {} }
    focus() { globals.document.activeElement = this }
    setSelectionRange(start, end, direction) {
      this.selectionStart = start
      this.selectionEnd = end
      this.selectionDirection = direction
    }
  }
  let elements = {
    'custom-env-key': new Input('custom-env-key', 'LARP_TEST'),
    'custom-env-val': new Input('custom-env-val', 'some value'),
  }
  elements['custom-env-key'].setSelectionRange(2, 5, 'forward')
  const globals = {
    tab: 'Settings',
    HTMLElement: Input,
    HTMLInputElement: Input,
    HTMLTextAreaElement: class {},
    document: { activeElement: elements['custom-env-key'] },
    el: id => elements[id],
    drawSettingsTabContent: () => {
      elements = {
        'custom-env-key': new Input('custom-env-key', ''),
        'custom-env-val': new Input('custom-env-val', ''),
      }
    },
  }
  launcherFunction('refreshSettingsViewPreservingFocus', globals)()
  assert.equal(elements['custom-env-key'].value, 'LARP_TEST')
  assert.equal(elements['custom-env-val'].value, 'some value')
  assert.equal(globals.document.activeElement, elements['custom-env-key'])
  assert.equal(elements['custom-env-key'].selectionStart, 2)
  assert.equal(elements['custom-env-key'].selectionEnd, 5)
})

test('settings refresh preserves an active uncommitted path or existing environment value', () => {
  for (const kind of ['path', 'env']) {
    class Input {
      constructor(value) {
        this.id = kind === 'path' ? 'path-larpExe' : ''
        this.dataset = kind === 'path' ? { path: 'larpExe' } : { envVal: 'LARP_TEST' }
        this.type = 'text'
        this.value = value
        this.selectionStart = 2
        this.selectionEnd = 4
        this.selectionDirection = 'forward'
      }
      focus() { globals.document.activeElement = this }
      setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end }
    }
    let active = new Input('edited value')
    const globals = {
      tab: 'Settings',
      HTMLElement: Input,
      HTMLInputElement: Input,
      HTMLTextAreaElement: class {},
      CSS: { escape: s => s },
      document: { activeElement: active, querySelector: () => active },
      el: id => id === 'path-larpExe' ? active : undefined,
      drawSettingsTabContent: () => { active = new Input('saved value') },
    }
    launcherFunction('refreshSettingsViewPreservingFocus', globals)()
    assert.equal(active.value, 'edited value', kind)
    assert.equal(globals.document.activeElement, active, kind)
    assert.equal(active.selectionStart, 2, kind)
    assert.equal(active.selectionEnd, 4, kind)
  }
})

test('a changed CPU option restarts an otherwise current hardware request', async () => {
  const pending = []
  const globals = {
    hardwareRequest: 0,
    gpuViewRenderedDuringDetection: false,
    config: { paths: { larpExe: 'vodka.exe' }, launch: { cpuOptimized: true } },
    gpuDetectionComplete: true,
    dangerousNvidiaSettingsEnabled: false,
    hardware: { gameVendorId: 0x10de, gameGpu: 'NVIDIA' },
    invoke: (_command, args) => new Promise(resolve => pending.push({ resolve, args })),
    tab: 'Play',
    updateChrome: () => {},
    updateFactsBar: () => {},
    updateQuickGraphics: () => {},
    hasKnownGameGpu: () => true,
    settingsLoadFailure: undefined,
    setNotice: () => {},
    t: s => s,
  }
  const refresh = launcherFunction('refreshHardware', globals)
  globals.refreshHardware = refresh
  const request = refresh(true)
  globals.config.launch.cpuOptimized = false
  pending[0].resolve({ gameVendorId: 0x10de, gameGpu: 'NVIDIA' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(pending.length, 2)
  assert.equal(pending[1].args.cpuOptimized, false)
  pending[1].resolve({ gameVendorId: 0x1002, gameGpu: 'AMD' })
  assert.equal(await request, true)
  assert.equal(globals.gpuDetectionComplete, true)
  assert.equal(globals.hardware.gameVendorId, 0x1002)
})

test('driver action refuses an unrecognized check instead of opening the wrong vendor', async () => {
  let opened = false
  const globals = {
    setupBusy: null,
    tab: 'Play',
    setupChecks: [{ id: 'driver', title: 'Unknown driver' }],
    setupResults: {},
    hardware: { gameVendorId: null },
    invoke: async () => { opened = true },
    t: s => s,
  }
  assert.equal(await launcherFunction('applySetupFix', globals)('driver'), false)
  assert.equal(opened, false)
  assert.match(globals.setupResults.driver, /Could not identify/)
})
