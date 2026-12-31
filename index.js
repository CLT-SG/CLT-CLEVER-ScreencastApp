const {
  app,
  dialog,
  BrowserWindow,
  globalShortcut,
  ipcMain,
  Menu,
  Tray,
  screen,
  nativeImage
} = require('electron')
const isMac = process.platform === 'darwin'
const path = require('path')
const fs = require('fs')
const os = require('os')
const homedir = os.homedir()
const si = require('systeminformation')
const AutoLaunch = require('auto-launch')
const isReachable = require('is-reachable')
const websockify = require('./websockify')
const { createServer } = require("https")
const logdir = path.normalize(homedir + '/clevervnc-log')
const now = new Date()
const moment = require('moment') // Replace date-and-time with moment
const datelog = moment().format('YYYY-MM-DD')
const config = require('./config')
const { ConnectionManager } = require('./lib/connection-manager')
const { mdnsHostname } = require('./lib/host-names')
const { scanVncTargets } = require('./lib/vnc-scan')
const { describeCertificate, attachTlsDiagnostics } = require('./lib/tls-info')
const { primaryLanAddress, isUsableLanIpv4 } = require('./lib/discovery')
const { AudioBridge } = require('./lib/audio-bridge')
const { normalizeAudioConfig, configLine } = require('./lib/audio-config')
const { createUpdater } = require('./lib/updater')
const { createAssetLoader } = require('./lib/assets')
const { createStatusHandler } = require('./lib/http-status')
const { createStartupWindowPolicy } = require('./lib/startup-window')
const { setSharingEnabled } = require('./lib/vnc-share')

// Configure logging
var log = require('electron-log')
log.transports.file.file = path.join(logdir, `${datelog}.log`)
var pingstat
var ipaddress
var hostname = os.hostname()
var hostnameLocal = mdnsHostname(hostname)
var publishedVncTargets = []
var vncShareServer = null
var serverBindAddress = (config.server && config.server.bindAddress) || '0.0.0.0'
var serverListenPort = config.server?.port || 8840

// Helper function to get host information - both IP and hostnames
async function getHostInfo() {
  try {
    const networkInfo = await si.networkInterfaces('default')
    let ip = networkInfo && networkInfo.ip4
    if (!isUsableLanIpv4(ip)) {
      ip = primaryLanAddress() || ip
    }
    return {
      ip: ip || primaryLanAddress() || '127.0.0.1',
      mac: networkInfo && networkInfo.mac,
      hostname: hostname,
      hostnameLocal: hostnameLocal
    }
  } catch (err) {
    log.error(`Error getting host info: ${err}`)
    return {
      ip: primaryLanAddress() || '127.0.0.1',
      mac: null,
      hostname: hostname,
      hostnameLocal: hostnameLocal
    }
  }
}

function readStartupFile(filePath, label) {
  try {
    const data = fs.readFileSync(filePath)
    log.info(`[startup] Loaded ${label} from ${filePath} (${data.length} bytes)`)
    return data
  } catch (err) {
    log.error(`[startup] Failed to load ${label} from ${filePath}: ${err.message}`)
    throw err
  }
}

function getAssetLoader() {
  if (assetLoader) {
    return assetLoader
  }
  let userDataDir = null
  try {
    userDataDir = app.getPath('userData')
  } catch (err) {
    log.warn(`[startup] userData path unavailable: ${err.message}`)
  }
  assetLoader = createAssetLoader({
    appRoot: __dirname,
    resourcesPath: process.resourcesPath,
    isPackaged: app.isPackaged,
    nativeImage,
    logger: log,
    userDataDir
  })
  return assetLoader
}

function createSafeTray(image, materializedPath) {
  try {
    if (!image) {
      throw new Error('No tray image available')
    }
    const tray = new Tray(image)
    log.info('[startup] Tray icon created from nativeImage')
    return tray
  } catch (err) {
    log.warn(`[startup] Tray from nativeImage failed: ${err.message}`)
    if (materializedPath) {
      try {
        const tray = new Tray(materializedPath)
        log.info(`[startup] Tray icon created from materialized path ${materializedPath}`)
        return tray
      } catch (pathErr) {
        log.error(`[startup] Tray from materialized path failed: ${pathErr.message}`)
      }
    }
    log.error('[startup] Continuing without a system tray icon')
    return {
      setImage() {},
      setToolTip() {},
      setContextMenu() {},
      displayBalloon() {},
      destroy() {},
      on() {}
    }
  }
}

function createMainWindow(icon) {
  const options = {
    width: config.window?.width || 1200,
    height: config.window?.height || 960,
    minWidth: config.window?.minWidth || 800,
    minHeight: config.window?.minHeight || 600,
    resizable: config.window?.resizable !== undefined ? config.window.resizable : false,
    frame: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webSecurity: true
    }
  }
  if (icon) {
    options.icon = icon
  }
  try {
    return new BrowserWindow(options)
  } catch (err) {
    log.warn(`[startup] BrowserWindow with icon failed: ${err.message}`)
    delete options.icon
    return new BrowserWindow(options)
  }
}

