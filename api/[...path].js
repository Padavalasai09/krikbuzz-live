'use strict';

// Vercel invokes this function for the app's REST endpoints. Reuse the existing
// Node HTTP request listener so the API routes stay identical to local hosting.
const { server } = require('../server');

module.exports = function handler(req, res) {
  server.emit('request', req, res);
};
