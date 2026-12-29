globalThis.openCapture = async () => {
  const documents = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
  if (documents.length) await chrome.offscreen.closeDocument();
  await chrome.offscreen.createDocument({
    url: "capture.html",
    reasons: ["USER_MEDIA"],
    justification: "Encode the sound of a selected browser tab.",
  });
};

chrome.runtime.onMessage.addListener(({ targetId }, sender, reply) => {
  if (sender.url !== chrome.runtime.getURL("capture.html")) return false;
  chrome.tabCapture.getMediaStreamId({ targetTabId: targetId }).then(reply, () => reply(null));
  return true;
});

const visits = new Map();
const committing = new Map();
const secretTabs = new Set();
const ledger = new Promise((resolve, reject) => {
  const request = indexedDB.open("private-visits");
  request.addEventListener("upgradeneeded", () => request.result.createObjectStore("pending"));
  request.addEventListener("success", () => resolve(request.result));
  request.addEventListener("error", () => reject(request.error));
});

async function update(action) {
  const db = await ledger;
  const transaction = db.transaction("pending", "readwrite", { durability: "strict" });
  const request = action(transaction.objectStore("pending"));
  return new Promise((resolve, reject) => {
    transaction.addEventListener("complete", () => resolve(request.result));
    transaction.addEventListener("abort", () => reject(transaction.error));
  });
}

async function remove(stamp) {
  const micros = Math.round(stamp * 1000);
  await chrome.history.deleteRange({
    startTime: (micros + 0.5) / 1000,
    endTime: (micros + 1.5) / 1000,
  });
  await update((store) => store.delete(stamp));
}

async function resume() {
  const stamps = await update((store) => store.getAllKeys());
  await Promise.all(stamps.map(remove));
}

let removal = resume();
function forget(stamp) {
  const saved = update((store) => store.put(true, stamp));
  removal = Promise.all([removal, saved.then(() => remove(stamp))]).then(() => undefined);
}

globalThis.finishVisits = () => removal;
globalThis.hideVisits = (tabId) => {
  secretTabs.add(tabId);
  for (const stamp of visits.get(tabId) ?? []) forget(stamp);
  visits.delete(tabId);
  return removal;
};

function commit({ tabId, frameId, url, timeStamp }) {
  if (frameId || !/^https?:/i.test(url)) return;
  const queue = committing.get(url) ?? [];
  queue.push({ tabId, timeStamp });
  committing.set(url, queue);
}

chrome.webNavigation.onCommitted.addListener(commit);
chrome.webNavigation.onHistoryStateUpdated.addListener(commit);
chrome.webNavigation.onReferenceFragmentUpdated.addListener(commit);
chrome.tabs.onCreated.addListener((tab) => {
  if (secretTabs.has(tab.openerTabId)) secretTabs.add(tab.id);
});
chrome.webNavigation.onCreatedNavigationTarget.addListener(({ sourceTabId, tabId }) => {
  if (secretTabs.has(sourceTabId)) secretTabs.add(tabId);
});
chrome.tabs.onRemoved.addListener((tabId) => {
  visits.delete(tabId);
  secretTabs.delete(tabId);
});
chrome.history.onVisited.addListener(({ url, lastVisitTime }) => {
  const queue = committing.get(url);
  if (!queue) return;
  const index = queue.findIndex((entry) => entry.timeStamp >= lastVisitTime);
  if (index === -1) return;
  const { tabId } = queue[index];
  queue.splice(0, index + 1);
  if (!queue.length) committing.delete(url);
  if (secretTabs.has(tabId)) return forget(lastVisitTime);
  const stamps = visits.get(tabId) ?? [];
  stamps.push(lastVisitTime);
  visits.set(tabId, stamps);
});
