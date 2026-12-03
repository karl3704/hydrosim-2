import { type TranslationKey } from '../../i18n/en';
import { SUPPORTED_LOCALES, type Locale, type Translator } from '../../i18n/i18n';
import { type PresetId, type PresetMeta } from '../../presets/presetRegistry';
import { SPEED_PRESETS } from '../formatters';
import {
  BrandWaveIcon,
  CenterViewIcon,
  PauseIcon,
  PlayIcon,
  ResetIcon,
  SidebarIcon,
  StepIcon,
  TutorialIcon,
} from '../icons';

export interface TopBarProps {
  readonly locale: Locale;
  readonly t: Translator;
  readonly presets: readonly PresetMeta[];
  readonly activePresetId: PresetId | null;
  readonly scenarioTitle: string | null;
  readonly running: boolean;
  readonly loading: boolean;
  readonly speedMultiplier: number;
  readonly achievedSpeedMultiplier: number | null;
  readonly sidebarOpen: boolean;
  readonly hasScenario: boolean;
  readonly tutorialActive?: boolean;
  readonly onToggleSidebar: () => void;
  readonly onSelectPreset: (id: PresetId) => void;
  readonly onTogglePlayPause: () => void;
  readonly onStepOnce: () => void;
  readonly onReset: () => void;
  readonly onChangeSpeed: (speed: number) => void;
  readonly onResetCamera: () => void;
  readonly onOpenTutorial?: () => void;
  readonly onChangeLocale: (locale: Locale) => void;
}

function getSpeedLabel(t: Translator, speed: number): string {
  const key = `sim.speed.${speed}` as TranslationKey;
  return t(key);
}

