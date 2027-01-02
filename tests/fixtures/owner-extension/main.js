const get = CredentialsContainer.prototype.get;
CredentialsContainer.prototype.get = function (options) {
  return options?.publicKey ? Promise.resolve("from the extension") : get.call(this, options);
};