function loadTrayImages() {
  const loader = getAssetLoader()
  const env = loader.environment()
  log.info(`[startup] Environment packaged=${env.packaged} platform=${env.platform} arch=${process.arch} asar=${env.asar}`)
  log.info(`[startup] appRoot=${env.appRoot}`)
  log.info(`[startup] resourcesPath=${env.resourcesPath}`)
  log.info(`[startup] execPath=${process.execPath}`)

  const idle = loader.loadNativeImage('logo.png', { fallback: ['icon-512.png', 'publish.png'] })
  const publish = loader.loadNativeImage('publish.png', { fallback: ['logo.png', 'icon-512.png'] })
  trayIdleImage = idle.image
  trayPublishImage = publish.image
  const materializedIdle = loader.materializeAsset('logo.png', { fallback: 'icon-512.png' })
  const materializedPublish = loader.materializeAsset('publish.png', { fallback: 'logo.png' })
  if (idle.usedFallback) {
    log.warn(`[startup] Idle tray image used fallback source=${idle.source}`)
  }
  if (publish.usedFallback) {
    log.warn(`[startup] Publish tray image used fallback source=${publish.source}`)
  }
  return { idle, publish, materializedIdle, materializedPublish }
}

// Websockify settings. Bind on 0.0.0.0 so remote Video Wall / Console
// clients can open wss://<lan-ip>:8840/screenN. Local VNC stays on 127.0.0.1.
const tlsCertPem = readStartupFile(path.join(__dirname, 'cert', 'example.com+5.pem'), 'TLS certificate')
const tlsKeyPem = readStartupFile(path.join(__dirname, 'cert', 'example.com+5-key.pem'), 'TLS private key')
const tlsSummary = describeCertificate(tlsCertPem)
if (tlsSummary.error) {
  log.error(`[startup] TLS certificate unreadable: ${tlsSummary.error}`)
} else {
  log.info(`[startup] TLS certificate subject=${tlsSummary.subject}` +
    ` validFrom=${tlsSummary.validFrom} validTo=${tlsSummary.validTo}` +
    ` san=${tlsSummary.san || '(none)'}`)
  if (tlsSummary.expired) {
    log.error('[startup] TLS certificate is EXPIRED. Remote Video Wall / Console ' +
      'wss handshakes will fail with WebSocket Handshake Failed while /status ' +
      'probes that ignore cert errors still PASS. Regenerate cert/example.com+5.pem.')
  } else if (tlsSummary.notYetValid) {
    log.error('[startup] TLS certificate is not valid yet')
  }
}
const server = createServer({
  cert: tlsCertPem,
  key: tlsKeyPem
}, createStatusHandler({
  getState: () => ({
    bindAddress: serverBindAddress,
    port: serverListenPort,
    hostname,
    hostnameLocal,
    ip: ipaddress || null,
    screens: publishedVncTargets
  })
}))
attachTlsDiagnostics(server, log)

// Create log directory if it doesn't exist
if (!fs.existsSync(logdir)) {
  fs.mkdirSync(logdir, { recursive: true }, (err) => {
    if (err) {
      log.warn(err)
    }
  })
}

// One instance process check
let win = null
let appIcon = null
let autoreload
let isSharing = false // Track sharing state
let connectionManager = null
let audioBridge = null
let audioConfig = normalizeAudioConfig(config)
let updater = null
let assetLoader = null
let trayIdleImage = null
let trayPublishImage = null
let startupWindowPolicy = null

function showMainWindow() {
  if (!win || win.isDestroyed()) {
    return
  }
  if (win.isMinimized()) {
    win.restore()
  }
  win.show()
  win.focus()
  log.info('[Window] Main window shown from tray/request')
}

/**
 * Closing the dashboard only hides to the tray. Websockify on :8840 keeps
 * serving Video Wall / Console until Stop Sharing or Quit.
 */
function hideMainWindowToTray(options) {
  const opts = options || {}
  if (!win || win.isDestroyed()) {
    return
  }
  win.hide()
  if (opts.notifyContinuing && appIcon) {
    try {
      appIcon.displayBalloon({
        title: 'Screencast still running',
        content: 'Window closed — sharing continues in the background. ' +
          'Use tray Stop Sharing or Quit to disconnect Video Wall / Console.',
        iconType: 'info'
      })
    } catch (err) {
      log.warn(`[Window] Tray balloon failed: ${err.message}`)
    }
  }
  if (opts.notifyContinuing) {
    log.info('[Window] Hidden to tray; remote sharing still active until Stop Sharing or Quit')
  }
}

/**
 * Gate remote VNC + audio viewers. Stop Sharing / Quit must disconnect clients;
 * Start Sharing re-opens the gate without restarting HTTPS.
 */
