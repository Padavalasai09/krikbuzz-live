'use strict';

// Vercel's file-based function route handles one API path segment here
// (for example /api/health and /api/matches).
const { server } = require('../server');

module.exports = function handler(req, res) {
  server.emit('request', req, res);
};
