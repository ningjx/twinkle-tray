const path = require('node:path');
const { HomeAssistantSensor, HomeAssistantCredentials, publicOptions } = require('./sensor');

// Never log the dedicated credential payload or echo it back to a window.
function fromSettings(getSettingsWindow, event) {
  const window = getSettingsWindow();
  return window && event.sender === window.webContents && event.senderFrame === event.sender.mainFrame;
}

function registerIpc({ ipcMain, sensor, getSettingsWindow, getSettings, writeSettings, sendToAllWindows }) {
  ipcMain.handle('ha-status', event => fromSettings(getSettingsWindow, event) ? sensor.status : null);
  ipcMain.handle('ha-resume-display', (event, key) => {
    if (!fromSettings(getSettingsWindow, event)) return null;
    return sensor.resumeDisplay(key);
  });
  ipcMain.handle('ha-forget', event => {
    if (!fromSettings(getSettingsWindow, event)) return null;
    return sensor.forget();
  });
  ipcMain.handle('ha-connect', (event, input) => {
    if (!fromSettings(getSettingsWindow, event)) return null;
    return sensor.testAndSave(input, connection => {
      const settings = getSettings();
      const { sensors } = settings.lightSensor;
      const updated = {
        ...settings.lightSensor,
        sensors: { ...sensors, homeAssistant: publicOptions(sensors.homeAssistant, connection) }
      };
      // The tested socket has already been adopted. Don't reconnect a second time.
      writeSettings({ lightSensor: updated }, false);
      sendToAllWindows('settings-updated', settings);
      return updated;
    });
  });
}

// The adapter between the main process and the Home Assistant sensor. All
// Home Assistant wiring lives here; electron.js only stores the returned
// sensor and forwards a few events to it.
function createHomeAssistantIntegration({
  configFilesDir, isDev, safeStorage, ipcMain,
  getSettingsWindow, getSettings, writeSettings, sendToAllWindows,
  applyBrightness, getMonitors, canAdjust, onRelease
}) {
  const sensor = new HomeAssistantSensor({
    credentials: new HomeAssistantCredentials(
      path.join(configFilesDir, isDev ? 'home-assistant-dev.bin' : 'home-assistant.bin'),
      safeStorage
    ),
    notify: status => {
      const window = getSettingsWindow();
      if (window && !window.isDestroyed()) window.webContents.send('ha-status', status);
    },
    apply: (id, level) => {
      applyBrightness(id, level);
      sendToAllWindows('monitors-updated', getMonitors());
    },
    // Follow the brightness update rate configured for the displays.
    getWriteInterval: () => getSettings().updateInterval,
    canAdjust,
    onRelease
  });

  return {
    sensor,
    registerIpc: () => registerIpc({ ipcMain, sensor, getSettingsWindow, getSettings, writeSettings, sendToAllWindows })
  };
}

module.exports = { createHomeAssistantIntegration, registerIpc };
