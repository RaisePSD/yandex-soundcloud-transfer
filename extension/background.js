'use strict';
importScripts('core.js');
// Focus the existing dashboard, never create a duplicate if focus temporarily fails.
let opening=false;
chrome.action.onClicked.addListener(async () => {
  if(opening)return;
  opening=true;
  const url=chrome.runtime.getURL('dashboard.html');
  try{
    const existing=(await chrome.tabs.query({url})).find(t=>t.url===url);
    if(existing){
      await TransferCore.retryTabEdit(()=>chrome.tabs.update(existing.id,{active:true}));
      await TransferCore.retryTabEdit(()=>chrome.windows.update(existing.windowId,{focused:true}));
    }else{
      await TransferCore.retryTabEdit(()=>chrome.tabs.create({url}));
    }
  }catch(error){console.warn('Yandex → SoundCloud:',error.message);}
  finally{opening=false;}
});
chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.setAccessLevel?.({accessLevel:'TRUSTED_CONTEXTS'}).catch(()=>{});
});
