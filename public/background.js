chrome.action.onClicked.addListener(async () => {
  const url = chrome.runtime.getURL('index.html');
  // runtime.getContexts finds this extension's own tabs without the "tabs"
  // permission (tabs.query ignores its url filter without that permission).
  const [existing] = await chrome.runtime.getContexts({ contextTypes: ['TAB'], documentUrls: [url] });
  if (existing?.tabId >= 0) {
    await chrome.tabs.update(existing.tabId, { active: true });
    if (existing.windowId >= 0) await chrome.windows.update(existing.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url });
  }
});
