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
    WINDOW_STATS_METRIC_LABELS: {},
    NVIDIA_ONLY_FIELD_KEYS: new Set(['useMfgUnlocker', 'dlssInt8']),
    canUseNvidiaOnlySettings: () => false,
    nvidiaLockedMessage: () => 'locked',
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

test('lock message says detection is pending instead of claiming no NVIDIA GPU', () => {
  const globals = { gpuDetectionComplete: false, t: s => s }
  const message = launcherFunction('nvidiaLockedMessage', globals)
  assert.equal(message(), 'Waiting for GPU detection and game settings to load.')
  globals.gpuDetectionComplete = true
  assert.equal(message(), 'NVIDIA settings are locked because no NVIDIA GPU is active.')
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

test('an assumed NVIDIA game GPU is not held back by an old AMD iGPU driver', () => {
  const globals = {
    hardware: {
      gameVendorId: 0x10de,
      gameGpuAssumed: true,
      vendorId: 0x10de,
      amdAdapterPresent: true,
      amdDriverOk: false,
    },
  }
  const isBlocked = launcherFunction('isDriverBlocked', globals)
  assert.equal(isBlocked(), false)
  // An assumed or explicit AMD game GPU keeps the gate.
  globals.hardware.gameVendorId = 0x1002
  assert.equal(isBlocked(), true)
  globals.hardware.amdDriverOk = true
  assert.equal(isBlocked(), false)
})

test('clearing NVIDIA-only settings resets saved launch and title values', async () => {
  const saved = []
  const globals = {
    config: { launch: { useMfgUnlocker: true, mfgUnlocker: 'x.dll', dlssPreset: 'k', dlssInt8: 'on' } },
    values: { upscaler: 'dlss', reflex: 'on', frame_generation: '2x' },
    pendingSettingWrites: { ray_reconstruction: 'on' },
    isNvidiaOnlySettingActivation: (key, value) =>
      (key === 'upscaler' && value === 'dlss') ||
      (key === 'reflex' && value === 'on') ||
      (key === 'ray_reconstruction' && value === 'on'),
    saveConfig: async () => {},
    saveTitleSetting: (key, value) => saved.push([key, value]),
    setNotice: () => {},
    tab: 'Play',
    updateQuickGraphics: () => {},
    refreshSettingsViewPreservingFocus: () => {},
    updateChrome: () => {},
    t: s => s,
  }
  await launcherFunction('clearNvidiaOnlySettings', globals)()
  assert.deepEqual(globals.config.launch, { useMfgUnlocker: false, mfgUnlocker: 'x.dll', dlssPreset: 'default', dlssInt8: 'off' })
  assert.deepEqual(saved, [['upscaler', 'default'], ['reflex', 'off'], ['ray_reconstruction', 'off']])
})

test('a failed save keeps the saved NVIDIA values and the Play block', async () => {
  const original = { useMfgUnlocker: true, mfgUnlocker: 'x.dll', dlssPreset: 'k', dlssInt8: 'on' }
  const saved = []
  let notice = 'unset'
  const globals = {
    config: { launch: { ...original } },
    values: { reflex: 'on' },
    pendingSettingWrites: {},
    isNvidiaOnlySettingActivation: () => true,
    saveConfig: async () => { throw new Error('disk full') },
    saveTitleSetting: (key, value) => saved.push([key, value]),
    setNotice: text => { notice = text },
    t: s => s,
  }
  await launcherFunction('clearNvidiaOnlySettings', globals)()
  assert.deepEqual(globals.config.launch, original)
  assert.deepEqual(saved, [])
  assert.equal(notice, 'unset')
})

test('Auto frame generator follows Rust: DLSS only when no vendor was resolved', () => {
  const globals = {
    hardware: { gameVendorId: null },
    settingValue: () => 'default',
    isNvidiaGpu: () => false,
    hasKnownGameGpu: () => false,
    dlssFgStackState: () => ({ streamlineReady: true }),
  }
  const generator = launcherFunction('effectiveFrameGenerator', globals)
  assert.equal(generator(), 'dlss')
  // A resolved but unrecognised vendor is not "unknown" to the launch, which then uses XeSS.
  globals.hardware.gameVendorId = 0x1414
  assert.equal(generator(), 'xess')
  globals.hardware.gameVendorId = null
  globals.dlssFgStackState = () => ({ streamlineReady: false })
  assert.equal(generator(), 'xess')
})

test('saved Reflex never blocks Play, but other NVIDIA-only values do', () => {
  const globals = {
    config: { launch: { useMfgUnlocker: false, dlssPreset: 'default', dlssInt8: 'off' } },
    values: { reflex: 'on' },
    pendingSettingWrites: {},
    isNvidiaOnlySettingActivation: (key, value) =>
      (key === 'reflex' && value === 'on') || (key === 'upscaler' && value === 'dlss'),
  }
  const enabled = launcherFunction('hasEnabledNvidiaOnlySettings', globals)
  assert.equal(enabled(), false)
  globals.values.upscaler = 'dlss'
  assert.equal(enabled(), true)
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
      launchAnywayWithNvidiaSettings: false,
      blockedLaunchKind: 'play',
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
    assert.equal(globals.blockedLaunchKind, kind)
    // "Launch anyway" lets the same launch through for the session.
    globals.launchAnywayWithNvidiaSettings = true
    await launcherFunction('launchProcess', globals)(kind)
    assert.equal(started, true)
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
  const refresh = launcherFunction('detectHardware', globals)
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
  const refresh = launcherFunction('detectHardware', globals)
  const older = refresh()
  const newer = refresh()
  pending[1]({ gameVendorId: 0x1002, gameGpu: 'AMD' })
  assert.equal(await newer, true)
  pending[0]({ gameVendorId: 0x10de, gameGpu: 'NVIDIA' })
  assert.equal(await older, false)
  assert.equal(globals.hardware.gameVendorId, 0x1002)
})

test('background detection keeps the last result usable; a blocking refresh locks until it arrives', async () => {
  let finish
  const globals = {
    hardwareRequest: 0,
    gpuViewRenderedDuringDetection: false,
    config: { paths: { larpExe: 'vodka.exe' }, launch: { cpuOptimized: true } },
    gpuDetectionComplete: true,
    dangerousNvidiaSettingsEnabled: false,
    launchAnywayWithNvidiaSettings: false,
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
  const detect = launcherFunction('detectHardware', globals)
  const background = detect(true)
  assert.equal(globals.gpuDetectionComplete, true)
  finish({ gameVendorId: 0x1002, gameGpu: 'AMD' })
  assert.equal(await background, true)
  assert.equal(globals.hardware.gameVendorId, 0x1002)
  const blocking = detect(false)
  assert.equal(globals.gpuDetectionComplete, false)
  finish({ gameVendorId: 0x1002, gameGpu: 'AMD' })
  assert.equal(await blocking, true)
  assert.equal(globals.gpuDetectionComplete, true)
})

test('a view rendered during an unchanged blocking detection unlocks after completion', async () => {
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
  const refresh = launcherFunction('detectHardware', globals)
  const render = launcherFunction('renderPane', globals)
  const pending = refresh(false)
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
  const refresh = launcherFunction('detectHardware', globals)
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

function runtimeGlobals(hw, nvidiaAccess) {
  const pkg = (id, status = 'Missing') => ({ id, title: id, detail: '', folder: '', status, missing: [], mismatched: [] })
  const constant = name => {
    const declaration = parsed.statements.filter(ts.isVariableStatement)
      .flatMap(node => [...node.declarationList.declarations])
      .find(node => node.name.getText(parsed) === name)
    assert.ok(declaration?.initializer, `launcher constant ${name} is missing`)
    return runInNewContext(`(${declaration.initializer.getText(parsed)})`)
  }
  const globals = {
    hardware: hw,
    hardwareRefresh: undefined,
    gpuDetectionComplete: true,
    RUNTIME_CATEGORY_ORDER: constant('RUNTIME_CATEGORY_ORDER'),
    RUNTIME_CATEGORIES: constant('RUNTIME_CATEGORIES'),
    NVIDIA_RUNTIME_IDS: constant('NVIDIA_RUNTIME_IDS'),
    CORE_RUNTIME_IDS: constant('CORE_RUNTIME_IDS'),
    canUseNvidiaOnlySettings: () => nvidiaAccess,
    packages: ['shaders', 'agility', 'sdl', 'dlss', 'dlss-rr', 'dlss-int8', 'fsr', 'xess', 'streamline', 'mfg'].map(id =>
      pkg(id, id === 'agility' ? 'Verified' : 'Missing')),
    larpRootDir: () => 'C:\\Game',
    runtimeHighlights: {},
    runtimeBusy: false,
    runtimeLoading: false,
    config: { paths: { larpExe: 'C:\\Game\\vodka.exe' } },
    runtimeFolderFor: () => '',
    renderRuntimeBadgeHtml: s => s,
    esc: String,
    t: s => s,
    icons: { download: '', upload: '', folder: '', refresh: '', copy: '' },
  }
  for (const name of [
    'isNvidiaGpu', 'isAmdGpu', 'isIntelGpu', 'hasKnownGameGpu', 'wantsXessRuntime',
    'runtimeCategory', 'isRuntimeOffered', 'isNvidiaRuntimeLocked', 'canInstallRuntime',
    'checkRuntimeAvailability', 'canInstallDlssFg', 'coreRuntimes', 'refreshHardware', 'waitForHardwareRefresh',
    'checkRuntimeTarget',
  ]) {
    globals[name] = launcherFunction(name, globals)
  }
  return globals
}

const sections = html => [...html.matchAll(/data-runtime-category="(\w+)"/g)].map(m => m[1])

test('runtimes keep vendor sections without hiding cross-vendor packages', () => {
  const all = runtimeGlobals({ gameVendorId: null, amdAdapterPresent: true, intelAdapterPresent: true, nvidiaAdapterPresent: true }, true)
  const html = launcherFunction('renderRuntimes', all)()
  assert.deepEqual(sections(html), ['required', 'amd', 'intel', 'nvidia'])
  assert.match(html, /data-runtime-category="amd"[\s\S]*data-runtime="fsr"[\s\S]*data-runtime-category="intel"/)

  for (const gameVendorId of [0x1002, 0x8086]) {
    const nonNvidia = runtimeGlobals({ gameVendorId, nvidiaAdapterPresent: false }, false)
    const html = launcherFunction('renderRuntimes', nonNvidia)()
    assert.deepEqual(sections(html), ['required', 'amd', 'intel'])
    assert.match(html, /data-runtime="fsr" data-unavailable="false">/)
    assert.match(html, /data-runtime="xess" data-unavailable="false">/)
    assert.doesNotMatch(html, /data-runtime="(dlss|dlss-rr|dlss-int8|streamline|mfg)"/)
    assert.match(html, /Install All Missing \(3\)/)
  }

  const nvidiaOnly = runtimeGlobals({ gameVendorId: 0x10de, amdAdapterPresent: false, intelAdapterPresent: false, nvidiaAdapterPresent: true }, true)
  const nvHtml = launcherFunction('renderRuntimes', nvidiaOnly)()
  assert.deepEqual(sections(nvHtml), ['required', 'amd', 'intel', 'nvidia'])
  assert.match(nvHtml, /data-runtime="fsr" data-unavailable="false">/)
  assert.match(nvHtml, /data-runtime="xess" data-unavailable="false">/)
  assert.match(nvHtml, /Install All Missing \(3\)/)
})

test('NVIDIA runtimes are grayed out on a mixed PC until NVIDIA settings are allowed', async () => {
  const g = runtimeGlobals({ gameVendorId: null, amdAdapterPresent: true, intelAdapterPresent: false, nvidiaAdapterPresent: true }, false)
  const html = launcherFunction('renderRuntimes', g)()
  assert.match(html, /<article class="runtime-row is-locked">[\s\S]*?data-runtime="dlss"[^>]* disabled>/)
  assert.match(html, /data-runtime="import" data-package="dlss"[^>]* disabled/)
  assert.doesNotMatch(html, /data-package="fsr"[^>]* disabled/)

  let invoked = 0
  const notices = []
  Object.assign(g, {
    isBusyProcess: () => false,
    invoke: async () => { invoked++; return g.packages },
    setNotice: (msg, err) => notices.push([msg, err]),
    open: async () => ['x.dll'],
  })
  const run = launcherFunction('runRuntimeAction', g)
  await run('dlss')
  await run('import', 'mfg')
  assert.equal(invoked, 0)
  assert.equal(notices.length, 2)
})

test('Install All includes FidelityFX on NVIDIA, and XeSS remains a separate install', async () => {
  const g = runtimeGlobals({ gameVendorId: 0x10de, amdAdapterPresent: false, intelAdapterPresent: false, nvidiaAdapterPresent: true }, true)
  const calls = []
  Object.assign(g, {
    runtimeRequest: 0,
    runtimesChecked: false,
    tab: 'Console',
    isBusyProcess: () => false,
    invoke: async (cmd, args) => { calls.push([cmd, args.id]); return g.packages },
    setNotice: () => {},
    updateChrome: () => {},
    drawRuntimeProgress: () => {},
  })
  assert.ok(g.coreRuntimes().some(pkg => pkg.id === 'fsr'))
  assert.ok(!g.coreRuntimes().some(pkg => pkg.id === 'xess'))
  const run = launcherFunction('runRuntimeAction', g)
  await run('all')
  await run('xess')
  assert.deepEqual(calls, [['install_runtimes', null], ['install_runtimes', 'xess']])
})

test('Play and Settings offer XeSS installation when Auto selects it or it is chosen explicitly', () => {
  const g = runtimeGlobals({ gameVendorId: 0x1002, intelAdapterPresent: false }, false)
  Object.assign(g, {
    runtimesChecked: true,
    settingValue: key => key === 'frame_generation' ? '2x' : 'default',
    getFieldDimState: () => ({ disabled: true }),
    config: { ...g.config, launch: { dlssInt8: 'off' } },
    isBusyProcess: () => false,
    updateInstalling: false,
  })
  const views = ['renderXessBannerOnPlay', 'renderDlssRuntimeCallouts'].map(name => launcherFunction(name, g))
  const install = /data-runtime="xess" data-unavailable="false">/
  for (const render of views) assert.match(render(), install)

  g.hardware = { gameVendorId: null, nvidiaAdapterPresent: true }
  for (const render of views) assert.doesNotMatch(render(), install)

  g.settingValue = key => {
    if (key === 'frame_generator') return 'xess'
    return key === 'frame_generation' ? '2x' : 'default'
  }
  for (const render of views) assert.match(render(), install)
})
test('DLSS FG install is not offered on an AMD-only PC even with the NVIDIA opt-in', async () => {
  const g = runtimeGlobals({ gameVendorId: 0x1002, amdAdapterPresent: true, intelAdapterPresent: false, nvidiaAdapterPresent: false }, true)
  assert.equal(g.canInstallDlssFg(), false)
  let invoked = 0
  Object.assign(g, {
    runtimeRequest: 0,
    tab: 'Console',
    isBusyProcess: () => false,
    invoke: async () => { invoked++; return g.packages },
    setNotice: () => {},
    updateChrome: () => {},
  })
  assert.equal(await launcherFunction('installRuntimeIds', g)(['streamline', 'mfg']), false)
  assert.equal(invoked, 0)
})

test('NVIDIA import refreshes adapter presence after choosing files', async () => {
  const g = runtimeGlobals({ gameVendorId: 0x10de, nvidiaAdapterPresent: true }, true)
  const calls = []
  const notices = []
  Object.assign(g, {
    runtimeRequest: 0,
    gpuDetectionComplete: true,
    tab: 'Console',
    isBusyProcess: () => false,
    invoke: async cmd => { calls.push(cmd); return g.packages },
    setNotice: (msg, error) => { if (error) notices.push(msg) },
    updateChrome: () => {},
    drawRuntimeProgress: () => {},
    open: async () => ['MFGUnlocker.dll'],
    detectHardware: async () => {
      g.hardware.gameVendorId = 0x1002
      g.hardware.nvidiaAdapterPresent = false
      return true
    },
  })
  await launcherFunction('runRuntimeAction', g)('import', 'mfg')
  assert.deepEqual(calls, [])
  assert.match(notices.at(-1), /GPU that is not installed/)
})

test('DLSS FG install waits for the newest refresh to confirm the same GPU', async () => {
  const g = runtimeGlobals({ gameVendorId: 0x10de, nvidiaAdapterPresent: true }, true)
  const pending = []
  const calls = []
  Object.assign(g, {
    runtimeRequest: 0,
    gpuDetectionComplete: true,
    tab: 'Console',
    isBusyProcess: () => false,
    canUseNvidiaOnlySettings: () => g.gpuDetectionComplete,
    detectHardware: () => {
      g.gpuDetectionComplete = false
      return new Promise(resolve => pending.push(resolve))
    },
    invoke: async (cmd, args) => {
      calls.push(args.id)
      if (args.id === 'streamline') void g.refreshHardware()
      return g.packages
    },
    setNotice: () => {},
    updateChrome: () => {},
    drawRuntimeProgress: () => {},
  })
  const install = launcherFunction('installRuntimeIds', g)(['streamline', 'mfg'])
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, ['streamline'])
  void g.refreshHardware()
  pending[0](false)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, ['streamline'])
  g.gpuDetectionComplete = true
  pending[1](true)
  assert.equal(await install, true)
  assert.deepEqual(calls, ['streamline', 'mfg'])
})

test('runtime operations stop and do not publish status when the executable changes', async () => {
  for (const action of ['installRuntimeIds', 'runRuntimeAction']) {
    const g = runtimeGlobals({ gameVendorId: 0x10de, nvidiaAdapterPresent: true }, true)
    const newStatuses = [{ id: 'fsr', status: 'Missing' }]
    const calls = []
    const notices = []
    Object.assign(g, {
      runtimeRequest: 0,
      tab: 'Console',
      isBusyProcess: () => false,
      invoke: async (cmd, args) => {
        calls.push(args.id)
        g.config.paths.larpExe = 'D:\\Other\\vodka.exe'
        g.packages = newStatuses
        return []
      },
      setNotice: (msg, error) => { if (error) notices.push(msg) },
      updateChrome: () => {},
      drawRuntimeProgress: () => {},
    })
    const run = launcherFunction(action, g)
    if (action === 'installRuntimeIds') {
      assert.equal(await run(['streamline', 'mfg']), false)
      assert.deepEqual(calls, ['streamline'])
    } else {
      await run('fsr')
      assert.deepEqual(calls, ['fsr'])
    }
    assert.equal(g.packages, newStatuses)
    assert.match(notices.at(-1), /game executable changed/)
  }
})

test('DLSS FG install stops before the next package if NVIDIA permission is lost', async () => {
  const g = runtimeGlobals({ gameVendorId: null, nvidiaAdapterPresent: true }, true)
  const calls = []
  const notices = []
  Object.assign(g, {
    runtimeRequest: 0,
    tab: 'Console',
    isBusyProcess: () => false,
    invoke: async (cmd, args) => {
      calls.push(args.id)
      g.canUseNvidiaOnlySettings = () => false
      return g.packages
    },
    setNotice: (msg, error) => { if (error) notices.push(msg) },
    updateChrome: () => {},
    drawRuntimeProgress: () => {},
  })
  await launcherFunction('installRuntimeIds', g)(['streamline', 'mfg'])
  assert.deepEqual(calls, ['streamline'])
  assert.match(notices.at(-1), /NVIDIA runtimes are locked/)
})

test('a failed hardware refresh removes NVIDIA runtime rows', async () => {
  const g = runtimeGlobals({ gameVendorId: 0x10de, nvidiaAdapterPresent: true }, true)
  const render = launcherFunction('renderRuntimes', g)
  let html = render()
  assert.match(html, /data-runtime-category="nvidia"/)
  Object.assign(g, {
    hardwareRequest: 0,
    tab: 'Runtimes',
    invoke: async () => { throw new Error('DXGI error') },
    settingsLoadFailure: undefined,
    setNotice: () => {},
    renderPane: () => { html = render() },
    updateChrome: () => {},
    config: { ...g.config, launch: { cpuOptimized: false } },
  })
  assert.equal(await launcherFunction('detectHardware', g)(), false)
  assert.doesNotMatch(html, /data-runtime-category="nvidia"/)
  assert.match(html, /data-runtime="xess"/)
})