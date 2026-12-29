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
