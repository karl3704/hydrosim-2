import { memo, type ReactNode } from 'react';
import { materialHexString, shadeHex, soilPatternId, soilPatternKind, type SoilPatternKind } from './soilColors';

/**
 * Procedural, asset-free SVG textures that make every soil material recognisable at a glance:
 * round pebbles (gravel), fine grains (sand), crumbs (loam), smooth laminae (clay), fine speckle
 * (silt), dark fibres (peat), cracks (fractured rock), blocks (bedrock) and aggregate (asphalt).
 * All tones derive from the material's single `SOIL_MATERIALS.colorHex`.
 */

interface Tones {
  readonly base: string;
  readonly light: string;
  readonly lighter: string;
  readonly dark: string;
  readonly darker: string;
}

function tonesFor(base: string): Tones {
  return {
    base,
    light: shadeHex(base, 0.16),
    lighter: shadeHex(base, 0.34),
    dark: shadeHex(base, -0.22),
    darker: shadeHex(base, -0.42),
  };
}

interface PatternSpec {
  readonly w: number;
  readonly h: number;
  readonly bg: string;
  readonly art: ReactNode;
}

function dots(points: ReadonlyArray<readonly [number, number]>, r: number, fill: string, opacity = 1): ReactNode {
  return points.map(([x, y]) => <circle key={`${x}-${y}-${fill}`} cx={x} cy={y} r={r} fill={fill} fillOpacity={opacity} />);
}

function pebble(cx: number, cy: number, rx: number, ry: number, fill: string, t: Tones): ReactNode {
  return (
    <g key={`p${cx}-${cy}`}>
      <ellipse cx={cx} cy={cy} rx={rx} ry={ry} fill={fill} stroke={t.darker} strokeWidth={0.55} />
      <ellipse cx={cx - rx * 0.3} cy={cy - ry * 0.35} rx={rx * 0.38} ry={ry * 0.28} fill="#ffffff" fillOpacity={0.3} />
    </g>
  );
}

const CRUMB_D = [
  'M1.2 2.4 l1.6 -1.1 l1.4 0.6 l0.2 1.5 l-1.5 0.9 l-1.4 -0.5 Z',
  'M6.4 5.9 l1.3 -0.9 l1.5 0.5 l-0.1 1.4 l-1.6 0.6 Z',
  'M2.6 7.4 l1.1 -0.6 l1.0 0.7 l-0.6 1.0 l-1.2 -0.1 Z',
  'M7.8 1.2 l1.2 0.1 l0.5 1.1 l-1.0 0.7 l-0.9 -0.6 Z',
];

function crumbs(t: Tones, offset = 0): ReactNode[] {
  return CRUMB_D.map((d, i) => (
    <path
      key={`c${i}`}
      d={d}
      transform={offset ? `translate(${offset} 0)` : undefined}
      fill={i % 2 === 0 ? t.light : t.dark}
      stroke={t.darker}
      strokeWidth={0.35}
      strokeOpacity={0.6}
    />
  ));
}

/** Offset masonry rows of solid rock blocks: [x, y, width]. */
const BEDROCK_BLOCKS: ReadonlyArray<readonly [number, number, number]> = [
  [0.6, 0.6, 10.2], [11.4, 0.6, 10], [-5, 6.6, 10.2], [5.8, 6.6, 10.4], [16.8, 6.6, 10.4],
];

const SAND_DARK: ReadonlyArray<readonly [number, number]> = [[1, 1.5], [4.5, 3], [2.4, 5.6], [6.1, 6.2]];
const SAND_LIGHT: ReadonlyArray<readonly [number, number]> = [[3.1, 0.8], [5.8, 1.6], [0.8, 4.1], [4.3, 5.7]];

