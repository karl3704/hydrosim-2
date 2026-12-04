import { useEffect, useMemo, useRef, useState } from 'react';
import { type Locale, type Translator } from '../../i18n/i18n';
import { REGIONAL_SOIL_PROFILE_IDS, type RegionalSoilProfileId } from '../../io/openData/regionalSoilProfiles';
import {
  BLANK_CELL_SIZES_M,
  BLANK_LAND_COVERS,
  planBlankMap,
  type BlankCellSizeM,
  type BlankLandCover,
  type BlankMapPlan,
  type BlankMapSpec,
  type BlankTerrainKind,
} from '../../presets/blankScenario';
import { NewMapTerrainCards } from './NewMapTerrainCards';

export interface NewMapDialogProps {
  readonly open: boolean;
  readonly locale: Locale;
  readonly t: Translator;
  /** True when the current map has brush edits that a new map would replace. */
  readonly hasUnsavedEdits: boolean;
  readonly onClose: () => void;
  readonly onCreate: (spec: BlankMapSpec) => void;
}

const DEFAULT_SIDE_M = 1024;
const DEFAULT_CELL_M: BlankCellSizeM = 4;

function safePlan(width: string, length: string, cellSizeM: number): BlankMapPlan | null {
  try { return planBlankMap(Number(width.replace(',', '.')), Number(length.replace(',', '.')), cellSizeM); }
  catch { return null; }
}

function fmt(n: number, locale: Locale): string {
  return n.toLocaleString(locale === 'de' ? 'de-DE' : 'en-US', { maximumFractionDigits: 0 });
}

