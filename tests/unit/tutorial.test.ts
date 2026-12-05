import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { VEG_TYPES } from '../../src/core/state/vegetationSpecs';
import { de } from '../../src/i18n/de';
import { deTutorial } from '../../src/i18n/deTutorial';
import { en } from '../../src/i18n/en';
import { enTutorial } from '../../src/i18n/enTutorial';
import { isTranslationKey } from '../../src/i18n/i18n';
import { SceneManager } from '../../src/renderer/sceneManager';
import { SimController } from '../../src/ui/simController';
import { computeTutorialCardPosition } from '../../src/ui/tutorial/tutorialLayout';
import {
  TUTORIAL_STORAGE_KEY,
  advanceTutorialStep,
  applyTutorialEvent,
  createDefaultTutorialState,
  exitTutorialModule,
  getActiveTutorialStep,
  loadTutorialState,
  matchesAdvanceRule,
  resetTutorialState,
  saveTutorialState,
  startTutorialModule,
  type TutorialStorageLike,
} from '../../src/ui/tutorial/tutorialState';
import {
  TUTORIAL_MODULES,
  TUTORIAL_STEPS,
  getNextOpenTutorialModule,
  getNextTutorialModule,
  getStepsForModule,
} from '../../src/ui/tutorial/tutorialSteps';
import {
  TUTORIAL_ANCHOR_IDS,
  TUTORIAL_ANCHOR_LOCATIONS,
  type TutorialEvent,
  type TutorialEventType,
} from '../../src/ui/tutorial/tutorialTypes';
import { type WorkerCommand, type WorkerEvent } from '../../src/worker/protocol';
import { SimWorkerClient, type WorkerPortLike } from '../../src/worker/workerClient';
import { SimWorkerRuntime } from '../../src/worker/workerRuntime';

function collectTsxFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectTsxFiles(full, out);
    else if (entry.isFile() && entry.name.endsWith('.tsx')) out.push(full);
  }
  return out;
}

function extractDeclaredAnchorsFromUiSource(): Set<string> {
  const uiDir = path.resolve(process.cwd(), 'src/ui');
  const files = collectTsxFiles(uiDir);
  const found = new Set<string>();
  const directAttrRe = /(?:data-tutorial-id|tutorialId)=["']([a-z0-9-]+)["']/g;
  const exprAttrRe = /data-tutorial-id=\{([^}]+)\}/g;
  const quotedIdRe = /['"]([a-z0-9-]+)['"]/g;

  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    let m: RegExpExecArray | null;
    while ((m = directAttrRe.exec(src)) !== null) {
      found.add(m[1]!);
    }
    while ((m = exprAttrRe.exec(src)) !== null) {
      const expr = m[1]!;
      let q: RegExpExecArray | null;
      while ((q = quotedIdRe.exec(expr)) !== null) {
        if ((TUTORIAL_ANCHOR_IDS as readonly string[]).includes(q[1]!)) {
          found.add(q[1]!);
        }
      }
    }
  }
  return found;
}

function createInProcessWorkerPair(): { client: SimWorkerClient; runtime: SimWorkerRuntime } {
  const listeners = new Set<(ev: MessageEvent<WorkerEvent>) => void>();
  const runtime = new SimWorkerRuntime({
    postEvent: (event, transfer) => {
      const delivered = structuredClone(event, { transfer });
      const msgEv = { data: delivered } as MessageEvent<WorkerEvent>;
      for (const listener of listeners) listener(msgEv);
    },
  });
  const port: WorkerPortLike = {
    postMessage: (command: WorkerCommand, transfer?: Transferable[]) => {
      const xfer = transfer ?? [];
      const delivered = xfer.length > 0 ? structuredClone(command, { transfer: xfer }) : structuredClone(command);
      runtime.handleCommand(delivered);
    },
    addEventListener: (_type, listener) => listeners.add(listener),
    removeEventListener: (_type, listener) => listeners.delete(listener),
    terminate: () => runtime.dispose(),
  };
  return { client: new SimWorkerClient(port), runtime };
}

