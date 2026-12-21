import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'

import { StackActions, StackRouter } from '../mobile/node_modules/expo-router/build/react-navigation/routers'
import * as lessons from '../shared/lessons/drawingLessons'
import { drawingLessonById } from '../shared/lessons/drawingLessons'
import { lessonGeometryLoaders } from '../shared/lessons/lesson-geometry.generated'
import { newDrawing } from '../mobile/src/data/drawingSession'
import { setLiveDrawingSession } from '../mobile/src/features/draw/liveDrawingSession'
import * as lessonPractice from '../mobile/src/features/learn/lessonPractice'
import { lessonSessionId } from '../mobile/src/features/learn/lessonPractice'
import * as cameraFreeModule from '../mobile/src/features/paper/cameraFree'
import { cameraFreePlan } from '../mobile/src/features/paper/cameraFree'
import * as drawInsteadModule from '../mobile/src/features/paper/drawInstead'
import { pictureRouteParams } from '../mobile/src/features/paper/paperPicture'
import { createHookRuntime, loadHookModule, stubbedModules, ticks } from './paper-hook-harness'

// Drawing the same picture without the camera (#113), with the real stack router and fakes for the camera.

const routeNames = ['index', 'drawings', 'draw/[id]', 'draw-more', 'picture/[id]', 'paper', 'learn/[level]/[id]']
const router = StackRouter({})
const options = { routeNames, routeParamList: {}, routeGetIdList: {} }
type State = ReturnType<typeof router.getInitialState>
type Action = Parameters<typeof router.getStateForAction>[1]
const fish = { id: 'fish', level: 'simple' }
const fishPicture = { id: 'fish', level: 'simple' as const, name: 'Fish', category: 'ocean', line: { kind: 'inline', xml: '' } }
const fishLesson = drawingLessonById('simple/fish')!
const names = (state: State) => state.routes.map((route) => route.name)
const top = (state: State) => state.routes[state.index]

/** The app's stack, driven through the real cameraFreeOptions that both camera cards use. */
function createApp(picture: object = fishPicture, params: Record<string, string> = fish, enabled = true) {
  let state = router.getInitialState(options)
  const handedOff: (string | undefined)[] = []
  const dispatch = (action: Action) => {
    const next = router.getStateForAction(state, action, options)
    assert.ok(next, `the stack handles ${action.type}`)
    state = next as State
  }
  const navigation = loadHookModule<typeof import('../mobile/src/features/paper/paperNavigation')>('mobile/src/features/paper/paperNavigation.ts', {
    'expo-router': { router: {} },
    '../../devKit': { paperLockEnabled: false, traceBuddy2Enabled: enabled },
    './cameraFree': cameraFreeModule,
    './drawInstead': drawInsteadModule,
    './paperPicture': { pictureRouteParams },
    './usePhotoLease': { photoHandoff: { handOff: (uri?: string) => { handedOff.push(uri) } } },
  })
  // On paper's routes are a nested stack: the screen's navigation has the app's stack as its parent.
  const appStack = { dispatch: dispatch as never, getParent: () => undefined, getState: () => state }
  const screen = { dispatch() { assert.fail('On paper leaves through the app stack') }, getParent: () => appStack, getState: () => undefined }
  return {
    dispatch, handedOff,
    state: () => state,
    openPaper: () => dispatch(StackActions.replace('paper', { screen: '[id]', params })),
    options: (photoUri?: string) => navigation.cameraFreeOptions(screen, params, picture as never, photoUri),
  }
}

const fromPicture = (app = createApp()) => {
  app.dispatch(StackActions.push('picture/[id]', fish))
  app.openPaper()
  return app
}
const fromDrawing = (drawParams: object = fish, app = createApp()) => {
  app.dispatch(StackActions.push('draw/[id]', drawParams))
  const drawing = top(app.state()).key
  app.dispatch(StackActions.push('draw-more'))
  app.openPaper()
  return { app, drawing }
}