/** "New map" wizard: size, detail, starting landscape, soil and land cover -> validated blank scenario. */
export function NewMapDialog(props: NewMapDialogProps) {
  const { open, locale, t, hasUnsavedEdits, onClose, onCreate } = props;
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const [name, setName] = useState('');
  const [width, setWidth] = useState(String(DEFAULT_SIDE_M));
  const [length, setLength] = useState(String(DEFAULT_SIDE_M));
  const [cellSizeM, setCellSizeM] = useState<BlankCellSizeM>(DEFAULT_CELL_M);
  const [terrain, setTerrain] = useState<BlankTerrainKind>('tilted');
  const [seed, setSeed] = useState(1);
  const [soil, setSoil] = useState<RegionalSoilProfileId>('alluvialValley');
  const [cover, setCover] = useState<BlankLandCover>('grass');

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      if (typeof dialog.showModal === 'function') dialog.showModal(); else dialog.setAttribute('open', '');
    } else if (!open && dialog.open) dialog.close();
  }, [open]);

  const plan = useMemo(() => safePlan(width, length, cellSizeM), [width, length, cellSizeM]);
  const snapInputs = (): void => { if (plan) { setWidth(String(plan.widthM)); setLength(String(plan.lengthM)); } };

  const handleCreate = (): void => {
    if (!plan) return;
    onCreate({
      name: name.trim() || (locale === 'de' ? 'Meine Karte' : 'My map'),
      widthM: plan.widthM, lengthM: plan.lengthM, cellSizeM, terrain, seed, soil, landCover: cover,
      idSuffix: Date.now().toString(36),
    });
    onClose();
  };

  return (
    <dialog ref={dialogRef} className="hs-opendata-dialog hs-newmap-dialog" aria-labelledby="hs-newmap-title"
      onCancel={(ev) => { ev.preventDefault(); onClose(); }}
      onClick={(ev) => { if (ev.target === dialogRef.current) onClose(); }}>
      <div className="hs-opendata-sheet">
        <header className="hs-opendata-head">
          <div>
            <h2 id="hs-newmap-title" className="hs-opendata-title">{t('panel.newMap.title')}</h2>
            <p className="hs-helper-text">{t('panel.newMap.subtitle')}</p>
          </div>
          <button type="button" className="hs-btn hs-btn-icon hs-btn-ghost" aria-label={t('action.dismiss')} onClick={onClose}>×</button>
        </header>

        {hasUnsavedEdits ? <p className="hs-helper-text hs-newmap-unsaved" role="status">{t('panel.newMap.unsaved')}</p> : null}

        <label className="hs-newmap-field">
          <span className="hs-newmap-label">{t('panel.newMap.nameLabel')}</span>
          <input className="hs-text-input" type="text" maxLength={80} value={name}
            placeholder={locale === 'de' ? 'Meine Karte' : 'My map'} onChange={(e) => setName(e.target.value)} />
        </label>

        <div className="hs-newmap-field">
          <span className="hs-newmap-label">{t('panel.newMap.sizeLabel')}</span>
          <div className="hs-newmap-size">
            <label className="hs-newmap-sub">
              <span>{t('panel.newMap.width')}</span>
              <input className="hs-text-input" inputMode="numeric" value={width} onChange={(e) => setWidth(e.target.value)} onBlur={snapInputs} />
            </label>
            <label className="hs-newmap-sub">
              <span>{t('panel.newMap.length')}</span>
              <input className="hs-text-input" inputMode="numeric" value={length} onChange={(e) => setLength(e.target.value)} onBlur={snapInputs} />
            </label>
            <label className="hs-newmap-sub">
              <span>{t('panel.newMap.cellLabel')}</span>
              <select className="hs-select" value={cellSizeM} onChange={(e) => setCellSizeM(Number(e.target.value) as BlankCellSizeM)}>
                {BLANK_CELL_SIZES_M.map((c) => <option key={c} value={c}>{t(`panel.newMap.cell.${c}`)}</option>)}
              </select>
            </label>
          </div>
          {plan ? (
            <>
              <p className="hs-helper-text">
                {t('panel.newMap.sizeSnapped', { width: fmt(plan.widthM, locale), length: fmt(plan.lengthM, locale), grid: `${plan.nx} × ${plan.ny}` })}
              </p>
              <p className={`hs-helper-text hs-newmap-tier is-${plan.tier}`}>
                {t(`panel.newMap.tier.${plan.tier}`, { mb: fmt(Math.max(1, Math.round(plan.arenaMegabytes)), locale) })}
              </p>
            </>
          ) : null}
        </div>

        <div className="hs-newmap-field">
          <span className="hs-newmap-label">{t('panel.newMap.terrainLabel')}</span>
          <NewMapTerrainCards t={t} value={terrain} seed={seed} onChange={setTerrain} onNextPattern={() => setSeed((s) => s + 1)} />
        </div>

        <div className="hs-newmap-pair">
          <label className="hs-newmap-field">
            <span className="hs-newmap-label">{t('panel.newMap.soilLabel')}</span>
            <select className="hs-select" value={soil} onChange={(e) => setSoil(e.target.value as RegionalSoilProfileId)}>
              {REGIONAL_SOIL_PROFILE_IDS.map((id) => <option key={id} value={id}>{t(`panel.openData.soilRegion.${id}`)}</option>)}
            </select>
          </label>
          <label className="hs-newmap-field">
            <span className="hs-newmap-label">{t('panel.newMap.coverLabel')}</span>
            <select className="hs-select" value={cover} onChange={(e) => setCover(e.target.value as BlankLandCover)}>
              {BLANK_LAND_COVERS.map((c) => <option key={c} value={c}>{t(`veg.${c}`)}</option>)}
            </select>
          </label>
        </div>

        <p className="hs-helper-text">{t('panel.newMap.note')}</p>

        <footer className="hs-opendata-foot">
          <button type="button" className="hs-btn" onClick={onClose}>{t('panel.newMap.cancel')}</button>
          <button type="button" className="hs-btn hs-btn-primary" disabled={!plan} onClick={handleCreate}>{t('panel.newMap.create')}</button>
        </footer>
      </div>
    </dialog>
  );
}