function setRemoteSharing(enabled, options) {
  const opts = options || {}
  const next = !!enabled
  isSharing = next
  setSharingEnabled(vncShareServer, next)
  if (audioBridge) {
    audioBridge.setAcceptingClients(next)
  }
  if (connectionManager && opts.notifyService !== false) {
    connectionManager.notifySharing(next)
  }
  log.info(`[Sharing] Remote sharing ${next ? 'enabled' : 'stopped'}` +
    (opts.reason ? ` (${opts.reason})` : ''))
  return next
}

function shutdownRemoteServices(reason) {
  log.info(`[Shutdown] Tearing down remote services (${reason || 'quit'})`)
  setRemoteSharing(false, { reason: reason || 'quit', notifyService: true })
  if (audioBridge) {
    try {
      audioBridge.stop()
    } catch (err) {
      log.warn(`[Shutdown] audioBridge.stop failed: ${err.message}`)
    }
  }
  if (connectionManager) {
    try {
      connectionManager.stop()
    } catch (err) {
      log.warn(`[Shutdown] connectionManager.stop failed: ${err.message}`)
    }
  }
  if (updater) {
    try {
      updater.stop()
    } catch (err) {
      log.warn(`[Shutdown] updater.stop failed: ${err.message}`)
    }
  }
  try {
    if (server && typeof server.close === 'function') {
      server.close(() => {
        log.info('[Shutdown] HTTPS / websockify server closed')
      })
    }
  } catch (err) {
    log.warn(`[Shutdown] server.close failed: ${err.message}`)
  }
}

const vncport = (process.platform == 'linux') ? '5900' : '5900'
const screencastAutoLaunch = new AutoLaunch({
  name: 'CLEVER Screencast',
  path: app.getPath('exe'),
})

// Menu template with updated structure for Electron v22
const template = [
  {
    label: 'Menu',
    submenu: [
      {
        label: 'Auto restart',
        submenu: [
          {
            label: "30 min",
            type: "radio",
            checked: config.autorestart == 1800000,
            click: () => {
              replaceConfig('autorestart', 'exports.autorestart = 1800000')
              setupAutoReload(1800000)
              updateMenu()
            }
          },
          {
            label: "1 hour",
            type: "radio",
            checked: config.autorestart == 3600000,
            click: () => {
              replaceConfig('autorestart', 'exports.autorestart = 3600000')
              setupAutoReload(3600000)
              updateMenu()
            }
          },
          {
            label: "3 hour",
            type: "radio",
            checked: config.autorestart == 10800000,
            click: () => {
              replaceConfig('autorestart', 'exports.autorestart = 10800000')
              setupAutoReload(10800000)
              updateMenu()
            }
          }
        ]
      },
      {
        type: 'separator'
      },
      {
        label: 'About',
        click: async () => {
          const { shell } = require('electron')
          await shell.openExternal('https://www.closed-loop.biz/contact.html')
        }
      },
      {
        label: 'Check for Updates',
        click: () => {
          if (updater) {
            updater.checkForUpdates({ reason: 'menu' })
          }
        }
      },
      (isMac ? {
        role: 'close'
      } : {
        label: 'Quit',
        click: () => {
          app.isQuiting = true
          if (appIcon) appIcon.destroy()
          app.quit()
        }
      })
    ]
  },
  {
    label: 'View',
    submenu: [
      { role: 'reload' },
      { role: 'forceReload' },
      { type: 'separator' },
      { role: 'toggleDevTools' },
      { type: 'separator' },
      { role: 'resetZoom' },
      { role: 'zoomIn' },
      { role: 'zoomOut' },
      { type: 'separator' },
      { role: 'togglefullscreen' }
    ]
  }
]

function updateMenu() {
  const menu = Menu.buildFromTemplate(template)
  Menu.setApplicationMenu(menu)
}

// Single instance lock
const gotTheLock = app.requestSingleInstanceLock()

function setupAutoReload(interval) {
  if (autoreload) {
    clearInterval(autoreload)
  }
  
  autoreload = setInterval(() => {
    if (win) {
      log.info(`Auto reload triggered (${interval}ms interval)`)
      win.webContents.session.clearCache().catch((err) => {
        log.warn(`[startup] Auto-reload cache clear failed: ${err.message}`)
      })
    }
  }, interval)
}