// 1. From a picture: one tap gives the same Fish, on the screen or as its step cards. Back goes Home, not to the card.
{
  const screen = fromPicture()
  const choices = screen.options()!
  assert.equal(choices.fromDrawing, false)
  assert.equal(choices.steps, 'open')
  choices.onDraw()
  assert.deepEqual(names(screen.state()), ['index', 'draw/[id]'])
  assert.deepEqual(top(screen.state()).params, fish)
  choices.onDraw()
  choices.onSteps()
  assert.deepEqual(names(screen.state()), ['index', 'draw/[id]'], 'late taps on the closing card do nothing')

  const steps = fromPicture()
  steps.options()!.onSteps()
  assert.deepEqual(names(steps.state()), ['index', 'learn/[level]/[id]'])
  assert.deepEqual(top(steps.state()).params, { ...fish, cards: '1' }, 'the lesson for this very picture in step-cards entry mode')
  steps.dispatch(StackActions.pop())
  assert.deepEqual(names(steps.state()), ['index'], 'Close leaves the step cards; the camera card does not come back')

  // Reopening is a fresh choice with the same two ways.
  steps.dispatch(StackActions.push('picture/[id]', fish))
  steps.openPaper()
  assert.equal(steps.options()!.steps, 'open')
  assert.deepEqual(names(steps.state()), ['index', 'paper'])
}

