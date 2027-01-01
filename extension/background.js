'use strict';
// Open a durable dashboard tab instead of a popup which closes on focus change.
chrome.action.onClicked.addListener(async () => {
  const url = chrome.runtime.getURL('dashboard.html');
  try {
    const candidates = await chrome.tabs.query({url});
    const existing=candidates.find(t=>t.url===url);
    if (existing) {
      await chrome.tabs.update(existing.id, {active:true});
      await chrome.windows.update(existing.windowId, {focused:true});
      return;
    }
  } catch (_) {}
  await chrome.tabs.create({url});
});
// Do not make the saved playlist data available to injected content scripts.
chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.setAccessLevel?.({accessLevel:'TRUSTED_CONTEXTS'}).catch(()=>{});
});
