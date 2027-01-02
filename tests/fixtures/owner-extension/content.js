document.documentElement.dataset.extension = chrome.runtime.id;
addEventListener("DOMContentLoaded", () => {
  const frame = document.createElement("iframe");
  frame.src = chrome.runtime.getURL("frame.html");
  frame.addEventListener("load", () => {
    document.documentElement.dataset.frame = "loaded";
  });
  document.body.append(frame);
});
addEventListener("ask-extension", async ({ detail }) => {
  document.documentElement.dataset[detail] = await chrome.runtime.sendMessage(detail);
});