// 2. From a drawing: on screen is that same drawing, and closing the step cards returns to it too.
{
  const { app, drawing } = fromDrawing()
  const choices = app.options('file:///photo.jpg')!
  assert.equal(choices.fromDrawing, true)
  choices.onDraw()
  assert.deepEqual(names(app.state()), ['index', 'draw/[id]'])
  assert.equal(top(app.state()).key, drawing, 'the same Draw screen, strokes and all')
  choices.onDraw()
  assert.equal(top(app.state()).key, drawing, 'a second tap neither closes nor replaces the drawing')
  assert.deepEqual(app.handedOff, [], 'no new Draw was opened')

  const steps = fromDrawing()
  steps.app.options()!.onSteps()
  assert.deepEqual(names(steps.app.state()), ['index', 'draw/[id]', 'learn/[level]/[id]'])
  steps.app.dispatch(StackActions.pop())
  assert.equal(top(steps.app.state()).key, steps.drawing)

  // A drawing that is the lesson's own saved copy: the lesson could start it over underneath, so it isn't offered.
  const colored = fromDrawing({ id: 'fish', sessionId: lessonSessionId(fishLesson) })
  const own = colored.app.options()!
  assert.equal(own.steps, 'used')
  own.onSteps()
  assert.equal(top(colored.app.state()).name, 'paper')
  own.onDraw()
  assert.equal(top(colored.app.state()).key, colored.drawing)
  assert.equal(fromDrawing({ id: 'fish', sessionId: 'another' }).app.options()!.steps, 'open')
  // Start fresh on the finished lesson is a new drawing under the lesson's ID: its step cards are safe to open.
  assert.equal(fromDrawing({ id: 'fish', sessionId: lessonSessionId(fishLesson), fresh: '1' }).app.options()!.steps, 'open')

  // #171-1 (r4990483351): after Save a copy, the draw route params keep the lesson's sessionId, while the live
  // editor holds the copy under a new sessionId. cameraFreePlan must read the live sessionId and offer step cards.
  {
    const savedCopy = fromDrawing({ id: 'fish', sessionId: lessonSessionId(fishLesson) })
    const releaseLesson = setLiveDrawingSession(savedCopy.drawing, lessonSessionId(fishLesson))
    assert.equal(savedCopy.app.options()!.steps, 'used', 'while live editor holds the lesson slot, step cards stay hidden')
    const releaseCopy = setLiveDrawingSession(savedCopy.drawing, 'practice-saved-copy-1')
    assert.equal(savedCopy.app.options()!.steps, 'open', 'after Save a copy, live sessionId differs so step cards are offered')
    releaseLesson()
    releaseCopy()
  }

  // Also verify DrawScreen itself keeps liveDrawingSession updated on Save a copy without calling setParams.
  {
    let setParamsCalls = 0
    const routeKey = 'draw-route-key-live'
    const jsx = (type: unknown, props: Record<string, unknown>) => ({ type, props })
    const native = {
      StyleSheet: { create: <T,>(styles: T) => styles, absoluteFill: {} },
      View: 'View', ScrollView: 'ScrollView', Pressable: 'Pressable', ActivityIndicator: 'ActivityIndicator',
      Platform: { OS: 'ios', isPad: false },
      AppState: { addEventListener: () => ({ remove() {} }) },
      BackHandler: { addEventListener: () => ({ remove() {} }) },
      useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1 }),
    }
    const lessonDrawing = { ...newDrawing({ kind: 'drawing', drawingId: 'fish', drawingName: 'Fish', drawingTheme: 'Ocean' }), sessionId: lessonSessionId(fishLesson), lessonFinished: true }
    let currentSession = lessonDrawing
    let setSessionFn: ((next: typeof lessonDrawing) => void) | undefined
    let active = createHookRuntime()
    const React = new Proxy({}, { get: (_t, name) => (active.React as unknown as Record<string | symbol, unknown>)[name] })
    const { default: DrawScreen } = loadHookModule<typeof import('../mobile/src/features/draw/DrawScreen')>('mobile/src/features/draw/DrawScreen.tsx', stubbedModules({
      react: React,
      'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
      'react-native': native,
      'expo-router': {
        useLocalSearchParams: () => ({ id: 'fish', sessionId: lessonSessionId(fishLesson) }),
        useNavigation: () => ({
          getState: () => ({ index: 1, routes: [{ key: 'home', name: 'index' }, { key: routeKey, name: 'draw/[id]', params: { id: 'fish', sessionId: lessonSessionId(fishLesson) } }] }),
          setParams: () => { setParamsCalls += 1 },
        }),
        useFocusEffect: () => undefined,
        router: { push() {} },
      },
      'react-native-safe-area-context': { SafeAreaView: 'SafeAreaView', useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) },
      'react-native-gesture-handler': { Gesture: { Pan: () => ({ activeOffsetY: () => ({ failOffsetX: () => ({ onEnd: () => ({}) }) }) }) } },
      '../../data/usePictureLine': { usePictureLine: () => ({ status: 'ready', xml: '<svg/>' }) },
      '../../data/catalog': { lineForSource: () => ({}), paramsForSource: () => fish, resolvePicture: () => fishPicture, sourceForPicture: () => lessonDrawing.source },
      '../../data/nativeStorage': { drawingToolPreference: { read: async () => ({ value: { brushToolId: 'marker', markerWidth: 9, markerColor: '#18243A', colorChoices: {} } }), update: async () => undefined } },
      '../../data/drawingLibrary': { newDrawing, isWorthKeeping: () => true },
      '../../data/drawingImageFiles': { keepDrawingImages: () => async () => undefined },
      '../drawings/drawingsModel': { drawFallbackViewState: () => ({ kind: 'loading' }) },
      '../../ui/theme': await import('../mobile/src/ui/theme'),
      '../learn/lessonPractice': lessonPractice,
      '../learn/lessonStorage': { readDrawingToOpen: async () => lessonDrawing },
      '../paper/usePhotoLease': { photoHandoff: { hold: () => async () => undefined } },
      './liveDrawingSession': await import('../mobile/src/features/draw/liveDrawingSession'),
      './drawMoreState': { useDrawMore: () => ({ setMore() {} }) },
      './drawingToolsModel': await import('../mobile/src/features/draw/drawingToolsModel'),
      './fillGuide': { supportsFill: () => true },
      './guideVisibility': await import('../mobile/src/features/draw/guideVisibility'),
      './canvasFeedback': { editorSurface: () => ({ canvasDisabled: false }) },
      '../done/finishDestinationModel': await import('../mobile/src/features/done/finishDestinationModel'),
      './useDrawSession': {
        useDrawSession: (initial: typeof lessonDrawing) => {
          const [session, setSession] = active.React.useState(initial)
          currentSession = session
          setSessionFn = setSession
          return { session, change() {}, saveLatest: async () => 'saved', saveInBackground: async () => 'saved', saveCopy: async () => 'saved', freeze: async () => session, release() {}, clear: async () => 'cleared', refreshStamp: async () => true, verify: async () => undefined, canRedo: false, saveFailed: false, changedElsewhere: false, deleted: false }
        },
      },
    }))
    let screen = jsx(DrawScreen, {}) as { type: (p: unknown) => unknown; props: Record<string, unknown> }
    for (let step = 0; step < 2; step += 1) {
      active = createHookRuntime()
      active.render(screen.type, screen.props)
      await ticks(2)
      screen = active.render(screen.type, screen.props) as typeof screen
    }
    const drawRuntime = createHookRuntime()
    active = drawRuntime
    drawRuntime.render(screen.type, screen.props)
    const stackWithPaper = {
      index: 2,
      routes: [
        { key: 'home', name: 'index' },
        { key: routeKey, name: 'draw/[id]', params: { id: 'fish', sessionId: lessonSessionId(fishLesson) } },
        { key: 'paper-1', name: 'paper', params: fish },
      ],
    }
    assert.equal(cameraFreePlan(stackWithPaper, fish, fishPicture).steps.kind, 'used', 'DrawScreen registers lesson sessionId')
    setSessionFn!({ ...currentSession, sessionId: 'practice-copy-from-screen' })
    drawRuntime.render(screen.type, screen.props)
    assert.equal(setParamsCalls, 0, 'Save a copy never calls setParams')
    assert.equal(cameraFreePlan(stackWithPaper, fish, fishPicture).steps.kind, 'open', 'DrawScreen updates live sessionId so step cards appear')
    drawRuntime.unmount()
  }
}

