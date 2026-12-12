let proxyEnabled = false;

// setPopupIcon sets the icon. It takes either a boolean (for online/offline)
// or the base name of the png file.
function setPopupIcon(base) {
  if (typeof base === "boolean") {
    base = base ? "online" : "offline";
  }
  let iconPath = base + ".png";
  console.log("set icon path to: " + iconPath);

  browser.action.setIcon({ path: iconPath }).catch((error) => {
    console.error("Error setting icon to " + iconPath + ":", error.message);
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
  proxyEnabled = false;
  lastProxyPort = 0;
  console.log(
    "Proxy disabled, proxyEnabled:",
    proxyEnabled,
    "lastProxyPort:",
    lastProxyPort
  );
}

console.log("starting ts-browser-ext");

let popupPort = null;

browser.runtime.onConnect.addListener((port) => {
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

// browserByte returns "F" for Firefox.
// The Chrome copy of this file returns "C".
function browserByte() {
  return "F";
}

function sendPopupStatus() {
  // firefox requires that extensions settings proxies have private browsing access
  browser.extension.isAllowedIncognitoAccess().then(isAllowed => {
    if (!isAllowed) {
      sendToPopup({
        needsIncognitoPermission: true
      });
    }
  });

  if (deadPort) {
    setPopupIcon("need-install");
    console.log("sendPopupStatus... no nmPort");
    sendToPopup({
      installCmd:
        "go run github.com/tailscale/ts-browser-ext@main --install=" +
        browserByte() +
        browser.runtime.id,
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
  nmPort = browser.runtime.connectNative("com.tailscale.browserext.firefox");

  nmPort.onDisconnect.addListener(() => {
    deadPort = true;
    setPopupIcon("need-install");
    disableProxy();
    const error = browser.runtime.lastError;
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
      if (message.status.routes) {
        routes = message.status.routes;
      }
    }
    maybeSendInit();
    sendPopupStatus();
  });
}

var lastProxyPort = 0;
var lastStatus = {}; // last Go status
var routes = null; // tailnet destinations, from the last Go status

// setProxy starts or stops using the native host's proxy. The listener stays
// installed and consults lastProxyPort, so a tailnet that comes and goes does
// not churn proxy listeners.
function setProxy(proxyPort) {
  if (proxyPort) {
    proxyEnabled = true;
    lastProxyPort = proxyPort;
    console.log("Enabling proxy at port: " + proxyPort);
    return;
  }
  proxyEnabled = false;
  lastProxyPort = 0;
  console.log("Proxy disabled.");
}

// handleProxyRequest proxies requests for tailnet destinations and leaves every
// other request to the browser's own proxy settings.
function handleProxyRequest(requestInfo) {
  if (!proxyEnabled || !lastProxyPort) {
    return;
  }
  const url = new URL(requestInfo.url);

  // The Tailscale web client (login and check-mode approval) is served by the
  // native host, which is reachable only through the HTTP proxy.
  if (url.hostname == "100.100.100.100") {
    return { type: "http", host: "127.0.0.1", port: lastProxyPort };
  }

  if (!isTailnetHost(url.hostname)) {
    return;
  }

  // MagicDNS names resolve only inside the tailnet, so hand the name to the
  // SOCKS5 server instead of letting the browser resolve it.
  return { type: "socks", host: "127.0.0.1", port: lastProxyPort, proxyDNS: true };
}

browser.proxy.onRequest.addListener(handleProxyRequest, { urls: ["<all_urls>"] });

// isTailnetHost reports whether host is a destination the native host routes
// over the tailnet: a node's DNS name, a name under the tailnet's MagicDNS
// domain, or an address inside a prefix the tailnet routes.
function isTailnetHost(host) {
  if (!routes) {
    return false;
  }
  host = host.toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1); // IPv6 literal, as a URL spells it
  }
  if (routes.names && routes.names.includes(host)) {
    return true;
  }
  if (routes.magicDNS && host.endsWith("." + routes.magicDNS.toLowerCase())) {
    return true;
  }
  for (const prefix of routes.prefixes || []) {
    if (ipInPrefix(host, prefix)) {
      return true;
    }
  }
  return false;
}

// ipInPrefix reports whether address, an IPv4 or IPv6 literal, falls inside
// prefix. Names and mismatched address families do not match.
function ipInPrefix(address, prefix) {
  const slash = prefix.indexOf("/");
  const network = slash < 0 ? prefix : prefix.slice(0, slash);
  const bits = slash < 0 ? null : Number(prefix.slice(slash + 1));
  const addressIsIPv6 = address.includes(":");
  if (addressIsIPv6 !== network.includes(":")) {
    return false;
  }
  const a = ipToBigInt(address);
  const n = ipToBigInt(network);
  if (a === null || n === null) {
    return false;
  }
  const width = addressIsIPv6 ? 128 : 32;
  if (bits !== null && (bits < 0 || bits > width)) {
    return false;
  }
  const shift = BigInt(width - (bits === null ? width : bits));
  return a >> shift === n >> shift;
}

// ipToBigInt parses an IPv4 or IPv6 literal into an integer, or returns null if
// address is not a literal.
function ipToBigInt(address) {
  if (address.includes(":")) {
    return ipv6ToBigInt(address);
  }
  const parts = address.split(".");
  if (parts.length !== 4) {
    return null;
  }
  let n = 0n;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part) || Number(part) > 255) {
      return null;
    }
    n = (n << 8n) | BigInt(Number(part));
  }
  return n;
}

function ipv6ToBigInt(address) {
  const halves = address.split("::");
  if (halves.length > 2) {
    return null;
  }
  const groups = (half) => (half === "" ? [] : half.split(":"));
  const head = groups(halves[0]);
  const tail = halves.length === 2 ? groups(halves[1]) : [];
  const elided = 8 - head.length - tail.length;
  if (halves.length === 2 ? elided < 0 : elided !== 0) {
    return null;
  }
  const all = head.concat(new Array(halves.length === 2 ? elided : 0).fill("0"), tail);
  let n = 0n;
  for (const group of all) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) {
      return null;
    }
    n = (n << 16n) | BigInt(parseInt(group, 16));
  }
  return n;
}

var profileID = "";
var didInit = false;

function maybeSendInit() {
  if (!profileID || didInit || deadPort) {
    return;
  }
  nmPort.postMessage({ cmd: "init", initID: profileID });
  didInit = true;
}

browser.storage.local.get("profileId").then((result) => {
  if (!result.profileId) {
    const profileId = crypto.randomUUID();
    browser.storage.local.set({ profileId }).then(() => {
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
browser.runtime.onMessage.addListener((message, sender) => {
  console.log("bg: Received message:", message);
  if (message.command === "toggleProxy") {
    console.log("bg: toggleProxy received, current proxy=" + proxyEnabled);
    proxyEnabled = !proxyEnabled;
    if (proxyEnabled) {
      console.log("bg: Enabling proxy");
      enableProxy();
    } else {
      console.log("bg: Disabling proxy");
      disableProxy();
    }
    return Promise.resolve({ status: lastStatus });
  }
});
