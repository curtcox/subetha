module.exports = {
  forbidden: [{
    name: "chat-uses-durable-api",
    severity: "error",
    from: { path: "^workers/api/src/chat/", pathNot: "^workers/api/src/chat/durable[.]ts$" },
    to: { path: "^workers/api/src/durable/" },
  }, {
    name: "console-no-cycles",
    comment: "Console modules wire their controls as they load, so none may depend on one that needs it.",
    severity: "error",
    from: { path: "^apps/site/public/console/" },
    to: { circular: true },
  }],
  options: {
    includeOnly: "^(workers/api/src|apps/site/public/console)/",
    exclude: "^workers/api/src/vendor/",
    tsConfig: { fileName: "workers/api/tsconfig.json" },
    tsPreCompilationDeps: true,
  },
};