// 2b. #171-2 (review 6427048664): Follow step cards on an already-finished Fish opens Step 1 without resetting the finished attempt.
{
  const jsx = (type: unknown, props: Record<string, unknown>) => ({ type, props })
  const textOf = (value: unknown): string => Array.isArray(value) ? value.map(textOf).join('') : typeof value === 'string' || typeof value === 'number' ? String(value) : ''
  type Elem = { type: unknown; props: Record<string, unknown> }
  const walk = (node: unknown, open: readonly unknown[] = []): Elem[] => {
    if (Array.isArray(node)) return node.flatMap((child) => walk(child, open))
    if (!node || typeof node !== 'object' || !('props' in node)) return []
    const el = node as Elem
    if (open.includes(el.type)) return walk((el.type as (p: unknown) => unknown)(el.props), open)
    return [el, ...walk(el.props.children, open)]
  }
  const finishedFish = {
    ...newDrawing({ kind: 'drawing', drawingId: 'fish', drawingName: 'Fish', drawingTheme: 'Ocean' }),
    sessionId: lessonSessionId(fishLesson),
    strokes: [{ path: 'M 1 1 L 5 5', color: '#18243A', width: 9, opacity: 1, mode: 'draw' as const, lessonStep: 0 }],
    lessonFinished: true,
  }
  const finishedProgress = { version: 1 as const, completedLessonIds: [fishLesson.id], stepByLessonId: { [fishLesson.id]: fishLesson.stepCount - 1 } }

  async function mountLesson(cardsParam?: string) {
    let progressSaves = 0
    let restarts = 0
    let backCalls = 0
    let active = createHookRuntime()
    const React = new Proxy({}, {
      get: (_t, name) => name === 'useEffectEvent'
        ? <T extends (...args: never[]) => unknown>(fn: T) => fn
        : name === 'useSyncExternalStore'
          ? (_sub: unknown, get: () => unknown) => get()
          : (active.React as unknown as Record<string | symbol, unknown>)[name],
    })
    const cueMod = await import('../mobile/src/features/learn/lessonCue')
    const themeMod = await import('../mobile/src/ui/theme')
    const lessonMod = loadHookModule<typeof import('../mobile/src/features/learn/LessonScreen')>('mobile/src/features/learn/LessonScreen.tsx', stubbedModules({
      react: React,
      'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
      'react-native': {
        StyleSheet: { create: <T,>(styles: T) => styles },
        ActivityIndicator: 'ActivityIndicator', Alert: { alert() {} },
        AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
        ScrollView: 'ScrollView', View: 'View',
        useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1 }),
      },
      'react-native-reanimated': { __esModule: true, default: { View: 'AnimatedView' }, ReduceMotion: { System: 0 }, ZoomIn: { duration: () => ({ reduceMotion: () => ({}) }) }, useReducedMotion: () => true },
      'react-native-safe-area-context': { SafeAreaView: 'SafeAreaView', useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) },
      'expo-router': {
        useLocalSearchParams: () => ({ level: 'simple', id: 'fish', ...(cardsParam ? { cards: cardsParam } : {}) }),
        useNavigation: () => ({ dispatch() {} }),
        useFocusEffect: () => undefined,
        router: { canGoBack: () => true, back: () => { backCalls += 1 }, replace() {}, dismissTo() {} },
      },
      'expo-router/react-navigation': { usePreventRemove: () => undefined },
      '../../../../shared/lessons/drawingLessons': lessons,
      '../../../../shared/lessons/lesson-geometry.generated': { lessonGeometryLoaders },
      '../../data/catalog': { resolvePicture: () => fishPicture, sourceForPicture: () => finishedFish.source },
      '../../data/drawingLibrary': { newDrawing },
      '../../data/usePictureLine': { usePictureLine: () => ({ status: 'ready', xml: '<svg/>' }) },
      '../../ui/Button': { Button: 'Button' },
      '../../ui/CanvasButton': { CanvasButton: 'CanvasButton' },
      '../../ui/Icon': { Icon: 'Icon' },
      '../../ui/PressTarget': { PressTarget: 'PressTarget' },
      '../../ui/Text': { Text: 'Text' },
      '../../ui/theme': themeMod,
      '../../ui/useReduceMotion': { useReduceMotion: () => true },
      '../draw/canvasFeedback': { editorSurface: () => ({ canvasDisabled: false }) },
      '../draw/drawingHistory': await import('../mobile/src/features/draw/drawingHistory'),
      '../draw/useDrawSession': {
        useDrawSession: (initial: typeof finishedFish) => ({
          session: initial, change() {}, lessonHistory: { byStep: {} }, clearLessonStep() {}, undoLessonStep() {}, redoLessonStep() {},
          saveLatest: async () => 'saved', saveInBackground: async () => 'saved', saveCopy: async () => 'saved', release() {}, clear: async () => 'cleared',
          withLease: async (run: (lease: unknown) => Promise<unknown>) => run({ id: initial.sessionId }), verify: async () => undefined,
          saveFailed: false, changedElsewhere: false, deleted: false,
        }),
      },
      './lessonCue': cueMod,
      './lessonPractice': lessonPractice,
      './lessonStorage': {
        lessonProgressGuard: () => () => true,
        readLessonAttempt: async () => ({ drawing: finishedFish, progress: finishedProgress, archive: null }),
        readLessonMuted: async () => true,
        saveLessonMuted: async () => undefined,
        saveLessonProgress: async () => { progressSaves += 1; return 'current' },
        restartSavedLesson: async () => { restarts += 1; return 'current' },
      },
      './useLessonSpeech': { useLessonSpeech: () => ({ speak() {}, speakAutomatically() {}, stop() {} }) },
    }))
    // LessonScreen -> LoadLesson -> LessonPlayer
    active = createHookRuntime()
    const loadEl = active.render(lessonMod.default as never) as Elem
    active = createHookRuntime()
    active.render(loadEl.type as never, loadEl.props as never)
    await ticks(3)
    const playerEl = active.render(loadEl.type as never, loadEl.props as never) as Elem
    const playerRuntime = createHookRuntime()
    active = playerRuntime
    const renderPlayer = () => walk(playerRuntime.render(playerEl.type as never, playerEl.props as never), [lessonMod.LessonControls, lessonMod.LessonControl])
    return {
      renderPlayer,
      initialSession: (playerEl.props.data as { initial: typeof finishedFish }).initial,
      counts: () => ({ progressSaves, restarts, backCalls }),
      unmount: () => playerRuntime.unmount(),
    }
  }

  // Opening normally (no cards param) still shows the finished celebration screen.
  const normal = await mountLesson()
  const normalTree = normal.renderPlayer()
  assert.ok(normalTree.some(({ type }) => typeof type === 'function' && (type as { name: string }).name === 'LessonFinish'), 'normal entry on finished lesson still shows completion screen')
  normal.unmount()

  // Opening from Follow step cards (cards='1') shows Step 1 of N without resetting or modifying the finished lesson.
  const cards = await mountLesson('1')
  assert.notEqual(cards.initialSession.sessionId, lessonSessionId(fishLesson), 'cards mode uses a separate blank drawing, not the lesson slot')
  const firstTree = cards.renderPlayer()
  const texts = firstTree.filter(({ type }) => type === 'Text').map(({ props }) => textOf(props.children))
  assert.ok(texts.includes(`Step 1 of ${fishLesson.stepCount}`), `Follow step cards opens Step 1, got: ${JSON.stringify(texts)}`)
  assert.equal(firstTree.some(({ type }) => typeof type === 'function' && (type as { name: string }).name === 'LessonFinish'), false, 'does not show completion screen')
  // Stepping through all steps and tapping Finish never writes lesson progress or restarts the finished attempt.
  for (let s = 0; s < fishLesson.stepCount - 1; s += 1) {
    const advance = cards.renderPlayer().find(({ type, props }) => type === 'PressTarget' && (props.accessibilityLabel === 'Skip' || props.accessibilityLabel === 'Next'))!
    ;(advance.props.onPress as () => void)()
    await ticks(3)
  }
  const lastTree = cards.renderPlayer()
  const lastTexts = lastTree.filter(({ type }) => type === 'Text').map(({ props }) => textOf(props.children))
  assert.ok(lastTexts.includes(`Step ${fishLesson.stepCount} of ${fishLesson.stepCount}`), 'reaches the final step card')
  const finishBtn = lastTree.find(({ type, props }) => type === 'PressTarget' && props.accessibilityLabel === 'Finish')!
  ;(finishBtn.props.onPress as () => void)()
  assert.deepEqual(cards.counts(), { progressSaves: 0, restarts: 0, backCalls: 1 }, 'stepping through cards and finishing never modifies the finished lesson')
  cards.unmount()
}