try {
  if (!gotTheLock) {
    app.exit()
  } else {
    app.on('second-instance', (event, commandLine, workingDirectory) => {
      // Someone tried to run a second instance, we should focus our window
      if (win && !win.isDestroyed()) {
        log.info('[Window] Second instance requested; restoring main window')
        showMainWindow()
      }
    })

    // HTTPS certificate settings
    app.commandLine.appendSwitch('ignore-certificate-errors', 'true')
    app.commandLine.appendSwitch("disable-http-cache")
    app.commandLine.appendSwitch('enable-usermedia-screen-capturing')
    app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')

    // Increase memory size
    const totalRAM = os.totalmem() / (1024 * 1024)
    app.commandLine.appendSwitch("js-flags", `--max-old-space-size=${Math.trunc(totalRAM)}`)

    // Ignore cert
    app.on('certificate-error', (event, webContents, url, error, certificate, callback) => {
      event.preventDefault()
      callback(true)
    })

    // App crash report to log
    process.on('uncaughtException', (err) => {
      log.error('Uncaught exception:', err)
    })
    process.on('unhandledRejection', (reason) => {
      log.error('Unhandled promise rejection:', reason)
    })

    // Start HTTPS / websockify server on all interfaces for remote clients.
    try {
      serverListenPort = config.server?.port || 8840
      serverBindAddress = (config.server && config.server.bindAddress) || '0.0.0.0'
      server.listen(serverListenPort, serverBindAddress, () => {
        log.info('WebSocket Server Started')
        log.info(`Bind Address: ${serverBindAddress}`)
        log.info(`Port: ${serverListenPort}`)
        log.info(`Advertised host: ${hostname} / ${hostnameLocal}`)
        log.info('Allow inbound TCP ' + serverListenPort +
          ' in the host firewall for remote Video Wall and Console clients')
      })
      server.on('error', (err) => {
        log.error(`[startup] HTTPS server error: ${err.message}`)
      })
    } catch (err) {
      log.error(`[startup] Failed to start HTTPS server: ${err.message}`)
    }

    // App startup config
    app.whenReady().then(() => {
      try {
      log.info('[Startup] ScreencastApp initialization started')
      const trayImages = loadTrayImages()
      // Create main window
      win = createMainWindow(trayIdleImage)
      log.info('[Window] Main window created')

      startupWindowPolicy = createStartupWindowPolicy({
        autoHideEnabled: config.appearance?.autoHideToTray !== false,
        onHide: () => hideMainWindowToTray(),
        onKeepVisible: () => {
          log.info('[Window] Startup complete; user is focusing the window')
        },
        logInfo: (msg) => log.info(msg)
      })

      // Track focus for startup auto-hide (must not quit or stop services).
      win.on('focus', () => {
        if (startupWindowPolicy) {
          startupWindowPolicy.setFocused(true)
        }
      })
      win.on('blur', () => {
        if (startupWindowPolicy) {
          startupWindowPolicy.setFocused(false)
        }
      })
      if (win.isFocused()) {
        startupWindowPolicy.setFocused(true)
      }

      // Add CSS to hide scrollbars at application level
      win.webContents.on('did-finish-load', () => {
        win.webContents.insertCSS(`
          ::-webkit-scrollbar {
            display: none !important;
          }
          * {
            -ms-overflow-style: none !important;
            scrollbar-width: none !important;
          }
        `).then(() => {
          log.info('Applied CSS to hide scrollbars')
        }).catch((err) => {
          log.warn(`[startup] Failed to insert scrollbar CSS: ${err.message}`)
        })
        if (startupWindowPolicy) {
          startupWindowPolicy.markUiReady()
        }
      })

      // Auto startup settings
      if (app.isPackaged && config.autostartup) {
        app.setLoginItemSettings({
          openAtLogin: true,
        })
      }

      // Set menu - fixed for Electron v22
      updateMenu()

      // Create tray icon with enhanced menu
      appIcon = createSafeTray(trayIdleImage, trayImages.materializedIdle && trayImages.materializedIdle.path)
      const contextMenu = Menu.buildFromTemplate([
        {
          label: 'Connection Status',
          enabled: false,
        },
        {
          type: 'separator'
        },
        {
          label: 'Start Sharing',
          id: 'start-sharing',
          click: function () {
            win.webContents.send('tray-action', 'start');
          }
        },
        {
          label: 'Stop Sharing',
          id: 'stop-sharing',
          enabled: false, // Initially disabled since sharing is off
          click: function () {
            win.webContents.send('tray-action', 'stop');
          }
        },
        {
          type: 'separator'
        },
        {
          label: 'Show Application',
          click: function () {
            showMainWindow()
          }
        },
        {
          label: 'Hide Window',
          click: function () {
            hideMainWindowToTray()
          }
        },
        {
          label: 'Connection Info',
          submenu: [
            {
              label: `Hostname: ${hostname}`,
              enabled: false
            },
            {
              label: `FQDN: ${hostnameLocal}`,
              enabled: false
            }
          ]
        },
        {
          type: 'separator'
        },
        {
          label: 'Settings',
          submenu: [
            {
              label: 'Auto Startup',
              type: 'checkbox',
              checked: config.autostartup,
              click: (item) => {
                replaceConfig('autostartup', `exports.autostartup = ${item.checked}`);
                if (item.checked) {
                  screencastAutoLaunch.enable();
                } else {
                  screencastAutoLaunch.disable();
                }
              }
            },
            {
              label: 'Auto Share on Launch',
              type: 'checkbox',
              checked: config.autoshare,
              click: (item) => {
                replaceConfig('autoshare', `exports.autoshare = ${item.checked}`);
              }
            },
            {
              label: 'System Audio',
              type: 'checkbox',
              checked: audioConfig.systemAudio,
              click: (item) => {
                applyAudioSetting('systemAudio', item.checked)
              }
            },
            {
              label: 'Microphone',
              type: 'checkbox',
              checked: audioConfig.microphone,
              click: (item) => {
                applyAudioSetting('microphone', item.checked)
              }
            },
            {
              label: 'Two-way Audio',
              type: 'checkbox',
              checked: audioConfig.twoWayAudio,
              click: (item) => {
                applyAudioSetting('twoWayAudio', item.checked)
              }
            }
          ]
        },
        {
          label: 'About',
          click: async () => {
            const { shell } = require('electron')
            await shell.openExternal('https://www.closed-loop.biz/contact.html')
          }
        },
        {
          label: 'Check for Updates',
          click: function () {
            if (updater) {
              updater.checkForUpdates({ reason: 'tray' })
            }
            showMainWindow()
          }
        },
        {
          type: 'separator'
        },
        {
          label: 'Quit',
          click: function () {
            app.isQuiting = true
            appIcon.destroy()
            app.quit()
          }
        }
      ])

      // Update the first menu item to show connection status
      function updateTrayMenu(status) {
        const statusLabel = status ? 'Connected' : 'Disconnected';
        contextMenu.items[0].label = `Status: ${statusLabel}`;
        
        // Update button enabled states based on status
        contextMenu.items[2].enabled = !status; // Start Sharing
        contextMenu.items[3].enabled = status;  // Stop Sharing
        
        isSharing = status; // Update sharing state
        appIcon.setContextMenu(contextMenu);
      }

      // Add a new IPC handler for updating the tray menu status
      ipcMain.handle('update-tray-status', (event, status) => {
        updateTrayMenu(status);
      });

      // Update tray icon with tooltip and balloon notification
      ipcMain.handle('tray-icon', async (event, trayimg) => {
        try {
          const titlenotif = "Video Wall Screencast & VNC Notification"
          if (!appIcon) {
            log.warn('[startup] Tray icon update skipped; tray was not created')
            return
          }
          if (trayimg === 'publish') {
            try {
              appIcon.setImage(trayPublishImage || (trayImages.materializedPublish && trayImages.materializedPublish.path))
            } catch (err) {
              log.error(`[assets] Failed to set publish tray image: ${err.message}`)
            }
            appIcon.setToolTip('Screencast & VNC is running')
            updateTrayMenu(true);
            setRemoteSharing(true, { reason: 'start-sharing', notifyService: false })
            if (connectionManager) {
              connectionManager.notifySharing(true)
            }
            appIcon.displayBalloon({
              title: titlenotif,
              content: 'Screencast & VNC has started sharing',
              iconType: 'info'
            })
          } else if (trayimg === 'stopped') {
            try {
              appIcon.setImage(trayIdleImage || (trayImages.materializedIdle && trayImages.materializedIdle.path))
            } catch (err) {
              log.error(`[assets] Failed to set idle tray image: ${err.message}`)
            }
            appIcon.setToolTip('Screencast & VNC is not sharing')
            updateTrayMenu(false);
            // Actually drop Video Wall / Console websockets (was UI-only before).
            setRemoteSharing(false, { reason: 'stop-sharing', notifyService: false })
            if (connectionManager) {
              connectionManager.notifySharing(false)
            }
            appIcon.displayBalloon({
              title: titlenotif,
              content: 'Screencast & VNC has stopped sharing — remote viewers disconnected',
              iconType: 'warning'
            })
          }
        } catch (err) {
          log.error(`[assets] Tray icon update failed: ${err.message}`)
        }
      })

      // New IPC handlers for window controls
      ipcMain.handle('minimize-window', () => {
        win.minimize()
      })
      
      ipcMain.handle('maximize-window', () => {
        if (win.isMaximized()) {
          win.unmaximize()
        } else {
          win.maximize()
        }
      })
      
      ipcMain.handle('close-window', () => {
        // Dashboard X only hides; websockify keeps serving until Stop/Quit.
        hideMainWindowToTray({ notifyContinuing: true })
      })
      
      ipcMain.handle('open-about', async () => {
        const { shell } = require('electron')
        await shell.openExternal('https://www.closed-loop.biz/contact.html')
      })

      // IPC Handlers
      // Get app version
      ipcMain.handle('get-app-version', () => {
        return app.getVersion()
      })

      // Reload page
      ipcMain.handle('reload', async () => {
        win.webContents.reloadIgnoringCache()
      })

      // Restart app
      ipcMain.handle('restartapp', async () => {
        app.relaunch()
        appIcon.destroy()
        app.exit()
      })

      // Save config
      ipcMain.handle('save-config', async (event, search, replace, checked) => {
        replaceConfig(search, replace)
        if (search === 'autostartup') {
          if (checked) {
            screencastAutoLaunch.enable()
          } else {
            screencastAutoLaunch.disable()
          }
        }
      })

      // Scan and set up VNC ports
      ipcMain.handle('port-extended', async () => {
        return publishVncTargets()
      })

      // Return host information
      ipcMain.handle('get-host-info', async () => {
        return await getHostInfo()
      })

      ipcMain.handle('get-service-connection', () => {
        return connectionManager ? connectionManager.snapshot() : null
      })

      ipcMain.handle('save-service-config', async (_event, partial) => {
        if (!connectionManager) {
          return null
        }
        log.info('Manual CLEVER-Service configuration saved')
        return connectionManager.applyConfig(partial)
      })

      ipcMain.handle('start-service-discovery', async () => {
        if (!connectionManager) {
          return null
        }
        log.info('Starting CLEVER-Service automatic discovery')
        await connectionManager.applyConfig({ mode: 'auto' })
        return connectionManager.snapshot()
      })

      ipcMain.handle('stop-service-discovery', async () => {
        if (!connectionManager) {
          return null
        }
        log.info('Stopping CLEVER-Service automatic discovery')
        connectionManager.stopDiscovery()
        return connectionManager.snapshot()
      })

      ipcMain.handle('refresh-service-discovery', async () => {
        if (!connectionManager) {
          return null
        }
        log.info('Refreshing CLEVER-Service automatic discovery')
        return connectionManager.refreshDiscovery()
      })

      ipcMain.handle('register-service-server', async (_event, id) => {
        if (!connectionManager) {
          return null
        }
        return connectionManager.registerServer(id)
      })

      ipcMain.handle('unregister-service-server', async (_event, id) => {
        if (!connectionManager) {
          return null
        }
        return connectionManager.unregisterServer(id)
      })

      ipcMain.handle('reconnect-service-server', async (_event, id) => {
        if (!connectionManager) {
          return null
        }
        return connectionManager.reconnectServer(id)
      })

      ipcMain.handle('get-monitors', () => {
        return connectionManager ? connectionManager.monitors : []
      })

      ipcMain.handle('get-audio-status', () => {
        return audioBridge ? audioBridge.snapshot() : {
          state: audioConfig.systemAudio || audioConfig.microphone || audioConfig.twoWayAudio ? 'enabled' : 'disabled',
          config: audioConfig,
          capturing: { systemAudio: false, microphone: false },
          clients: 0
        }
      })

      ipcMain.handle('set-audio-config', (_event, partial) => {
        return applyAudioSetting(null, null, partial)
      })

      ipcMain.handle('audio-service-base-url', () => {
        if (!connectionManager || typeof connectionManager.serviceBaseUrl !== 'function') {
          return ''
        }
        return connectionManager.serviceBaseUrl()
      })

      ipcMain.on('audio-engine-ready', () => {
        if (audioBridge) audioBridge.handleEngineIpc('audio-engine-ready')
      })
      ipcMain.on('audio-engine-message', (_event, payload) => {
        if (audioBridge) audioBridge.handleEngineIpc('audio-engine-message', payload)
      })
      ipcMain.on('audio-engine-log', (_event, payload) => {
        if (audioBridge) audioBridge.handleEngineIpc('audio-engine-log', payload)
      })

      startUpdater()

      // Set tray context menu
      appIcon.setContextMenu(contextMenu)
      if (startupWindowPolicy) {
        startupWindowPolicy.markTrayReady()
      }

      // Fix double-click behavior to properly show/hide window
      appIcon.on('double-click', () => {
        if (!win.isVisible()) {
          showMainWindow()
        } else {
          hideMainWindowToTray()
        }
      })

      // Set up auto reload based on config
      setupAutoReload(config.autorestart)

      // Window close/minimize hide to tray (sharing stays up). Tray Quit exits.
      win.on('close', (event) => {
        if (!app.isQuiting) {
          event.preventDefault()
          hideMainWindowToTray({ notifyContinuing: true })
          return false
        }
        return true
      })
      
      win.on('minimize', (event) => {
        event.preventDefault()
        hideMainWindowToTray()
      })

      // Track window visibility for tray double-click handler
      win.on('hide', () => {
        log.info('[Window] Window hidden')
      })

      win.on('show', () => {
        log.info('[Window] Window shown')
        win.focus() // Ensure window is focused when shown
      })

      // Register dev tools shortcut
      globalShortcut.register('CommandOrControl+D', () => {
        win.webContents.openDevTools()
      })

      // Clear cache on startup
      win.webContents.session.clearCache().then(() => {
        log.info("Cache cleared on startup")
      }).catch((err) => {
        log.warn(`[startup] Cache clear failed: ${err.message}`)
      })

      // Listen for DOM ready from renderer
      ipcMain.on('dom-ready', () => {
        log.info('DOM ready event received from renderer process')
      })

      app.on('before-quit', () => {
        app.isQuiting = true
        shutdownRemoteServices('before-quit')
      })

      // Check VNC status and open window
      checkVncAndOpenWindow().catch((err) => {
        log.error(`[startup] VNC startup check failed: ${err.message}`)
      })
      } catch (err) {
        log.error('[startup] Application failed to start:', err)
      }
    }).catch((err) => {
      log.error('[startup] app.whenReady failed:', err)
    })
  }
} catch (ex) {
  log.error(ex)
}