export function TopBar(props: TopBarProps) {
  const {
    locale,
    t,
    presets,
    activePresetId,
    scenarioTitle,
    running,
    loading,
    speedMultiplier,
    achievedSpeedMultiplier,
    sidebarOpen,
    hasScenario,
    tutorialActive = false,
    onToggleSidebar,
    onSelectPreset,
    onTogglePlayPause,
    onStepOnce,
    onReset,
    onChangeSpeed,
    onResetCamera,
    onOpenTutorial,
    onChangeLocale,
  } = props;

  const controlsDisabled = !hasScenario || loading;
  const selectValue = activePresetId ?? '__custom__';
  const showActualSpeed =
    running &&
    achievedSpeedMultiplier !== null &&
    speedMultiplier > 1 &&
    achievedSpeedMultiplier < speedMultiplier * 0.85;
  const actualSpeedLabel = achievedSpeedMultiplier !== null
    ? (achievedSpeedMultiplier >= 10 ? Math.round(achievedSpeedMultiplier).toString() : achievedSpeedMultiplier.toFixed(1))
    : '';

  return (
    <header className="hs-topbar">
      <div className="hs-topbar-left">
        <button
          type="button"
          className={`hs-btn ${sidebarOpen ? 'hs-btn-active' : ''}`}
          aria-expanded={sidebarOpen}
          aria-controls="hs-control-sidebar"
          onClick={onToggleSidebar}
          title={sidebarOpen ? t('panel.toggleClose') : t('panel.toggleOpen')}
        >
          <SidebarIcon />
          <span className="hs-topbar-label">{sidebarOpen ? t('panel.toggleClose') : t('panel.toggleOpen')}</span>
        </button>

        <span className="hs-brand">
          <span className="hs-brand-icon">
            <BrandWaveIcon />
          </span>
          <span className="hs-brand-text">{t('app.title')}</span>
        </span>

        <span className="hs-divider-v" aria-hidden="true" />

        <select
          className="hs-select hs-scenario-select"
          aria-label={t('panel.scenarioSelectAria')}
          value={selectValue}
          disabled={loading}
          onChange={(ev) => {
            const val = ev.target.value;
            if (val !== '__custom__') onSelectPreset(val as PresetId);
          }}
        >
          {activePresetId === null && scenarioTitle ? (
            <option value="__custom__">
              {t('panel.customScenarioOption', { name: scenarioTitle })}
            </option>
          ) : null}
          {presets.map((preset) => (
            <option key={preset.id} value={preset.id}>
              {preset.name[locale]}
            </option>
          ))}
        </select>
      </div>

      <div className="hs-topbar-center" role="group" aria-label={t('sim.speed')}>
        <button
          type="button"
          data-tutorial-id="play"
          className={`hs-btn ${running ? 'hs-btn-active' : 'hs-btn-primary'}`}
          disabled={controlsDisabled}
          onClick={onTogglePlayPause}
          aria-label={running ? t('sim.pause') : t('sim.play')}
          title={running ? t('sim.pause') : t('sim.play')}
        >
          {running ? <PauseIcon /> : <PlayIcon />}
          <span className="hs-topbar-play-label">{running ? t('sim.pause') : t('sim.play')}</span>
        </button>

        <button
          type="button"
          className="hs-btn"
          disabled={controlsDisabled}
          onClick={onStepOnce}
          aria-label={t('sim.step')}
          title={t('sim.step')}
        >
          <StepIcon />
          <span className="hs-topbar-label">{t('sim.step')}</span>
        </button>

        <button
          type="button"
          data-tutorial-id="reset"
          className="hs-btn"
          disabled={controlsDisabled}
          onClick={onReset}
          aria-label={t('sim.reset')}
          title={t('sim.reset')}
        >
          <ResetIcon />
          <span className="hs-topbar-label">{t('sim.reset')}</span>
        </button>

        <select
          data-tutorial-id="speed"
          className="hs-select hs-speed-select"
          aria-label={t('sim.speed')}
          title={t('sim.speed')}
          value={String(speedMultiplier)}
          disabled={controlsDisabled}
          onChange={(ev) => onChangeSpeed(Number(ev.target.value))}
        >
          {SPEED_PRESETS.map((speed) => (
            <option key={speed} value={String(speed)}>
              {getSpeedLabel(t, speed)}
            </option>
          ))}
        </select>

        <span className="hs-speed-actual-slot">
          <span
            className={`hs-tag hs-tag-warn hs-speed-actual${showActualSpeed ? '' : ' is-hidden'}`}
            aria-hidden={!showActualSpeed}
            title={showActualSpeed ? t('sim.speedActualTitle', { value: actualSpeedLabel, target: speedMultiplier }) : undefined}
          >
            {showActualSpeed ? t('sim.speedActual', { value: actualSpeedLabel }) : '~99×'}
          </span>
        </span>
      </div>

      <div className="hs-topbar-right">
        {onOpenTutorial ? (
          <button
            type="button"
            className={`hs-btn ${tutorialActive ? 'hs-btn-active' : 'hs-btn-ghost'}`}
            onClick={onOpenTutorial}
            aria-label={t('tutorial.topbar.aria')}
            title={t('tutorial.topbar.aria')}
          >
            <TutorialIcon />
            <span className="hs-topbar-label">{t('tutorial.topbar.button')}</span>
          </button>
        ) : null}

        <button
          type="button"
          className="hs-btn hs-btn-ghost"
          disabled={!hasScenario}
          onClick={onResetCamera}
          aria-label={t('sim.cameraReset')}
          title={t('sim.cameraReset')}
        >
          <CenterViewIcon />
          <span className="hs-topbar-label">{t('sim.cameraReset')}</span>
        </button>

        <div className="hs-segmented" role="group" aria-label={t('lang.label')}>
          {SUPPORTED_LOCALES.map((code) => (
            <button
              key={code}
              type="button"
              className={`hs-btn ${locale === code ? 'hs-btn-active' : ''}`}
              aria-pressed={locale === code}
              onClick={() => onChangeLocale(code)}
              title={t(`lang.${code}`)}
            >
              {code.toUpperCase()}
            </button>
          ))}
        </div>
      </div>
    </header>
  );
}
