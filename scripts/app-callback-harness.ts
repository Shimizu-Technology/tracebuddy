// Runs one useCallback body from mobile/App.tsx (the 1.x screen) against the bindings a check supplies.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { isLibraryReplayRepairError } from '../mobile/src/data/libraryReplay'
import { clearLeftoverMessage } from '../mobile/src/data/legacyClearSession'

const app = ts.createSourceFile('App.tsx', readFileSync('mobile/App.tsx', 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)

export function callback(name: string, bindings: Record<string, unknown>) {
  let source = ''
  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(app) === name && node.initializer && ts.isCallExpression(node.initializer)) {
      source = node.initializer.arguments[0].getText(app)
    }
    ts.forEachChild(node, visit)
  }
  visit(app)
  assert.ok(source, name)
  const js = ts.transpileModule('const action = ' + source + '; action', { compilerOptions: { target: ts.ScriptTarget.ES2023 } })
  return runInNewContext(js.outputText, { ...bindings })
}

/** Runs the body of the one useEffect in mobile/App.tsx whose source contains `marker`, against `bindings`. */
export function effect(marker: string, bindings: Record<string, unknown>) {
  const found: string[] = []
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && node.expression.getText(app) === 'useEffect' && node.arguments[0]?.getText(app).includes(marker)) {
      found.push(node.arguments[0].getText(app))
    }
    ts.forEachChild(node, visit)
  }
  visit(app)
  assert.equal(found.length, 1, marker)
  const js = ts.transpileModule('const action = ' + found[0] + '; action', { compilerOptions: { target: ts.ScriptTarget.ES2023 } })
  return (runInNewContext(js.outputText, { ...bindings }) as () => unknown)()
}

/**
 * The household state the 1.x screen keeps in memory, as refs and recorded setter calls. `ui` holds the value each
 * setter last received. Pass `preferences` and `progress` as what the screen loaded before Clear all.
 */
export function householdBindings(shared: Record<string, unknown>, loaded: { preferences?: unknown; progress?: unknown } = {}) {
  const ui: Record<string, unknown> = {}
  const setter = (name: string) => (value: unknown) => { ui[name] = value }
  const setters = [
    'setUploadedImage', 'setSelectedDrawing', 'setDrawingPreferences', 'setDrawingPreferencesMessage', 'setLearningProgress',
    'setLearningProgressMessage', 'setSelectedLesson', 'setSelectedActivityId', 'setActivityStorageMessage', 'setTraceSurfaceState', 'setTraceModeMessage',
    'setCameraPromptAllowed', 'setSavedAlignment', 'setChildTraceMode', 'setDrawingPreferencesClearInProgress', 'setWorkOperationGeneration',
    'setActivePracticeSession', 'setPreviousWorkProblem',
  ]
  const ref = <T>(current: T) => ({ current })
  return {
    ui,
    bindings: {
      ...Object.fromEntries(setters.map((name) => [name, setter(name)])),
      drawings: shared.drawings, guidedLessons: shared.guidedLessons, familyActivities: shared.familyActivities,
      emptyDrawingPreferences: shared.emptyDrawingPreferences, emptyLearningProgress: shared.emptyLearningProgress,
      normalizeDrawingPreferences: shared.normalizeDrawingPreferences, normalizeLearningProgress: shared.normalizeLearningProgress,
      toggleFavoriteDrawing: shared.toggleFavoriteDrawing, addRecentDrawing: shared.addRecentDrawing,
      drawingPreferencesRef: ref(loaded.preferences ?? shared.emptyDrawingPreferences),
      learningProgressRef: ref(loaded.progress ?? shared.emptyLearningProgress),
      activityInteractionRef: ref(false),
      modeInteractionRef: ref(false), resumeSessionIdRef: ref<string | null>('old-session'), parentSetupSeenRef: ref(true),
      drawingPreferencesClearInProgressRef: ref(false), previousWorkOperationGenerationRef: ref(0), resumePersistenceEnabledRef: ref(true),
      resumeRecoveryRef: ref(false), householdStatusRef: ref({ preferences: 'ready', progress: 'ready' }), galleryRequestRef: ref(0),
      // A module import in App.tsx the clear callbacks use.
      isLibraryReplayRepairError,
      clearLeftoverMessage,
    },
  }
}

/** Functions declared at the top level of mobile/App.tsx, and classes, in one context over `bindings`. */
export function moduleFunctions<Name extends string>(names: readonly Name[], bindings: Record<string, unknown>) {
  const declarations = app.statements.filter((node) => (ts.isFunctionDeclaration(node) && names.includes(node.name?.text as Name)) || ts.isClassDeclaration(node))
  assert.equal(names.filter((name) => declarations.some((node) => (node as ts.ClassDeclaration | ts.FunctionDeclaration).name?.text === name)).length, names.length, names.join(', '))
  const source = declarations.map((node) => node.getText(app)).join('\n')
  const js = ts.transpileModule(`${source}\nconst actions = { ${names.join(', ')} }; actions`, { compilerOptions: { target: ts.ScriptTarget.ES2023 } })
  return runInNewContext(js.outputText, { ...bindings }) as Record<Name, unknown>
}
