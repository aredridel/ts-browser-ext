let proxyEnabled = false;

// setPopupIcon sets the icon. It takes either a boolean (for online/offline)
// or the base name of the png file.
function setPopupIcon(base) {
  if (typeof base === "boolean") {
    base = base ? "online" : "offline";
  }
  let iconPath = base + ".png";
  console.log("set icon path to: " + iconPath);

  chrome.action.setIcon({ path: iconPath }, () => {
    if (chrome.runtime.lastError) {
      console.error(
        "Error setting icon to " + iconPath + ":",
        chrome.runtime.lastError.message
      );
    }
  });
}

function enableProxy() {
  if (deadPort) {
    console.error("Cannot enable proxy, disconnected from native host");
    return;
  }

  if (lastProxyPort) {
    nmPort.postMessage({ cmd: "get-status" });
  } else {
    nmPort.postMessage({ cmd: "up" });
  }
}

function disableProxy() {
  console.log("disableProxy called");
  if (nmPort && !deadPort) {
    console.log("Sending down command to native host");
    nmPort.postMessage({ cmd: "down" });
  } else {
    console.log(
      "Cannot send down command - nmPort:",
      !!nmPort,
      "deadPort:",
      deadPort
    );
  }
  setProxy(0);
}

console.log("starting ts-browser-ext");

let popupPort = null;

chrome.runtime.onConnect.addListener((port) => {
  if (port.name != "popup") {
    return;
  }
  popupPort = port;

  console.log("Popup connected");

  port.onMessage.addListener((msg) => {
    console.log("Message from popup:", msg);
  });

  port.onDisconnect.addListener(() => {
    console.log("Popup disconnected");
    popupPort = null;
  });

  sendPopupStatus();
});

// browserByte returns "C" for Chrome.
// The Firefox copy of this file returns "F".
function browserByte() {
  return "C";
}

function sendPopupStatus() {
  if (deadPort) {
    setPopupIcon("need-install");
    console.log("sendPopupStatus... no nmPort");
    sendToPopup({
      installCmd:
        "go run github.com/tailscale/ts-browser-ext@main --install=" +
        browserByte() +
        chrome.runtime.id,
    });
    return;
  }
  setPopupIcon(proxyEnabled ? "online" : "offline");

  sendToPopup({ status: lastStatus });
}

function sendToPopup(v) {
  if (popupPort) {
    popupPort.postMessage(v);
  }
}

let nmPort = null; // even non-null if lacking permission
let deadPort = true;
let portError = null;

connectToNativeHost();

function connectToNativeHost() {
  if (nmPort && !deadPort) {
    return;
  }
  console.log("Connecting to native messaging host...");
  nmPort = chrome.runtime.connectNative("com.tailscale.browserext.chrome");

  nmPort.onDisconnect.addListener(() => {
    deadPort = true;
    setPopupIcon("need-install");
    disableProxy();
    const error = chrome.runtime.lastError;
    if (error) {
      console.error("Connection failed:", error.message);
      portError = error.message;
      setTimeout(connectToNativeHost, 1000);
    } else {
      console.error("Disconnected from native host");
    }
  });
  nmPort.onMessage.addListener((message) => {
    console.log("got message: " + JSON.stringify(message));
    if (deadPort) {
      console.log("connected to native backend");
      deadPort = false;
    }
    if (message.procRunning) {
      if (message.procRunning.port) {
        setProxy(message.procRunning.port);
      } else if (message.procRunning.errror) {
        console.log(
          "procRunning error from backend: " + message.procRunning.err
        );
        disableProxy();
      }
    }
    if (message.init && message.init.error) {
      console.log("init error from backend: " + message.init.err);
      disableProxy();
    }
    if (message.status) {
      lastStatus = message.status;
      routes = message.status.routes || null;
      applyProxySettings();
    }
    maybeSendInit();
    sendPopupStatus();
  });
}