// Helper functions
function replaceConfig(search, replace) {
  try {
    const configPath = path.join(__dirname, 'config.js')
    const data = fs.readFileSync(configPath, 'utf8')
    const re = new RegExp(`^.*${search}.*$`, 'gm')
    const formatted = data.replace(re, replace)
    fs.writeFileSync(configPath, formatted, 'utf8')
    log.info(`Config updated: ${search} = ${replace}`)
  } catch (err) {
    log.error(`Error updating config: ${err}`)
  }
}

async function publishVncTargets() {
  const ports = config.server?.scanPorts || ['5900', '5901', '5902', '5903', '5904', '5905']
  log.info('Scanning VNC ports')
  let availablePorts = []
  try {
    const hostInfo = ipaddress ? null : await getHostInfo().catch(() => null)
    if (hostInfo && hostInfo.ip) {
      ipaddress = hostInfo.ip
    }
    availablePorts = await scanVncTargets({
      ports,
      hostname,
      hostnameLocal,
      ip: ipaddress,
      wsPort: config.server?.port || 8840,
      logger: log
    })
    publishedVncTargets = availablePorts
    if (availablePorts.length > 0) {
      log.info(`Available ports: ${availablePorts.map(p => p.path + ' -> ' + p.target).join(', ')}`)
      log.info('Screen endpoints: ' + availablePorts.map((item) => item.path).join(', '))
      vncShareServer = websockify(server, availablePorts)
      // Keep accepting viewers until Stop Sharing / Quit (matches prior always-on).
      setSharingEnabled(vncShareServer, true)
    } else {
      log.warn('No VNC ports available')
    }
  } catch (err) {
    log.error(`Error in port scanning: ${err}`)
  }
  return availablePorts
}