// 3. No step cards for this exact picture: on-screen drawing only. Without the 2.0 routes, neither.
{
  for (const picture of [
    { id: 'fish', level: 'detailed' as const }, { id: 'my-name', level: 'simple' as const },
    { id: 'my-photo' }, { id: 'fish' },
  ]) {
    const plan = cameraFreePlan(undefined, fish, picture)
    assert.equal(plan.steps.kind, 'none', `${picture.level ?? 'no level'}/${picture.id}`)
    assert.equal(plan.draw.kind, 'replace')
  }
  for (const { pictureId, level } of lessons.drawingLessonIndex) {
    assert.equal(cameraFreePlan(undefined, fish, { id: pictureId, level }).steps.kind, 'open', `${level}/${pictureId}`)
  }
  const photo = fromPicture(createApp({ id: 'my-photo' }, { id: 'my-photo', photo: 'file:///photo.jpg' }))
  const choices = photo.options('file:///photo.jpg')!
  choices.onSteps()
  assert.equal(top(photo.state()).name, 'paper')
  choices.onDraw()
  assert.deepEqual(top(photo.state()).params, { id: 'my-photo', photo: 'file:///photo.jpg' })
  assert.deepEqual(photo.handedOff, ['file:///photo.jpg'], 'the photo file is kept through the switch')
  assert.equal(createApp(fishPicture, fish, false).options(), undefined)
}

