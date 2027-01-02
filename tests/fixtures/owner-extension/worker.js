const offscreen = chrome.offscreen
  .createDocument({ url: "offscreen.html", reasons: ["DOM_PARSER"], justification: "test" })
  .then(() => "loaded");

const asked = {
  offscreen: () => offscreen,
  options: () => chrome.runtime.openOptionsPage().then(() => "opened"),
  popup: async () => {
    await chrome.action.openPopup();
    const open = await chrome.runtime.getContexts({ contextTypes: ["POPUP"] });
    return String(open.length);
  },
};

chrome.runtime.onMessage.addListener((name, _sender, reply) => {
  asked[name]().then(reply, (cause) => reply(String(cause)));
  return true;
});