async function checkVncAndOpenWindow() {
  try {
    const timeout = config.connection?.timeout || 10000
    const status = await isReachable(`127.0.0.1:${vncport}`, { timeout })
    if (status) {
      const hostInfo = await getHostInfo()
      ipaddress = hostInfo.ip
      win.loadFile(path.join(__dirname, 'src', 'index.html')).catch((err) => {
        log.error(`[startup] Failed to load dashboard from src/index.html: ${err.message}`)
      })
      pingstat = false
      log.info(`VNC server found on port ${vncport}, loading application`)
      log.info(`Host information: IP=${hostInfo.ip}, Hostname=${hostInfo.hostname}, Hostname.local=${hostInfo.hostnameLocal}`)
      await publishVncTargets()
      startConnectionManager()
      if (startupWindowPolicy) {
        startupWindowPolicy.markServicesReady()
      }

      // Auto-start sharing if enabled in config
      if (config.autoshare) {
        // Give time for the renderer to initialize
        setTimeout(() => {
          log.info('Auto-starting sharing based on config setting')
          win.webContents.send('tray-action', 'start')
        }, 3000)
      }
    } else {
      win.hide()
      const options = {
        type: 'info',
        buttons: ['Ok'],
        defaultId: 0,
        title: 'ERROR - 2',
        message: 'Cannot find VNC Server on this computer.',
        detail: 'Make sure VNC Server is running. You can download at this website https://www.tightvnc.com/download.php\r\n' +
          '\r\n\r\n' +
          `Copyright © 2000-${moment().format('YYYY')} by Closed-loop Technology Pte Ltd. All rights reserved \r\n` +
          ' www.closed-loop.biz'
      }
      
      dialog.showMessageBox(null, options)
        .then(({response}) => {
          if (response === 0) {
            app.exit()
          }
        })
        .catch((err) => {
          log.error(`[startup] VNC missing dialog failed: ${err.message}`)
          app.exit()
        })
      
      log.warn('VNC is not installed on this PC.')
      pingstat = true
    }
  } catch (err) {
    log.error(`Error in checkVncAndOpenWindow: ${err}`)
    app.exit()
  }
}