// 4. The permission question is asked once at most, and Settings is read again on return.
type Permission = { status: 'undetermined' | 'denied' | 'granted'; granted: boolean; canAskAgain: boolean }
const answer = (status: Permission['status'], canAskAgain = status !== 'denied'): Permission => ({ status, granted: status === 'granted', canAskAgain })

function createCamera(start: Permission, settingsOpen = true) {
  const runtime = createHookRuntime()
  const phone = { permission: start, answerTo: answer('denied'), asked: 0, read: 0, settings: 0, alerts: [] as string[], failAsk: false, slowRead: false }
  let known = start
  const listeners = new Set<(state: string) => void>()
  const { useCameraAccess } = loadHookModule<typeof import('../mobile/src/features/paper/useCameraAccess')>('mobile/src/features/paper/useCameraAccess.ts', {
    react: runtime.React,
    'react-native': {
      Alert: { alert: (_title: string, message: string) => { phone.alerts.push(message) } },
      AppState: { addEventListener: (_name: string, listener: (state: string) => void) => {
        listeners.add(listener)
        return { remove: () => listeners.delete(listener) }
      } },
      Linking: { openSettings: async () => {
        phone.settings += 1
        if (!settingsOpen) throw new Error('unavailable')
      } },
    },
    'expo-camera': { useCameraPermissions: () => [known, request, get] },
    './paperTheme': { paperTheme: { timing: { saveDelayMs: 400 } } },
  }, { setTimeout: () => 0, clearTimeout: () => {} })
  async function request() {
    phone.asked += 1
    await ticks(1)
    if (phone.failAsk) throw new Error('no answer')
    phone.permission = phone.answerTo
    known = phone.permission
    return known
  }
  async function get() {
    phone.read += 1
    // A slow read reports what the phone said when it started, however late it lands.
    const seen = phone.permission
    if (phone.slowRead) await ticks(3)
    known = seen
    return known
  }
  return {
    phone,
    render: () => runtime.render(useCameraAccess),
    comeBack: async () => {
      for (const state of ['background', 'active']) listeners.forEach((listener) => listener(state))
      await ticks()
    },
    close: () => {
      runtime.unmount()
      assert.equal(listeners.size, 0, 'a closed screen stops listening')
    },
  }
}

