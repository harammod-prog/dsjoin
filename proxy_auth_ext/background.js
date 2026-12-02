// Proxy Auth Helper - auto-fills proxy authentication (MV2 blocking)
var CONFIG = {
  username: "cLrMHsPwNNltYSL4",
  password: "2UdHMYjtIYpBbONF"
};

chrome.webRequest.onAuthRequired.addListener(
  function(details) {
    return {
      authCredentials: {
        username: CONFIG.username,
        password: CONFIG.password
      }
    };
  },
  { urls: ["<all_urls>"] },
  ["blocking"]
);