function replaceExport(name, value) {
  try {
    const configPath = path.join(__dirname, 'config.js')
    let data = fs.readFileSync(configPath, 'utf8')
    const line = configLine(name, value)
    const re = new RegExp(`^exports\\.${name}\\s*=.*$`, 'm')
    if (re.test(data)) {
      data = data.replace(re, line)
    } else {
      data += (data.endsWith('\n') ? '' : '\n') + line + '\n'
    }
    fs.writeFileSync(configPath, data, 'utf8')
    log.info(`Config updated: ${line}`)
  } catch (err) {
    log.error(`Error updating config: ${err}`)
  }
}

function applyAudioSetting(name, value, partial) {
  const next = partial || (name ? { [name]: value } : {})
  audioConfig = normalizeAudioConfig(Object.assign({}, audioConfig, next))
  if (Object.prototype.hasOwnProperty.call(next, 'systemAudio') || name === 'systemAudio') {
    audioConfig.audio = !!audioConfig.systemAudio
    replaceExport('audio', audioConfig.audio)
    replaceExport('systemAudio', audioConfig.systemAudio)
  }
  ;['microphone', 'speakerOutput', 'twoWayAudio'].forEach((key) => {
    if (Object.prototype.hasOwnProperty.call(next, key) || name === key) {
      replaceExport(key, audioConfig[key])
    }
  })
  if (audioBridge) {
    audioBridge.applyConfig(audioConfig)
  }
  if (connectionManager && connectionManager.target && connectionManager.state === 'connected') {
    connectionManager.register('online').catch((err) => {
      log.warn(`Failed to sync audio capabilities: ${err.message}`)
    })
  }
  if (win && !win.isDestroyed()) {
    win.webContents.send('audio-status', audioBridge ? audioBridge.snapshot() : { state: 'disabled', config: audioConfig })
  }
  return audioBridge ? audioBridge.snapshot() : { state: 'disabled', config: audioConfig }
}