function createMemoryStorage(): TutorialStorageLike & { readonly store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => { store.set(key, value); },
    removeItem: (key) => { store.delete(key); },
  };
}

function countSentences(text: string): number {
  const parts = text
    .trim()
    .split(/[.!?]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return parts.length;
}

describe('Modular Interactive Tutorial — Anchors, i18n, Events & Persistence', () => {
  it('declares every tutorial step anchor in src/ui components and matches prerequisite tabs/disclosures', () => {
    const declared = extractDeclaredAnchorsFromUiSource();
    for (const anchorId of TUTORIAL_ANCHOR_IDS) {
      expect(declared.has(anchorId), `Missing data-tutorial-id="${anchorId}" in src/ui/**/*.tsx`).toBe(true);
    }

    const seenIds = new Set<string>();
    for (const step of TUTORIAL_STEPS) {
      expect(seenIds.has(step.id), `Duplicate step id ${step.id}`).toBe(false);
      seenIds.add(step.id);
      expect(declared.has(step.anchor), `Step ${step.id} references missing anchor ${step.anchor}`).toBe(true);

      const loc = TUTORIAL_ANCHOR_LOCATIONS[step.anchor];
      if (loc.region === 'sidebar') {
        expect(step.prerequisite?.openSidebar, `Step ${step.id} must open sidebar for ${step.anchor}`).toBe(true);
      }
      if (loc.requiredTab) {
        expect(step.prerequisite?.tab, `Step ${step.id} must activate tab ${loc.requiredTab}`).toBe(loc.requiredTab);
      }
      if (loc.requiresRoiDetails) {
        expect(step.prerequisite?.openRoiDetails, `Step ${step.id} must open ROI details for ${step.anchor}`).toBe(true);
      }
      if (loc.requiresLanduseTool) {
        expect(step.prerequisite?.editorTool, `Step ${step.id} must select paint_landuse for ${step.anchor}`).toBe('paint_landuse');
      }
    }

    expect(TUTORIAL_MODULES).toHaveLength(6);
    expect(getStepsForModule('basics')).toHaveLength(7);
    expect(getStepsForModule('landscape')).toHaveLength(5);
    expect(getStepsForModule('defences')).toHaveLength(10);
    expect(getStepsForModule('snow')).toHaveLength(5);
    expect(getNextTutorialModule('basics')?.id).toBe('landscape');
    expect(getStepsForModule('ownmap')).toHaveLength(8);
    expect(getNextTutorialModule('snow')?.id).toBe('ownmap');
    expect(getNextTutorialModule('ownmap')?.id).toBe('catchment');
    expect(getStepsForModule('catchment')).toHaveLength(8);
    expect(getNextTutorialModule('catchment')).toBeNull();
    // The completion card suggests the next unfinished module and only says "all done" when true.
    expect(getNextOpenTutorialModule('ownmap', ['ownmap'])?.id).toBe('catchment');
    expect(getNextOpenTutorialModule('catchment', ['ownmap', 'catchment'])?.id).toBe('basics');
    expect(getNextOpenTutorialModule('basics', ['basics', 'landscape'])?.id).toBe('defences');
    expect(getNextOpenTutorialModule('snow', ['basics', 'landscape', 'defences', 'snow'])?.id).toBe('ownmap');
    expect(getNextOpenTutorialModule('ownmap', TUTORIAL_MODULES.map((m) => m.id))).toBeNull();
  });

  it('has strict EN/DE key parity and concise <= 2 sentence step copy across all 6 modules', () => {
    const enKeys = Object.keys(enTutorial).sort();
    const deKeys = Object.keys(deTutorial).sort();
    expect(deKeys).toEqual(enKeys);

    for (const mod of TUTORIAL_MODULES) {
      expect(isTranslationKey(mod.titleKey)).toBe(true);
      expect(isTranslationKey(mod.subtitleKey)).toBe(true);
      expect(isTranslationKey(mod.durationKey)).toBe(true);
    }

    for (const step of TUTORIAL_STEPS) {
      expect(isTranslationKey(step.textKey), `Missing key ${step.textKey}`).toBe(true);
      const enText = en[step.textKey];
      const deText = de[step.textKey];
      expect(countSentences(enText), `EN step ${step.id} exceeds 2 sentences: "${enText}"`).toBeLessThanOrEqual(2);
      expect(countSentences(deText), `DE step ${step.id} exceeds 2 sentences: "${deText}"`).toBeLessThanOrEqual(2);
    }
  });

  it('emits every required advanceOn event from a real SimController + WorkerRuntime', () => {
    const { client } = createInProcessWorkerPair();
    const sceneManager = new SceneManager({ initialQuality: 'pi5', autoStartLoop: false });
    const controller = new SimController({ workerClient: client, renderer: sceneManager, initialQuality: 'pi5' });

    const observed: TutorialEvent[] = [];
    const observedTypes = new Set<TutorialEventType>();
    const unsubscribe = controller.subscribeTutorialEvents((ev) => {
      observed.push(ev);
      observedTypes.add(ev.type);
    });

    // 1. Load Valley, camera move, play, step, reset
    controller.loadPreset('pi5-valley-256', { nx: 32, ny: 32, dx: 4 });
    controller.notifyCameraMoved();
    controller.setRunning(true);
    controller.stepOnce(2.0);
    controller.resetScenario();

    // 2. Sidebar tab, editor tool, landuse forest & urban brush
    controller.notifySidebarTab('editor');
    controller.setEditorTool('paint_landuse');
    controller.applyBrushCommand({
      kind: 'paint_landuse', centerX: 12, centerY: 12, radiusCells: 2,
      landuseId: VEG_TYPES.DECIDUOUS_FOREST, vegType: VEG_TYPES.DECIDUOUS_FOREST, vegAgeYears: 20,
    });
    controller.applyBrushCommand({
      kind: 'paint_landuse', centerX: 14, centerY: 12, radiusCells: 2,
      landuseId: VEG_TYPES.URBAN, vegType: VEG_TYPES.URBAN, vegAgeYears: 0,
    });
    expect(observed.some((e) => matchesAdvanceRule({ type: 'brush_applied', kind: 'landuse' }, e))).toBe(true);
    expect(observed.some((e) => matchesAdvanceRule({ type: 'brush_applied', kind: 'urban' }, e))).toBe(true);

    // 3. Floodplain Town: retract mobile barrier, step, save baseline, deploy, reset, reach ROI ready
    controller.loadPreset('floodplain-town', { nx: 32, ny: 32, dx: 4 });
    const mobile = controller.getState().v2?.defences.find((d) => d.kind === 'mobile_barrier');
    expect(mobile).toBeDefined();
    controller.toggleMobileBarrier(mobile!.id, false);
    for (let i = 0; i < 4; i++) controller.stepOnce(2.0);
    controller.captureDamageBaseline();
    controller.toggleMobileBarrier(mobile!.id, true);
    controller.resetScenario();
    for (let i = 0; i < 10; i++) controller.stepOnce(2.0);

    // 4. Add a new defence to verify defence_added event too
    controller.applyBrushCommand({
      kind: 'apply_defence',
      defence: {
        id: 'tutorial-test-afforest',
        kind: 'afforestation',
        cells: [[5, 5]],
        vegType: VEG_TYPES.DECIDUOUS_FOREST,
        vegAgeYears: 20,
      },
    });

    // 5. Alpine Rain-on-Snow: load preset & clear snow
    controller.loadPreset('alpine-rain-on-snow', { nx: 32, ny: 32, dx: 4 });
    controller.setSnowInitMm(0);

    // Verify every rule type used in TUTORIAL_STEPS was emitted by SimController
    const requiredRuleEvents: readonly TutorialEventType[] = [
      'camera_moved',
      'run_state',
      'sim_time',
      'phase',
      'reset',
      'tab',
      'preset_loaded',
      'tool_selected',
      'brush_applied',
      'defence_added',
      'defence_retracted',
      'defence_deployed',
      'baseline_saved',
      'roi_ready',
      'snow_cleared',
    ];
    for (const evType of requiredRuleEvents) {
      expect(observedTypes.has(evType), `SimController did not emit TutorialEvent "${evType}"`).toBe(true);
    }

    // Verify Module 1 state machine completes cleanly via events + manual Next
    let tState = startTutorialModule(createDefaultTutorialState(), 'basics');
    expect(getActiveTutorialStep(tState)?.id).toBe('basics.1');
    tState = advanceTutorialStep(tState); // 1.1 Next -> 1.2 camera
    tState = applyTutorialEvent(tState, { type: 'camera_moved' }); // -> 1.3 play
    tState = applyTutorialEvent(tState, { type: 'run_state', running: true }); // -> 1.4 hud-rain
    tState = applyTutorialEvent(tState, { type: 'sim_time', simTimeSec: 60 }); // stays 1.4
    expect(getActiveTutorialStep(tState)?.id).toBe('basics.4');
    tState = applyTutorialEvent(tState, { type: 'sim_time', simTimeSec: 120 }); // -> 1.5 hydrograph
    tState = applyTutorialEvent(tState, { type: 'phase', phase: 'rising' }); // -> 1.6 speed
    tState = advanceTutorialStep(tState); // 1.6 Next -> 1.7 reset
    tState = applyTutorialEvent(tState, { type: 'reset' }); // completes basics!
    expect(tState.activeModule).toBeNull();
    expect(tState.completedModules).toEqual(['basics']);
    expect(tState.lastCompletedModule).toBe('basics');

    unsubscribe();
    controller.dispose();
  });

  it('persists state under hydrosim.tutorial.v1, handles corrupt/blocked storage, resets cleanly, and clamps card positions', () => {
    const storage = createMemoryStorage();
    let st = createDefaultTutorialState();
    st = startTutorialModule(st, 'defences');
    st = advanceTutorialStep(st);
    saveTutorialState(st, storage);

    expect(storage.store.has(TUTORIAL_STORAGE_KEY)).toBe(true);
    const loaded = loadTutorialState(storage);
    expect(loaded.activeModule).toBe('defences');
    expect(loaded.stepIndex).toBe(1);

    // Exiting and restarting resets cleanly
    const exited = exitTutorialModule(loaded);
    expect(exited.activeModule).toBeNull();
    const reset = resetTutorialState(storage);
    expect(reset.completedModules).toEqual([]);
    expect(loadTutorialState(storage).activeModule).toBeNull();

    // Corrupt JSON and throwing storage never throw
    storage.setItem(TUTORIAL_STORAGE_KEY, '{broken json');
    expect(loadTutorialState(storage)).toEqual(createDefaultTutorialState());
    storage.setItem(TUTORIAL_STORAGE_KEY, JSON.stringify({ version: 1, completedModules: ['snow', 'invalid'], activeModule: 'snow', stepIndex: 999 }));
    const clamped = loadTutorialState(storage);
    expect(clamped.completedModules).toEqual(['snow']);
    expect(clamped.stepIndex).toBe(4);

    const throwingStorage: TutorialStorageLike = {
      getItem: () => { throw new Error('SecurityError'); },
      setItem: () => { throw new Error('QuotaExceededError'); },
    };
    expect(() => saveTutorialState(clamped, throwingStorage)).not.toThrow();
    expect(loadTutorialState(throwingStorage)).toEqual(createDefaultTutorialState());

    // Card positioning stays inside all audited viewports (1585x952, 1366x768, 1024x700, 768x1000)
    for (const [vw, vh] of [[1585, 952], [1366, 768], [1024, 700], [768, 1000]] as const) {
      const posSidebar = computeTutorialCardPosition('tool-landuse', { left: 14, top: 220, width: 120, height: 34 }, vw, vh);
      const posTop = computeTutorialCardPosition('play', { left: vw * 0.45, top: 8, width: 80, height: 31 }, vw, vh);
      const posScene = computeTutorialCardPosition('scene', { left: 0, top: 50, width: vw, height: vh - 50 }, vw, vh);
      for (const pos of [posSidebar, posTop, posScene]) {
        expect(pos.left).toBeGreaterThanOrEqual(14);
        expect(pos.top).toBeGreaterThanOrEqual(60);
        expect(pos.left).toBeLessThan(vw);
        expect(pos.top).toBeLessThan(vh);
      }
    }
  });
});