// Android still allows asking after a first no (canAskAgain): that is denied here as well.
for (const denied of [answer('denied'), answer('denied', true)]) {
  const app = createCamera(answer('undetermined'))
  app.phone.answerTo = denied
  assert.equal(app.render().access, 'ask')
  assert.equal(app.phone.asked, 0, 'nothing asks by itself')
  app.render().retry()
  app.render().retry()
  await ticks()
  assert.equal(app.phone.asked, 1, 'a double tap asks once')
  assert.equal(app.render().access, 'denied')
  app.render().retry()
  await ticks()
  assert.equal(app.phone.asked, 1, 'a no is never asked again')

  // To Settings and back, still off: the same card.
  app.render().openSettings()
  await ticks()
  assert.equal(app.phone.settings, 1)
  const reads = app.phone.read
  await app.comeBack()
  assert.equal(app.phone.read, reads + 1, 'read again on return')
  assert.equal(app.render().access, 'denied')
  assert.equal(app.render().cameraOn, false)

  // Back again with Camera on: the preview mounts on this same screen.
  app.phone.permission = answer('granted')
  await app.comeBack()
  assert.equal(app.render().access, null)
  assert.equal(app.render().cameraOn, true)
  assert.equal(app.render().camera, 'starting', 'and waits for its own frames')
  // Turned off later: the card returns.
  app.phone.permission = denied
  await app.comeBack()
  assert.equal(app.render().access, 'denied')
  assert.equal(app.phone.asked, 1)
  app.close()
}

{
  // The question makes the app inactive; coming back while it's open doesn't read the old answer over the new one.
  const during = createCamera(answer('undetermined'))
  during.phone.slowRead = true
  during.render().retry()
  await during.comeBack()
  await ticks(6)
  assert.equal(during.render().access, 'denied')
  assert.equal(during.phone.asked, 1)
  during.render().retry()
  await ticks(6)
  assert.equal(during.phone.asked, 1, 'no second question after coming back mid-question')
  during.close()

  // A read that started before the question and lands after the no still can't reopen the question.
  const stale = createCamera(answer('undetermined'))
  stale.phone.slowRead = true
  stale.render()
  void stale.comeBack()
  const tap = stale.render().retry
  tap()
  await ticks(8)
  assert.equal(stale.phone.permission.status, 'denied')
  assert.equal(stale.render().access, 'denied', 'the late undetermined read does not bring back Turn on camera')
  tap()
  stale.render().retry()
  await ticks(6)
  assert.equal(stale.phone.asked, 1, 'a queued tap from before the answer asks nothing')
  stale.close()

  // Reopening On paper after a no shows the card at once, without a question.
  const reopened = createCamera(answer('denied', true))
  assert.equal(reopened.render().access, 'denied')
  assert.equal(reopened.phone.asked, 0)
  reopened.close()

  // A camera that failed while allowed: Try again restarts it and never asks.
  const failed = createCamera(answer('granted'))
  failed.render().onMountError()
  assert.equal(failed.render().access, 'unavailable')
  failed.render().retry()
  await ticks()
  assert.equal(failed.render().access, null)
  assert.equal(failed.phone.asked, 0)
  failed.close()

  // A question that never reached the family can be tried again. Settings that won't open says where to look.
  const broken = createCamera(answer('undetermined'), false)
  broken.phone.failAsk = true
  broken.render().retry()
  await ticks()
  broken.phone.failAsk = false
  assert.equal(broken.render().access, 'ask')
  broken.render().retry()
  await ticks()
  assert.equal(broken.phone.asked, 2)
  broken.render().openSettings()
  await ticks()
  assert.deepEqual(broken.phone.alerts, ['Choose TraceBuddy in Settings to turn on Camera.'])
  broken.close()
}

