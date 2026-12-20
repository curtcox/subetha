module.exports = {
  forbidden: [{
    name: "chat-uses-durable-api",
    severity: "error",
    from: { path: "^workers/api/src/chat/", pathNot: "^workers/api/src/chat/durable[.]ts$" },
    to: { path: "^workers/api/src/durable/" },
  }],
  options: {
    includeOnly: "^workers/api/src/",
    exclude: "^workers/api/src/vendor/",
    tsConfig: { fileName: "workers/api/tsconfig.json" },
    tsPreCompilationDeps: true,
  },
};
