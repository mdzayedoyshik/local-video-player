const PLAYER = chrome.runtime.getURL("player.html");

chrome.action.onClicked.addListener(() => {
  chrome.tabs.create({ url: PLAYER });
});

// Take over local video files opened in the browser (file:///.../movie.mkv).
// Needs "Allow access to file URLs" enabled for this extension.
const VIDEO_RE = "(?i)^file://.*\\.(mp4|m4v|mkv|webm|mov|ogv|ogg|avi|ts|m2ts|3gp)$";
chrome.webNavigation.onBeforeNavigate.addListener(
  (d) => {
    if (d.frameId !== 0) return;
    chrome.tabs.update(d.tabId, { url: PLAYER + "#" + d.url });
  },
  { url: [{ schemes: ["file"], urlMatches: VIDEO_RE }] }
);
