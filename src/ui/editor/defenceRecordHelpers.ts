import { type DefenceSpec } from '../../core/v2/defences';
import { type DefenceRecordV1 } from '../../io/scenarioTypes';

export const isLegacyEditorBarrierId = (id: string): boolean =>
  id === 'editor-levees' || id === 'editor-floodwalls';

export function cloneDefenceRecord(d: DefenceRecordV1): DefenceRecordV1 {
  return {
    ...d,
    ...(d.cells ? { cells: d.cells.map(([x, y]) => [x, y] as const) } : {}),
    ...(d.faces ? { faces: d.faces.map((f) => ({ ...f })) } : {}),
    ...(d.weirFaces ? { weirFaces: d.weirFaces.map((f) => ({ ...f })) } : {}),
  };
}

/** Converts a live v2 DefenceSpec into a portable ScenarioFileV1 DefenceRecordV1 (all 5 kinds). */
export function defenceSpecToRecord(spec: DefenceSpec): DefenceRecordV1 {
  switch (spec.kind) {
    case 'floodwall':
    case 'levee':
    case 'mobile_barrier': {
      const deployed = spec.kind === 'mobile_barrier' ? (spec.deployed ?? true) : true;
      return {
        id: spec.id,
        kind: spec.kind,
        faces: spec.faces.map((f) => ({
          axis: f.axis,
          x: f.x,
          y: f.y,
          ...(f.crestM !== undefined ? { crestM: f.crestM } : {}),
        })),
        cells: spec.faces.map((f) => [f.x, f.y] as const),
        ...(spec.heightAboveBedM !== undefined ? { heightAboveBedM: spec.heightAboveBedM } : {}),
        ...(spec.kind === 'mobile_barrier'
          ? { deployed, deploymentCount: spec.deploymentCount ?? (deployed ? 1 : 0) }
          : {}),
        ...(spec.capexOverrideEur !== undefined ? { capexOverrideEur: spec.capexOverrideEur } : {}),
        ...(spec.annualOpexOverrideEur !== undefined ? { annualOpexOverrideEur: spec.annualOpexOverrideEur } : {}),
      };
    }
    case 'retention_basin':
      return {
        id: spec.id,
        kind: 'retention_basin',
        cells: spec.cells.map(([x, y]) => [x, y] as const),
        excavationDepthM: spec.excavationDepthM,
        ...(spec.weirFaces && spec.weirFaces.length > 0
          ? { weirFaces: spec.weirFaces.map((f) => ({ ...f })) }
          : {}),
        ...(spec.capexOverrideEur !== undefined ? { capexOverrideEur: spec.capexOverrideEur } : {}),
        ...(spec.annualOpexOverrideEur !== undefined ? { annualOpexOverrideEur: spec.annualOpexOverrideEur } : {}),
      };
    case 'afforestation':
      return {
        id: spec.id,
        kind: 'afforestation',
        cells: spec.cells.map(([x, y]) => [x, y] as const),
        ...(spec.vegType !== undefined ? { vegType: spec.vegType } : {}),
        ...(spec.vegAgeYears !== undefined ? { vegAgeYears: spec.vegAgeYears } : {}),
        ...(spec.capexOverrideEur !== undefined ? { capexOverrideEur: spec.capexOverrideEur } : {}),
        ...(spec.annualOpexOverrideEur !== undefined ? { annualOpexOverrideEur: spec.annualOpexOverrideEur } : {}),
      };
  }
}
