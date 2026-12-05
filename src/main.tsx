import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './ui/App';
import { ErrorBoundary } from './ui/ErrorBoundary';
import './ui/styles.css';
import './ui/styles/mapLayers.css';
import './ui/styles/inspector.css';
import './ui/styles/soilColumn.css';
import './ui/styles/openData.css';
import './ui/styles/newMap.css';
import './ui/styles/river.css';
import './ui/styles/navigation.css';
import './ui/styles/clarity.css';

const rootElement = document.getElementById('root');
if (rootElement) {
  createRoot(rootElement).render(
    <StrictMode>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </StrictMode>,
  );
}
