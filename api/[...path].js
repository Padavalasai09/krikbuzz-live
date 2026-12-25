'use strict';

// Keep API routes in one Vercel function so they share one module-scoped DB pool.
const { server } = require('../server');

module.exports = function handler(req, res) {
  server.emit('request', req, res);
};