var lastProxyPort = 0;
var lastStatus = {}; // last Go status
var routes = null; // tailnet destinations, from the last Go status
var installedPacScript = ""; // PAC script chrome.proxy.settings is using

function setProxy(proxyPort) {
  if (proxyPort) {
    proxyEnabled = true;
    lastProxyPort = proxyPort;
    console.log("Enabling proxy at port: " + proxyPort);
    // The PAC script is installed from the first status message, so that a
    // worker that starts before the network map arrives does not replace a
    // working route set with an empty one.
    return;
  }
  proxyEnabled = false;
  lastProxyPort = 0;
  installedPacScript = "";
  console.log("Disabling proxy...");
  applyProxySettings();
}

// applyProxySettings points the browser at the native host for tailnet
// destinations and leaves everything else alone.
//
// Chrome has no per-request proxy decision; the routing has to live in a PAC
// script that chrome.proxy.settings installs. While the extension is off, the
// setting goes back to the browser's own configuration.
function applyProxySettings() {
  if (!proxyEnabled || !lastProxyPort) {
    chrome.proxy.settings.set(
      { value: { mode: "system" }, scope: "regular" },
      logProxyError
    );
    return;
  }
  const script = pacScript(routes, lastProxyPort);
  if (script === installedPacScript) {
    return;
  }
  installedPacScript = script;
  chrome.proxy.settings.set(
    { value: { mode: "pac_script", pacScript: { data: script } }, scope: "regular" },
    logProxyError
  );
}

function logProxyError() {
  if (chrome.runtime.lastError) {
    console.error("proxy settings: " + chrome.runtime.lastError.message);
  }
}

// pacScript fills the PAC template with the tailnet destinations last reported
// by the native host.
function pacScript(routes, port) {
  routes = routes || {};
  const config = {
    port: port,
    magicDNS: (routes.magicDNS || "").toLowerCase(),
    names: (routes.names || []).map((name) => name.toLowerCase()),
    prefixes: routes.prefixes || [],
  };
  return pacTemplate.replace("__CONFIG__", () => JSON.stringify(config));
}

