import { SUPPORTED_LOCALES, type Locale, type Translator } from '../../i18n/i18n';
import { SPEED_PRESETS } from '../formatters';

export interface TopBarProps {
  readonly locale: Locale;
  readonly t: Translator;
  readonly scenarioTitle: string | null;
  readonly running: boolean;
  readonly loading: boolean;
  readonly speedMultiplier: number;
  readonly sidebarOpen: boolean;
  readonly hasScenario: boolean;
  readonly onToggleSidebar: () => void;
  readonly onTogglePlayPause: () => void;
  readonly onStepOnce: () => void;
  readonly onReset: () => void;
  readonly onChangeSpeed: (speed: number) => void;
  readonly onResetCamera: () => void;
  readonly onChangeLocale: (locale: Locale) => void;
}

export function TopBar(props: TopBarProps) {
  const {
    locale,
    t,
    scenarioTitle,
    running,
    loading,
    speedMultiplier,
    sidebarOpen,
    hasScenario,
    onToggleSidebar,
    onTogglePlayPause,
    onStepOnce,
    onReset,
    onChangeSpeed,
    onResetCamera,
    onChangeLocale,
  } = props;

  const controlsDisabled = !hasScenario || loading;

  return (
    <header className="hs-topbar">
      <div className="hs-brand-group">
        <button
          type="button"
          className="hs-btn"
          aria-expanded={sidebarOpen}
          aria-controls="hs-control-sidebar"
          onClick={onToggleSidebar}
        >
          {sidebarOpen ? t('panel.toggleClose') : t('panel.toggleOpen')}
        </button>
        <span className="hs-brand">{t('app.title')}</span>
        {scenarioTitle ? <span className="hs-scenario-pill" title={scenarioTitle}>{scenarioTitle}</span> : null}
      </div>

      <div className="hs-transport-group" role="group" aria-label={t('sim.speed')}>
        <button
          type="button"
          className={`hs-btn ${running ? 'hs-btn-active' : 'hs-btn-primary'}`}
          disabled={controlsDisabled}
          onClick={onTogglePlayPause}
        >
          {running ? t('sim.pause') : t('sim.play')}
        </button>
        <button
          type="button"
          className="hs-btn"
          disabled={controlsDisabled}
          onClick={onStepOnce}
        >
          {t('sim.step')}
        </button>
        <button
          type="button"
          className="hs-btn"
          disabled={controlsDisabled}
          onClick={onReset}
        >
          {t('sim.reset')}
        </button>

        <label className="hs-brand-group">
          <span className="hs-metric-label">{t('sim.speed')}</span>
          <select
            className="hs-select"
            aria-label={t('sim.speed')}
            value={String(speedMultiplier)}
            disabled={controlsDisabled}
            onChange={(ev) => onChangeSpeed(Number(ev.target.value))}
          >
            {SPEED_PRESETS.map((speed) => (
              <option key={speed} value={String(speed)}>
                {t('sim.speedOption', { value: speed })}
              </option>
            ))}
          </select>
        </label>

        <button
          type="button"
          className="hs-btn"
          disabled={!hasScenario}
          onClick={onResetCamera}
        >
          {t('sim.cameraReset')}
        </button>
      </div>

      <div className="hs-right-group">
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