function patternSpec(kind: SoilPatternKind, t: Tones): PatternSpec {
  switch (kind) {
    case 'gravel':
      return {
        w: 16, h: 13, bg: t.dark,
        art: [
          pebble(4, 3.4, 3.2, 2.3, t.light, t), pebble(11.6, 3.8, 2.6, 2.0, t.base, t),
          pebble(7.6, 9.6, 3.4, 2.4, t.lighter, t), pebble(14.6, 10.6, 2.0, 1.6, t.light, t),
          pebble(1.4, 10.2, 1.5, 1.3, t.base, t),
        ],
      };
    case 'sand':
      return { w: 7, h: 7, bg: t.base, art: [dots(SAND_DARK, 0.5, t.darker, 0.75), dots(SAND_LIGHT, 0.5, t.lighter)] };
    case 'loamySand':
      return {
        w: 10, h: 9, bg: t.base,
        art: [dots([[1, 1], [4.5, 2.8], [8.5, 4.5], [2.2, 6.6], [6.4, 8.1]], 0.48, t.darker, 0.7),
          dots([[3, 0.6], [7.4, 2], [0.8, 4.4], [5, 6.4], [9, 7.6]], 0.48, t.lighter),
          <path key="c" d={CRUMB_D[1]} fill={t.dark} fillOpacity={0.8} />],
      };
    case 'sandyLoam':
      return {
        w: 11, h: 10, bg: t.base,
        art: [crumbs(t).slice(0, 2), dots([[9.5, 1.2], [4.6, 3.6], [1.2, 9], [9.8, 8.6], [6, 9.2]], 0.45, t.lighter),
          dots([[3.6, 9.4], [10.2, 4.6], [5.4, 0.6]], 0.45, t.darker, 0.7)],
      };
    case 'loam':
      return { w: 11, h: 10, bg: t.base, art: crumbs(t) };
    case 'silt':
      return {
        w: 5, h: 5, bg: t.base,
        art: [dots([[0.8, 0.9], [3.2, 2.1], [1.7, 3.9], [4.4, 4.4]], 0.36, t.darker, 0.55),
          dots([[2.4, 0.5], [4.4, 1.2], [0.6, 2.8], [3.1, 3.7]], 0.36, t.lighter, 0.75)],
      };
    case 'clayLoam':
      return {
        w: 14, h: 8, bg: t.base,
        art: [<path key="l1" d="M0 2 Q3.5 1.4 7 2 T14 2" fill="none" stroke={t.light} strokeWidth={0.7} strokeOpacity={0.7} />,
          <path key="l2" d="M0 6.2 Q3.5 6.8 7 6.2 T14 6.2" fill="none" stroke={t.dark} strokeWidth={0.6} strokeOpacity={0.7} />,
          <path key="c" d="M9.6 3.4 l1.2 -0.5 l1 0.6 l-0.5 0.9 l-1.2 0 Z" fill={t.dark} />],
      };
    case 'clay':
      return {
        w: 18, h: 5, bg: t.base,
        art: [<path key="l1" d="M0 1.5 Q4.5 0.9 9 1.5 T18 1.5" fill="none" stroke={t.lighter} strokeWidth={0.65} strokeOpacity={0.55} />,
          <path key="l2" d="M0 3.8 Q4.5 4.4 9 3.8 T18 3.8" fill="none" stroke={t.darker} strokeWidth={0.55} strokeOpacity={0.45} />],
      };
    case 'peat':
      return {
        w: 14, h: 9, bg: t.base,
        art: ['M0.5 2 q3 -1.6 6 0.2', 'M7 5.4 q2.6 -1.8 6.4 -0.6', 'M2 7.6 q2.2 -1.2 4.6 0.4', 'M9 1.4 q1.8 0.8 4 0.2', 'M4.4 4.4 l2.6 1.4']
          .map((d, i) => (
            <path key={d} d={d} fill="none" stroke={i % 2 === 0 ? t.lighter : '#8a6a3c'} strokeWidth={0.7} strokeLinecap="round" strokeOpacity={0.85} />
          )),
      };
    case 'fracturedRock':
      return {
        w: 24, h: 18, bg: t.base,
        art: [<path key="h" d="M2.6 0 L5.6 6 L3.6 11 L7.6 18 M14.6 0 L12.6 5 L17.6 9 L15.6 14 L16.6 18 M5.6 6 L11 8 M17.6 9 L24 8" fill="none" stroke={t.lighter} strokeWidth={0.6} strokeOpacity={0.5} />,
          <path key="d" d="M2 0 L5 6 L3 11 L7 18 M14 0 L12 5 L17 9 L15 14 L16 18 M5 6 L10.4 8 M17 9 L24 7.6" fill="none" stroke={t.darker} strokeWidth={0.95} strokeLinejoin="round" />],
      };
    case 'bedrock':
      return {
        w: 22, h: 12, bg: t.darker,
        art: BEDROCK_BLOCKS.map(([x, y, w]) => (
          <g key={`${x}-${y}`}>
            <rect x={x} y={y} width={w} height={4.8} fill={t.base} />
            <line x1={x} y1={y + 0.4} x2={x + w} y2={y + 0.4} stroke={t.lighter} strokeWidth={0.7} strokeOpacity={0.6} />
          </g>
        )),
      };
    case 'asphalt':
      return {
        w: 6, h: 6, bg: t.dark,
        art: [dots([[1, 1.2], [4.2, 2.4], [2.4, 4.8], [5.4, 5.2]], 0.45, t.lighter, 0.8), dots([[3, 0.6], [0.8, 3.6], [5.2, 0.4]], 0.4, t.darker)],
      };
  }
}

/** Grass-sward and cropland top textures (vegetation, not soil — fixed natural greens). */
function TopSurfacePatterns() {
  return (
    <>
      <pattern id="hs-top-grass" width={6} height={4} patternUnits="userSpaceOnUse">
        <rect width={6} height={4} fill="#6f8f4a" />
        <path d="M0.6 3.6 l0.5 -2.2 M2.4 3.8 l-0.3 -2.4 M4.3 3.4 l0.6 -2.0" stroke="#55732f" strokeWidth={0.6} />
        <path d="M1.6 2.8 l0.3 -1.6 M3.4 2.2 l0.4 -1.6 M5.4 3.2 l-0.2 -1.8" stroke="#93b067" strokeWidth={0.5} />
      </pattern>
      <pattern id="hs-top-crop" width={8} height={4} patternUnits="userSpaceOnUse">
        <rect width={8} height={4} fill="#8a8a4e" />
        <rect y={0.6} width={8} height={1.4} fill="#6e8a3e" />
      </pattern>
    </>
  );
}

export interface SoilPatternDefsProps {
  /** Comma-joined unique material ids present in the column (stable memo key). */
  readonly materialKey: string;
}

/** `<defs>` content with one pattern per material present; memoised so 4 Hz updates skip it. */
export const SoilPatternDefs = memo(function SoilPatternDefs({ materialKey }: SoilPatternDefsProps) {
  const ids = materialKey === '' ? [] : materialKey.split(',').map(Number);
  return (
    <>
      {ids.map((id) => {
        const spec = patternSpec(soilPatternKind(id), tonesFor(materialHexString(id)));
        return (
          <pattern key={id} id={soilPatternId(id)} width={spec.w} height={spec.h} patternUnits="userSpaceOnUse">
            <rect width={spec.w} height={spec.h} fill={spec.bg} />
            {spec.art}
          </pattern>
        );
      })}
      <TopSurfacePatterns />
    </>
  );
});