function startAudioBridge() {
  if (audioBridge) {
    return
  }
  audioBridge = new AudioBridge({
    server,
    logger: log,
    getConfig: () => audioConfig,
    wsPort: config.server?.port || 8840,
    onStatus: (snapshot) => {
      if (win && !win.isDestroyed()) {
        win.webContents.send('audio-status', snapshot)
      }
    }
  })
  audioBridge.start()
  log.info('[audio] independent WebRTC signaling attached to /audio')
}

function startConnectionManager() {
  if (connectionManager) {
    return
  }
  startAudioBridge()
  connectionManager = new ConnectionManager({
    userDataDir: app.getPath('userData'),
    logger: log,
    screenApi: screen,
    getHostInfo,
    getAppVersion: () => app.getVersion(),
    getAudioEnabled: () => !!audioConfig.systemAudio,
    getAudioConfig: () => audioConfig,
    getAudioSnapshot: () => audioBridge ? audioBridge.snapshot() : null,
    getSharing: () => isSharing,
    wsPort: config.server?.port || 8840,
    vncPort: parseInt(vncport, 10) || 5900,
    discovery: {
      port: config.cleverService?.discoveryPort,
      timeoutMs: config.cleverService?.discoveryTimeoutMs,
      retryIntervalMs: config.cleverService?.retryIntervalMs,
      maxRetryIntervalMs: config.cleverService?.maxRetryIntervalMs,
      fallbackAddresses: config.cleverService?.fallbackAddresses,
      httpPorts: config.cleverService?.httpPorts
    }
  })
  connectionManager.on('status', (snapshot) => {
    if (win && !win.isDestroyed()) {
      win.webContents.send('service-connection', snapshot)
    }
  })
  connectionManager.on('monitors', (monitors) => {
    if (win && !win.isDestroyed()) {
      win.webContents.send('monitors-updated', monitors)
    }
  })
  connectionManager.start().catch((err) => {
    log.error(`CLEVER-Service connection manager failed: ${err}`)
  })
}

function startUpdater() {
  if (updater) {
    return
  }

  let autoUpdater = null
  try {
    autoUpdater = require('electron-updater').autoUpdater
  } catch (err) {
    log.warn(`electron-updater is unavailable: ${err.message}`)
  }

  updater = createUpdater({
    autoUpdater,
    app,
    logger: log,
    isPackaged: app.isPackaged,
    sendStatus: (status) => {
      if (win && !win.isDestroyed()) {
        win.webContents.send('updater-status', status)
      }
    },
    onReadyToInstall: (status) => {
      const version = status.version || 'a new version'
      const parent = win && !win.isDestroyed() ? win : null
      dialog.showMessageBox(parent, {
        type: 'info',
        title: 'Update ready',
        message: `Version ${version} is ready to install.`,
        detail: 'Restart now to apply the update. CLEVER-Service, VNC, and monitor features resume after the application restarts.',
        buttons: ['Restart and Install', 'Later'],
        defaultId: 0,
        cancelId: 1
      }).then(({ response }) => {
        if (response === 0 && updater) {
          updater.installUpdate()
        }
      }).catch((err) => {
        log.warn(`Update ready dialog failed: ${err.message}`)
      })
    }
  })

  ipcMain.handle('updater-status', () => updater.getStatus())
  ipcMain.handle('updater-check', () => updater.checkForUpdates({ reason: 'manual' }))
  ipcMain.handle('updater-download', () => updater.downloadUpdate())
  ipcMain.handle('updater-install', () => updater.installUpdate())
  updater.start()
}