// pacTemplate is the PAC script the extension installs. PAC runs in a sandbox
// with ES5 and no host objects, so this stays free of modern syntax.
const pacTemplate = `var CONFIG = __CONFIG__;
var TAILNET = "SOCKS5 127.0.0.1:" + CONFIG.port;
var WEB_CLIENT = "PROXY 127.0.0.1:" + CONFIG.port;

function FindProxyForURL(url, host) {
  host = host.toLowerCase();
  if (host.charAt(0) === "[") {
    host = host.slice(1, -1); // IPv6 literal, as a URL spells it
  }
  if (host === "100.100.100.100") {
    // The Tailscale web client that serves login is reachable only through the
    // native host's HTTP proxy.
    return WEB_CLIENT;
  }
  if (isTailnetHost(host)) {
    // SOCKS5 sends the name itself, so MagicDNS names resolve inside the
    // tailnet instead of on this machine.
    return TAILNET;
  }
  return "DIRECT";
}

function isTailnetHost(host) {
  var i;
  for (i = 0; i < CONFIG.names.length; i++) {
    if (CONFIG.names[i] === host) {
      return true;
    }
  }
  if (
    CONFIG.magicDNS &&
    host.length > CONFIG.magicDNS.length &&
    host.slice(-(CONFIG.magicDNS.length + 1)) === "." + CONFIG.magicDNS
  ) {
    return true;
  }
  for (i = 0; i < CONFIG.prefixes.length; i++) {
    if (ipInPrefix(host, CONFIG.prefixes[i])) {
      return true;
    }
  }
  return false;
}

function ipInPrefix(address, prefix) {
  var slash = prefix.indexOf("/");
  var network = slash < 0 ? prefix : prefix.slice(0, slash);
  var bits = slash < 0 ? -1 : parseInt(prefix.slice(slash + 1), 10);
  var isIPv6 = address.indexOf(":") >= 0;
  if (isIPv6 !== (network.indexOf(":") >= 0)) {
    return false;
  }
  var a = ipToWords(address);
  var n = ipToWords(network);
  if (!a || !n) {
    return false;
  }
  var width = isIPv6 ? 128 : 32;
  if (bits < 0) {
    bits = width;
  }
  if (bits > width) {
    return false;
  }
  var full = Math.floor(bits / 16);
  for (var i = 0; i < full; i++) {
    if (a[i] !== n[i]) {
      return false;
    }
  }
  var rem = bits % 16;
  if (rem > 0) {
    var mask = (0xffff << (16 - rem)) & 0xffff;
    if ((a[full] & mask) !== (n[full] & mask)) {
      return false;
    }
  }
  return true;
}

function ipToWords(address) {
  return address.indexOf(":") >= 0 ? ipv6ToWords(address) : ipv4ToWords(address);
}

function ipv4ToWords(address) {
  var parts = address.split(".");
  if (parts.length !== 4) {
    return null;
  }
  var bytes = [];
  for (var i = 0; i < 4; i++) {
    if (!/^[0-9]{1,3}$/.test(parts[i])) {
      return null;
    }
    var b = parseInt(parts[i], 10);
    if (b > 255) {
      return null;
    }
    bytes.push(b);
  }
  return [bytes[0] * 256 + bytes[1], bytes[2] * 256 + bytes[3]];
}

function ipv6ToWords(address) {
  var halves = address.split("::");
  if (halves.length > 2) {
    return null;
  }
  var head = halves[0] === "" ? [] : halves[0].split(":");
  var tail = halves.length === 2 && halves[1] !== "" ? halves[1].split(":") : [];
  var elided = 8 - head.length - tail.length;
  if (halves.length === 2 ? elided < 0 : elided !== 0) {
    return null;
  }
  var groups = head;
  for (var i = 0; i < (halves.length === 2 ? elided : 0); i++) {
    groups.push("0");
  }
  groups = groups.concat(tail);
  var words = [];
  for (var j = 0; j < groups.length; j++) {
    if (!/^[0-9a-f]{1,4}$/.test(groups[j])) {
      return null;
    }
    words.push(parseInt(groups[j], 16));
  }
  return words;
}`;

var profileID = "";
var didInit = false;

function maybeSendInit() {
  if (!profileID || didInit || deadPort) {
    return;
  }
  nmPort.postMessage({ cmd: "init", initID: profileID });
  didInit = true;
}

chrome.storage.local.get("profileId", (result) => {
  if (!result.profileId) {
    const profileId = crypto.randomUUID();
    chrome.storage.local.set({ profileId }, () => {
      console.log("Generated profile ID:", profileId);
      profileID = profileId;
      maybeSendInit();
    });
  } else {
    console.log("Profile ID already exists:", result.profileId);
    profileID = result.profileId;
    maybeSendInit();
  }
});

// Listener for messages from the popup
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  console.log("bg: Received message:", message);
  if (message.command === "toggleProxy") {
    console.log("bg: toggleProxy received, current proxy=" + proxyEnabled);
    proxyEnabled = !proxyEnabled;
    if (proxyEnabled) {
      console.log("bg: Enabling proxy");
      enableProxy();
      console.log("bg: toggleProxy on, now proxy=" + proxyEnabled);
      sendResponse({ status: lastStatus });
      console.log("bg: toggleProxy on, sent status response");
    } else {
      console.log("bg: Disabling proxy");
      disableProxy();
      console.log("bg: toggleProxy off, now proxy=" + proxyEnabled);
      sendResponse({ status: "Disconnected" });
      console.log("bg: toggleProxy off, sent disconnected response");
    }
    setPopupIcon(proxyEnabled);
    return true; // Keep the message channel open for the async response
  }
});
