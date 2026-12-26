globalThis.openCapture = async () => {
  const documents = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
  if (documents.length) await chrome.offscreen.closeDocument();
  await chrome.offscreen.createDocument({
    url: "capture.html",
    reasons: ["USER_MEDIA"],
    justification: "Encode the sound of a selected browser tab.",
  });
};

async function streamFor(targetId) {
  const targets = await chrome.debugger.getTargets();
  const target = targets.find((entry) => entry.type === "page" && entry.id === targetId);
  if (target?.tabId === undefined) throw new Error("No tab for this target.");
  return chrome.tabCapture.getMediaStreamId({ targetTabId: target.tabId });
}

chrome.runtime.onMessage.addListener(({ targetId }, sender, reply) => {
  if (sender.url !== chrome.runtime.getURL("capture.html")) return false;
  streamFor(targetId).then(reply, () => reply(null));
  return true;
});