// 5. The card: what it offers in each state, in reading order.
{
  type Node = { type: unknown; props: Record<string, unknown> }
  const themeModule = await import('../mobile/src/ui/theme')
  const paperThemeModule = await import('../mobile/src/features/paper/paperTheme')
  const jsx = (type: unknown, props: Record<string, unknown>) => ({ type, props })
  let window = { width: 390, height: 844, fontScale: 1 }
  const render = (access: string, cameraFree?: object) => {
    const runtime = createHookRuntime()
    const { PermissionCard } = loadHookModule<typeof import('../mobile/src/features/paper/PermissionCard')>('mobile/src/features/paper/PermissionCard.tsx', {
      react: runtime.React,
      'react/jsx-runtime': { jsx, jsxs: jsx },
      'react-native': {
        AccessibilityInfo: { announceForAccessibility() {} }, StyleSheet: { create: (styles: unknown) => styles },
        useWindowDimensions: () => window, View: 'View',
      },
      'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 0, bottom: 21, left: 47, right: 47 }) },
      '../../ui/Button': { Button: 'Button' },
      '../../ui/Text': { Text: 'Text' },
      '../../ui/theme': themeModule,
      './BottomCard': { BottomCard: 'BottomCard' },
      './PaperControls': { TopBar: 'TopBar' },
      './paperTheme': paperThemeModule,
    })
    const found: Node[] = []
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) node.forEach(walk)
      else if (node && typeof node === 'object' && 'props' in node) {
        found.push(node as Node)
        walk((node as Node).props.children)
      }
    }
    const card = runtime.render(PermissionCard as never, { access, reduceMotion: true, onAllow() {}, onOpenSettings() {}, cameraFree } as never) as Node
    walk(card)
    runtime.unmount()
    return {
      card,
      buttons: found.filter(({ type }) => type === 'Button'),
      labels: found.filter(({ type }) => type === 'Button').map(({ props }) => props.label),
      text: found.filter(({ type }) => type === 'Text').map(({ props }) => props.children).join(' '),
    }
  }
  const pressed: string[] = []
  const free = (fromDrawing: boolean, steps: string) => ({ fromDrawing, steps, onDraw: () => pressed.push('draw'), onSteps: () => pressed.push('steps') })

  const denied = render('denied', free(false, 'open'))
  assert.deepEqual(denied.labels, ['Draw on the screen', 'Follow step cards', 'Open Settings'], 'drawing first; nothing that asks again')
  denied.buttons.slice(0, 2).forEach(({ props }) => (props.onPress as () => void)())
  assert.deepEqual(pressed, ['draw', 'steps'])
  assert.deepEqual(render('denied', free(true, 'open')).labels, ['Back to your drawing', 'Follow step cards', 'Open Settings'])
  assert.deepEqual(render('denied', free(true, 'used')).labels, ['Back to your drawing', 'Open Settings'])
  const none = render('denied', free(false, 'none'))
  assert.deepEqual(none.labels, ['Draw on the screen', 'Open Settings'])
  assert.match(none.text, /doesn’t have step cards/)
  assert.deepEqual(render('denied').labels, ['Open Settings'], 'without the 2.0 routes')
  assert.deepEqual(render('ask', free(false, 'open')).labels, ['Turn on camera', 'Draw on the screen', 'Follow step cards'])
  assert.deepEqual(render('unavailable', free(false, 'open')).labels, ['Try again', 'Draw on the screen', 'Follow step cards'])

  // Sideways the two ways share a row, except at the largest text; the card always leaves Close in view.
  window = { width: 844, height: 390, fontScale: 1 }
  const wide = render('denied', free(false, 'open'))
  assert.ok(wide.buttons[0].props.style, 'side by side')
  assert.ok((wide.card.props.maxHeight as number) <= window.height - 21 - paperThemeModule.paperTheme.size.topButton)
  window = { width: 844, height: 390, fontScale: 2.5 }
  assert.ok(!render('denied', free(false, 'open')).buttons[0].props.style, 'stacked')
}

// 6. Neither way can reach the camera: Draw and the step cards never import it.
for (const folder of ['draw', 'learn']) {
  const root = new URL(`../mobile/src/features/${folder}/`, import.meta.url)
  for (const file of readdirSync(root)) {
    assert.doesNotMatch(readFileSync(new URL(file, root), 'utf8'), /expo-camera|tracebuddy-ar|useCameraAccess/, `${folder}/${file}`)
  }
}

console.log('Camera-free checks passed.')
