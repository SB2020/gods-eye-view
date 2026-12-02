import { createStandaloneApplication } from './standalone/application.js';
import { startPageLocale } from './i18n/page.js';
import { describeError } from './app/errors.js';
import { t } from './i18n/index.js';
import { PHOTON_SETTING as photonSetting } from './search/photonSetting.js';
import { initJarvisMissionPanel } from './jarvis/missionPanel.js';
import { getCurrentViewState } from './voice/gevActions.js';

// The page's language loads before any view renders: its catalog, then the
// application that renders in it.
const application = startPageLocale(document).then(() =>
  createStandaloneApplication({
    googleApiKey: import.meta.env.GOOGLE_MAPS_API_KEY,
    cesiumToken: import.meta.env.CESIUM_ION_TOKEN,
    geospatial:
      photonSetting === undefined
        ? {}
        : { endpoints: { photon: photonSetting } },
    allowQaRegistration: import.meta.env.DEV,
  }),
);

application
  .then(async (app) => {
    const components = await app.start();
    const { scene, controls, data, tools } = components;
    // JARVIS is an optional local surface. It mounts only after the primary
    // globe application is ready, so it can never mask a failed globe startup.
    window.__godsEyeView.jarvis = initJarvisMissionPanel({
      readViewState: () =>
        getCurrentViewState(
          scene.viewer,
          controls.styleManager,
          data.dataManager,
          tools.sceneDirector,
        ),
    });
    return app;
  })
  .catch((error) => {
    console.error("God's Eye View initialization failed:", error);
    const loaderStatus = document.querySelector(
      '#loading-screen .loader-status',
    );
    loaderStatus.textContent = t('Error: {message}', {
      message: describeError(error),
    });
    loaderStatus.style.color = '#ff4444';
  });
