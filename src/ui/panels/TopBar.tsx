import { type TranslationKey } from '../../i18n/en';
import { SUPPORTED_LOCALES, type Locale, type Translator } from '../../i18n/i18n';
import { SPEED_PRESETS } from '../formatters';
import {
  BrandWaveIcon,
  CenterViewIcon,
  ChevronIcon,
  HelpIcon,
  MapPinIcon,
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
  readonly scenarioTitle: string | null;
  readonly running: boolean;
  readonly loading: boolean;
  readonly speedMultiplier: number;
  readonly sidebarOpen: boolean;
  readonly hasScenario: boolean;
  readonly tutorialActive?: boolean;
  readonly onToggleSidebar: () => void;
  readonly onOpenMapTab: () => void;
  readonly onOpenHelp: () => void;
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
    scenarioTitle,
    running,
    loading,
    speedMultiplier,
    sidebarOpen,
    hasScenario,
    tutorialActive = false,
    onToggleSidebar,
    onOpenMapTab,
    onOpenHelp,
    onTogglePlayPause,
    onStepOnce,
    onReset,
    onChangeSpeed,
    onResetCamera,
    onOpenTutorial,
    onChangeLocale,
  } = props;

  const controlsDisabled = !hasScenario || loading;
  const mapName = scenarioTitle ?? '…';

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

        <button
          type="button"
          data-find="mapName"
          className="hs-btn hs-map-name"
          disabled={loading}
          onClick={onOpenMapTab}
          title={t('nav.topbar.changeMap')}
          aria-label={t('nav.topbar.mapAria', { name: mapName })}
        >
          <MapPinIcon />
          <span className="hs-map-name-text">{mapName}</span>
          <ChevronIcon size={12} open={false} />
        </button>
      </div>

      <div className="hs-topbar-center" role="group" aria-label={t('sim.speed')}>
        <button
          type="button"
          data-tutorial-id="play"
          className={`hs-btn ${running ? 'hs-btn-active' : 'hs-btn-primary'}`}
          disabled={controlsDisabled}
          onClick={onTogglePlayPause}
          aria-label={running ? t('sim.pause') : t('sim.play')}
          title={controlsDisabled ? t('why.waitForMap') : running ? t('sim.pause') : t('sim.play')}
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
          title={controlsDisabled ? t('why.waitForMap') : t('sim.step')}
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
          title={controlsDisabled ? t('why.waitForMap') : t('sim.reset')}
        >
          <ResetIcon />
          <span className="hs-topbar-label">{t('sim.reset')}</span>
        </button>

        <select
          data-tutorial-id="speed"
          className="hs-select hs-speed-select"
          aria-label={t('sim.speed')}
          title={controlsDisabled ? t('why.waitForMap') : t('sim.speed')}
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
          onClick={onOpenHelp}
          data-tutorial-id="help"
          aria-label={t('help.aria')}
          title={t('help.aria')}
        >
          <HelpIcon />
          <span className="hs-topbar-label">{t('help.button')}</span>
        </button>

        <button
          type="button"
          className="hs-btn hs-btn-ghost"
          data-find="camera"
          disabled={!hasScenario}
          onClick={onResetCamera}
          aria-label={t('sim.cameraReset')}
          title={t('sim.cameraReset')}
        >
          <CenterViewIcon />
          <span className="hs-topbar-label">{t('sim.cameraReset')}</span>
        </button>

        <div className="hs-segmented" role="group" data-find="language" aria-label={t('lang.label')}>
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
